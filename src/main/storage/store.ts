import fs from 'node:fs';
import path from 'node:path';
import type {
  AppRouteRule,
  BookmarkItem,
  HistoryItem,
  ProxyNode,
  Subscription,
  TunSettings,
} from '../../shared/types';

export interface PersistedState {
  nodes: ProxyNode[];
  subscriptions: Subscription[];
  appRules: AppRouteRule[];
  bookmarks: BookmarkItem[];
  history: HistoryItem[];
  tunSettings: TunSettings;
}

export interface StateStoreOptions {
  /** File name inside `userDataDir`. Defaults to `state.json`. */
  fileName?: string;
  /** Sink for non-fatal warnings (missing/corrupt state file). Defaults to `console.warn`. */
  onWarn?: (message: string) => void;
}

const DEFAULT_FILE_NAME = 'state.json';

/** Fresh default TUN settings (never share a single object between call sites). */
export function createDefaultTunSettings(): TunSettings {
  return {
    enabled: false,
    defaultOutbound: 'direct',
    strictRoute: false,
  };
}

/** Fresh default persisted state. */
export function createDefaultState(): PersistedState {
  return {
    nodes: [],
    subscriptions: [],
    appRules: [],
    bookmarks: [],
    history: [],
    tunSettings: createDefaultTunSettings(),
  };
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function hasId(value: unknown): boolean {
  return isRecord(value) && typeof value['id'] === 'string' && value['id'].length > 0;
}

/** Keep only well-formed entries, warning about anything that was dropped. */
function sanitizeArray<T>(
  value: unknown,
  label: string,
  warn: (message: string) => void,
): T[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    warn(`Ignoring malformed "${label}" (expected an array, got ${typeof value}).`);
    return [];
  }
  const kept = value.filter(hasId) as T[];
  const dropped = value.length - kept.length;
  if (dropped > 0) {
    warn(`Dropped ${dropped} malformed entr${dropped === 1 ? 'y' : 'ies'} from "${label}".`);
  }
  return kept;
}

function sanitizeTunSettings(value: unknown): TunSettings {
  const defaults = createDefaultTunSettings();
  if (!isRecord(value)) return defaults;

  const defaultOutbound =
    typeof value['defaultOutbound'] === 'string' && value['defaultOutbound'].length > 0
      ? value['defaultOutbound']
      : defaults.defaultOutbound;

  return {
    enabled: typeof value['enabled'] === 'boolean' ? value['enabled'] : defaults.enabled,
    defaultOutbound,
    strictRoute:
      typeof value['strictRoute'] === 'boolean' ? value['strictRoute'] : defaults.strictRoute,
  };
}

/**
 * Small JSON-file backed store for all user-visible application state.
 *
 * Writes are atomic: the payload is written to a sibling `.tmp` file first and
 * then renamed over `state.json`, so a crash mid-write never leaves a truncated
 * state file behind.
 *
 * Getters expose the live in-memory collections so callers can mutate a list and
 * then call {@link save} once; use {@link getSnapshot} when a detached copy is
 * needed (e.g. to send over IPC).
 */
export class StateStore {
  private readonly userDataDir: string;
  private readonly statePath: string;
  private readonly warn: (message: string) => void;

  private state: PersistedState = createDefaultState();
  private loaded = false;

  constructor(userDataDir: string, options: StateStoreOptions = {}) {
    const fileName = options.fileName ?? DEFAULT_FILE_NAME;
    this.userDataDir = userDataDir;
    this.statePath = path.join(userDataDir, fileName);
    this.warn = options.onWarn ?? ((message: string) => console.warn(`[storage] ${message}`));
  }

  /** Absolute path of `state.json`. */
  getStatePath(): string {
    return this.statePath;
  }

  /** Absolute path of the user data directory passed to the constructor. */
  getUserDataDir(): string {
    return this.userDataDir;
  }

  /** True once {@link load} has run to completion (successfully or not). */
  isLoaded(): boolean {
    return this.loaded;
  }

  /** True when a state file currently exists on disk. */
  exists(): boolean {
    try {
      return fs.existsSync(this.statePath);
    } catch {
      return false;
    }
  }

  /**
   * Read `state.json` from disk into memory.
   *
   * A missing file, an empty file, unreadable content or invalid JSON are all
   * non-fatal: a warning is logged and the store falls back to defaults. The
   * bad file is left untouched on disk so it can be inspected/salvaged.
   */
  load(): PersistedState {
    this.loaded = true;

    if (!this.exists()) {
      this.state = createDefaultState();
      return this.getSnapshot();
    }

    let raw: string;
    try {
      raw = fs.readFileSync(this.statePath, 'utf8');
    } catch (error) {
      this.warn(
        `Could not read ${this.statePath} (${errorMessage(error)}); starting from defaults.`,
      );
      this.state = createDefaultState();
      return this.getSnapshot();
    }

    if (raw.trim().length === 0) {
      this.warn(`${this.statePath} is empty; starting from defaults.`);
      this.state = createDefaultState();
      return this.getSnapshot();
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      this.warn(
        `${this.statePath} contains invalid JSON (${errorMessage(error)}); starting from defaults.`,
      );
      this.state = createDefaultState();
      return this.getSnapshot();
    }

    if (!isRecord(parsed)) {
      this.warn(`${this.statePath} does not contain a JSON object; starting from defaults.`);
      this.state = createDefaultState();
      return this.getSnapshot();
    }

    this.state = {
      nodes: sanitizeArray<ProxyNode>(parsed['nodes'], 'nodes', this.warn),
      subscriptions: sanitizeArray<Subscription>(
        parsed['subscriptions'],
        'subscriptions',
        this.warn,
      ),
      appRules: sanitizeArray<AppRouteRule>(parsed['appRules'], 'appRules', this.warn),
      bookmarks: sanitizeArray<BookmarkItem>(parsed['bookmarks'], 'bookmarks', this.warn),
      history: sanitizeArray<HistoryItem>(parsed['history'], 'history', this.warn),
      tunSettings: sanitizeTunSettings(parsed['tunSettings']),
    };

    return this.getSnapshot();
  }

  /**
   * Merge an optional partial state into memory and persist it atomically.
   *
   * @returns A detached snapshot of the state as written to disk.
   */
  save(partial?: Partial<PersistedState>): PersistedState {
    if (partial) {
      if (partial.nodes !== undefined) this.state.nodes = partial.nodes;
      if (partial.subscriptions !== undefined) this.state.subscriptions = partial.subscriptions;
      if (partial.appRules !== undefined) this.state.appRules = partial.appRules;
      if (partial.bookmarks !== undefined) this.state.bookmarks = partial.bookmarks;
      if (partial.history !== undefined) this.state.history = partial.history;
      if (partial.tunSettings !== undefined) {
        this.state.tunSettings = sanitizeTunSettings({
          ...this.state.tunSettings,
          ...partial.tunSettings,
        });
      }
    }

    this.persist();
    this.loaded = true;
    return this.getSnapshot();
  }

  /** Detached deep copy of the persisted state. */
  getSnapshot(): PersistedState {
    return clone(this.state);
  }

  getNodes(): ProxyNode[] {
    return this.state.nodes;
  }

  setNodes(nodes: ProxyNode[], persist = true): ProxyNode[] {
    this.state.nodes = nodes;
    if (persist) this.persist();
    return this.state.nodes;
  }

  getSubscriptions(): Subscription[] {
    return this.state.subscriptions;
  }

  setSubscriptions(subscriptions: Subscription[], persist = true): Subscription[] {
    this.state.subscriptions = subscriptions;
    if (persist) this.persist();
    return this.state.subscriptions;
  }

  getAppRules(): AppRouteRule[] {
    return this.state.appRules;
  }

  setAppRules(appRules: AppRouteRule[], persist = true): AppRouteRule[] {
    this.state.appRules = appRules;
    if (persist) this.persist();
    return this.state.appRules;
  }

  getTunSettings(): TunSettings {
    return this.state.tunSettings;
  }

  /** Merge a patch into the current TUN settings (optionally persisting it). */
  setTunSettings(patch: Partial<TunSettings>, persist = true): TunSettings {
    this.state.tunSettings = sanitizeTunSettings({ ...this.state.tunSettings, ...patch });
    if (persist) this.persist();
    return this.state.tunSettings;
  }

  getBookmarks(): BookmarkItem[] {
    return this.state.bookmarks;
  }

  setBookmarks(bookmarks: BookmarkItem[], persist = true): BookmarkItem[] {
    this.state.bookmarks = bookmarks;
    if (persist) this.persist();
    return this.state.bookmarks;
  }

  getHistory(): HistoryItem[] {
    return this.state.history;
  }

  addHistoryEntry(entry: HistoryItem, persist = true): HistoryItem[] {
    const filtered = this.state.history.filter(
      (h) => !(h.url === entry.url && Math.abs(entry.visitedAt - h.visitedAt) < 15000),
    );
    this.state.history = [entry, ...filtered].slice(0, 500);
    if (persist) this.persist();
    return this.state.history;
  }

  clearHistory(persist = true): void {
    this.state.history = [];
    if (persist) this.persist();
  }

  /** Atomically write the current in-memory state to `state.json`. */
  private persist(): void {
    const tmpPath = `${this.statePath}.tmp`;
    const payload = JSON.stringify(this.state, null, 2);

    try {
      fs.mkdirSync(path.dirname(this.statePath), { recursive: true });
      fs.writeFileSync(tmpPath, payload, 'utf8');
      fs.renameSync(tmpPath, this.statePath);
    } catch (error) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // Best-effort cleanup only; the original failure is what matters.
      }
      throw new Error(
        `Failed to persist state to ${this.statePath}: ${errorMessage(error)}`,
        { cause: error instanceof Error ? error : undefined },
      );
    }
  }
}

export default StateStore;
