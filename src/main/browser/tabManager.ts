import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { app, clipboard, Menu, session, WebContentsView } from 'electron';
import type { BrowserWindow, NativeImage, NavigationHistory, Session, WebContents } from 'electron';
import type {
  BrowserPermissionName,
  BrowserSettings,
  BrowserTabState,
  DownloadItem,
  FindResultPayload,
  PermissionRequestPayload,
  ProfileFingerprintOverrides,
  ProxyNode,
  TabConsoleEntry,
  ViewportBounds,
} from '../../shared/types';
import { extractCountryCode, resolveTargetNode } from '../../shared/countryGroups';
import { computeCountryAutoPorts } from '../core/configBuilder';
import { lookupExitInfo } from '../core/nodeTester';
import { resolveLocaleForTarget, type CountryLocaleProfile } from '../../shared/countryLocale';
import {
  buildChromeBaselineScript,
  buildFingerprintInjectionScript,
  buildStandardChromeClientHints,
  deriveFingerprintProfile,
  sanitizeChromeUserAgent,
  type TabFingerprintProfile,
} from '../../shared/fingerprintProfile';
import { allocateUniqueFilePath, sanitizeDownloadFilename } from '../../shared/downloadFilename';
import { buildLoadErrorPageUrl, isErrorPageUrl } from '../../shared/errorPage';
import type { RuntimePerformanceProfile } from '../../shared/performanceProfile';
import { buildSearchUrl } from '../../shared/searchEngines';
import { matchShortcutInput, type ShortcutAction } from '../../shared/shortcuts';

export const HOME_URL = 'about:home';
export const HOME_TITLE = '新标签页';

const DIRECT_NODE_ID = 'direct';
const DEFAULT_MAX_ATTACHED_WEB_TABS = 2;
const PORT_GEO_TTL_MS = 5 * 60 * 1000;
const TAB_SLEEP_SWEEP_INTERVAL_MS = 60_000;

/** Headers replaced wholesale when an effective fingerprint is active. */
const STRIPPED_STEALTH_HEADERS: ReadonlySet<string> = new Set([
  'accept-language',
  'user-agent',
  'sec-ch-ua',
  'sec-ch-ua-platform',
  'sec-ch-ua-mobile',
  'sec-ch-ua-full-version-list',
  'sec-ch-ua-platform-version',
  'sec-ch-ua-arch',
  'sec-ch-ua-bitness',
  'sec-ch-ua-model',
  'sec-ch-ua-wow64',
  'dnt',
  'sec-gpc',
]);

/** Version string never changes at runtime, so compute the baseline hints once. */
const STANDARD_CHROME_CLIENT_HINTS = buildStandardChromeClientHints(process.versions.chrome);

interface CachedPortGeo {
  timezone?: string;
  lat?: number;
  lon?: number;
  fetchedAt: number;
}

/**
 * Per-tab, lazily recomputed inputs for `onBeforeSendHeaders`. Fingerprint
 * derivation is comparatively expensive (locale resolution, profile building),
 * so it is cached and invalidated whenever a dependency changes.
 */
interface CachedTabHeaderConfig {
  nodeId: string;
  fingerprintEnabled: boolean;
  ultimateStealth: boolean;
  alignLocale: boolean;
  stealthOsProfile: string;
  appliedPort: number | null;
  portGeoFetchedAt: number;
  overridesRef: ProfileFingerprintOverrides | undefined;
  fingerprint: TabFingerprintProfile | null;
  localeProfile: CountryLocaleProfile | null;
}

function sameBounds(
  a: ViewportBounds | null | undefined,
  b: ViewportBounds | null | undefined,
): boolean {
  if (!a || !b) return a === b;
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

function resolveTabStealthPreloadPath(): string | undefined {
  const candidates = [
    path.resolve(__dirname, '../preload/tab-stealth.cjs'),
    path.join(process.cwd(), 'dist', 'preload', 'tab-stealth.cjs'),
  ];
  try {
    candidates.splice(1, 0, path.join(app.getAppPath(), 'dist', 'preload', 'tab-stealth.cjs'));
  } catch { /* app metadata is unavailable this early; static candidates cover it */ }
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch { /* candidate is not readable; try the next one */ }
  }
  return undefined;
}

export interface TabsChangedPayload {
  tabs: BrowserTabState[];
  activeTabId: string | null;
  splitTabId: string | null;
}

export interface CreateTabOptions {
  url?: string;
  title?: string;
  nodeId?: string;
  incognito?: boolean;
  partition?: string;
  background?: boolean;
  /** Create as a sleeping tab without spawning a WebContentsView until activated. */
  lazy?: boolean;
  fingerprintProtection?: boolean;
  zoomFactor?: number;
  inheritFromTabId?: string;
  insertAfterTabId?: string;
  profileId?: string;
  fingerprint?: ProfileFingerprintOverrides;
}

/** Resolved permission prompt handed to the host (index.ts) for the renderer UI. */
export interface PermissionRequestHandle {
  payload: PermissionRequestPayload;
  /** Resolves the Chromium permission callback; `remember` persists the decision. */
  resolve: (allow: boolean, remember?: boolean) => void;
}

export interface TabManagerCallbacks {
  onTabsChanged: (payload: TabsChangedPayload) => void;
  onFindResult?: (payload: FindResultPayload) => void;
  onDownloadUpdate?: (item: DownloadItem) => void;
  onHistoryVisit?: (visit: {
    url: string;
    title: string;
    nodeId: string;
    partition?: string;
    fingerprintProtection?: boolean;
    zoomFactor?: number;
  }) => void;
  onHistoryTitleUpdate?: (update: {
    url: string;
    partition?: string;
    title: string;
  }) => void;
  onFullscreenChanged?: (fullscreen: boolean) => void;
  onSessionCreated?: (ses: Session) => Promise<void> | void;
  onProxyFallbackWarning?: (requestedTargetId: string) => void;
  onShortcut?: (action: ShortcutAction) => void;
  getBrowserSettings?: () => BrowserSettings;
  getPerformanceProfile?: () => RuntimePerformanceProfile;
  /** Called lazily before binding a non-direct proxy node to a tab session. */
  ensureProxyCoreReady?: () => Promise<void>;
  /**
   * Called when a tab on a `country:<CODE>` route fails to load (timeout/network error).
   * Should immediately retest `auto-<CODE>` via Clash API and drop dead connections
   * so the retry lands on a healthy node instead of hitting the same dead member.
   */
  onCountryLoadFailure?: (countryCode: string) => Promise<boolean>;
  enableSpareTab?: boolean;
  /** Forwarded to the renderer as a permission prompt; default is deny when absent. */
  onPermissionRequest?: (handle: PermissionRequestHandle) => void;
  /** Persist a per-origin zoom factor the user picked for the current page. */
  onSiteZoomChange?: (origin: string, zoomFactor: number) => void;
}

export interface DetachedTab {
  readonly state: BrowserTabState;
  readonly view: WebContentsView;
  readonly ses: Session;
  readonly appliedPort: number | null;
  readonly fingerprintScriptId?: string;
  readonly fingerprintScriptRegistered?: boolean;
  readonly userAgentOverridden?: boolean;
  readonly defaultUserAgent?: string;
  readonly appliedLocale?: string;
  readonly appliedTimezone?: string;
}

interface ManagedTab {
  readonly state: BrowserTabState;
  view: WebContentsView | null;
  ses: Session | null;
  appliedPort: number | null;
  lastActiveAt: number;
  consoleLogs: TabConsoleEntry[];
  disposeListeners: () => void;
  fingerprintScriptId?: string;
  fingerprintScriptRegistered?: boolean;
  userAgentOverridden?: boolean;
  defaultUserAgent?: string;
  activeFingerprint?: TabFingerprintProfile | null;
  appliedLocale?: string;
  appliedTimezone?: string;
  pendingProxyPromise?: Promise<void>;
  hasLoadError?: boolean;
  /** Per-environment fingerprint overrides (from a profile) applied on top of the derived profile. */
  fingerprintOverrides?: ProfileFingerprintOverrides;
  /** Last bounds pushed to the native view; unchanged bounds are skipped. */
  lastAppliedBounds?: ViewportBounds;
  /** Cached header/fingerprint inputs shared by `onBeforeSendHeaders`. */
  headerConfig?: CachedTabHeaderConfig;
}

function splitHost(value: string): string {
  const withoutScheme = value.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, '');
  const hostAndPort = withoutScheme.split(/[/?#]/, 1)[0] ?? '';
  return hostAndPort.replace(/:\d+$/, '').toLowerCase();
}

function isLocalHost(host: string): boolean {
  if (!host) return false;
  if (host === 'localhost' || host === '0.0.0.0') return true;
  if (host === '127.0.0.1' || host.startsWith('127.')) return true;
  if (host === '::1' || host === '[::1]') return true;
  return false;
}

function looksLikeHostOrIp(value: string): boolean {
  if (!value || /\s/.test(value)) return false;
  const host = splitHost(value);
  if (!host) return false;
  if (isLocalHost(host)) return true;
  if (host.startsWith('[') && host.endsWith(']')) return true;
  return host.includes('.');
}

export function normalizeUrl(input: string, browserSettings?: BrowserSettings): string {
  const raw = (input ?? '').trim();
  if (!raw) return HOME_URL;
  const lower = raw.toLowerCase();
  if (lower === HOME_URL) return HOME_URL;
  if (lower.startsWith('about:') || lower.startsWith('chrome-extension://')) return raw;
  if (/^https?:\/\//i.test(raw)) return raw;
  if (looksLikeHostOrIp(raw)) {
    const scheme = isLocalHost(splitHost(raw)) ? 'http' : 'https';
    return `${scheme}://${raw}`;
  }
  return buildSearchUrl(raw, browserSettings);
}

function normalizeBounds(bounds: ViewportBounds): ViewportBounds | null {
  if (!bounds || typeof bounds !== 'object') return null;
  const toNumber = (value: unknown, fallback = 0): number => {
    const numeric = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(numeric) ? numeric : fallback;
  };
  return {
    x: Math.round(toNumber(bounds.x)),
    y: Math.round(toNumber(bounds.y)),
    width: Math.max(0, Math.round(toNumber(bounds.width))),
    height: Math.max(0, Math.round(toNumber(bounds.height))),
  };
}

function makeTabId(): string {
  return crypto.randomBytes(8).toString('hex');
}

export class TabManager {
  private readonly win: BrowserWindow;
  private readonly getNodes: () => ProxyNode[];
  private readonly callbacks: TabManagerCallbacks;

  private readonly tabs = new Map<string, ManagedTab>();
  /** O(1) session → tab lookup for per-request webRequest hooks. */
  private readonly sessionToTab = new WeakMap<Session, ManagedTab>();
  /** O(1) webContents id → tab lookup for injection-script requests. */
  private readonly webContentsIdToTab = new Map<number, ManagedTab>();
  private readonly downloadBoundSessions = new WeakSet<Session>();
  private readonly activeDownloads = new Map<
    string,
    { item: Electron.DownloadItem; emitCurrent: (overrideSpeedBps?: number) => void }
  >();
  private readonly localeBoundSessions = new WeakSet<Session>();
  private readonly permissionBoundSessions = new WeakSet<Session>();
  /** Remembered permission decisions keyed by `<partition>|<origin>|<permission>`. */
  private readonly permissionGrants = new Map<string, boolean>();
  /**
   * Country-group tabs whose page failed and have an auto-retry pending/in
   * flight, keyed by tab id. Bounded so a dead group cannot reload a page in a
   * loop: at most two retries per minute.
   */
  private readonly countryRetries = new Map<string, { attempts: number; at: number }>();
  private permissionSeq = 0;
  private activeTabId: string | null = null;
  private splitTabId: string | null = null;
  private attachedTabIds = new Set<string>();
  private viewportBounds: ViewportBounds | null = null;
  private splitLeftBounds: ViewportBounds | null = null;
  private splitRightBounds: ViewportBounds | null = null;
  private browserVisible = true;
  private backgroundColor = '#ffffff';
  private htmlFullscreenTabId: string | null = null;
  private windowFullscreen = false;
  private readonly onWindowResizeBound = () => {
    if (this.htmlFullscreenTabId || this.windowFullscreen) {
      this.syncViewAttachment();
    }
  };
  private readonly tabLruOrder: string[] = [];
  private readonly closedTabs: Array<{
    url: string;
    nodeId: string;
    partition?: string;
    fingerprintProtection?: boolean;
    zoomFactor?: number;
  }> = [];
  private readonly portGeoCache = new Map<number, CachedPortGeo>();
  private readonly pendingPortGeo = new Map<number, Promise<void>>();
  private readonly stealthPreloadPath = resolveTabStealthPreloadPath();
  private spareView: { id: string; partition: string; ses: Session; view: WebContentsView } | null =
    null;
  private spareWarmupTimer: NodeJS.Timeout | null = null;
  private emitTabsTimer: NodeJS.Timeout | null = null;
  private tabSleepTimer: NodeJS.Timeout | null = null;
  private traySleepTimer: NodeJS.Timeout | null = null;
  private windowHidden = false;

  constructor(
    win: BrowserWindow,
    getNodes: () => ProxyNode[],
    callbacksOrFn: TabManagerCallbacks | ((payload: TabsChangedPayload) => void),
  ) {
    this.win = win;
    this.getNodes = getNodes;
    this.callbacks =
      typeof callbacksOrFn === 'function' ? { onTabsChanged: callbacksOrFn } : callbacksOrFn;
    this.win.on('resize', this.onWindowResizeBound);
    if (this.shouldEnableSpareTab()) {
      this.scheduleSpareWarmup(350);
    }
    this.startTabSleepTimer();
  }

  private shouldEnableSpareTab(): boolean {
    if (this.windowHidden) return false;
    const profile = this.callbacks.getPerformanceProfile?.();
    if (profile) return Boolean(this.callbacks.enableSpareTab && profile.enableSpareTab);
    return Boolean(this.callbacks.enableSpareTab);
  }

  private maxAttachedWebTabs(): number {
    const profile = this.callbacks.getPerformanceProfile?.();
    if (profile && Number.isFinite(profile.maxAttachedWebTabs) && profile.maxAttachedWebTabs >= 1) {
      return profile.maxAttachedWebTabs;
    }
    return DEFAULT_MAX_ATTACHED_WEB_TABS;
  }

  private startTabSleepTimer(): void {
    if (this.tabSleepTimer) return;
    this.tabSleepTimer = setInterval(() => {
      const profile = this.callbacks.getPerformanceProfile?.();
      const sleepMs = profile?.tabSleepMs ?? 0;
      if (sleepMs > 0) {
        this.sleepInactiveTabs({ minIdleMs: sleepMs, allowActive: false });
      }
    }, TAB_SLEEP_SWEEP_INTERVAL_MS);
    this.tabSleepTimer.unref?.();
  }

  /** Applies updated performance settings live (destroys spare view / trims attached surfaces). */
  applyPerformanceProfile(): void {
    if (!this.shouldEnableSpareTab()) {
      this.disposeSpareView();
    }
    this.syncViewAttachment();
  }

  /** Called when the parent window is hidden to tray or minimized. */
  onWindowHidden(): void {
    this.windowHidden = true;
    this.disposeSpareView();
    this.setBrowserVisible(false);
    if (this.traySleepTimer) {
      clearTimeout(this.traySleepTimer);
      this.traySleepTimer = null;
    }
    const profile = this.callbacks.getPerformanceProfile?.();
    const delayMs = profile?.traySleepDelayMs ?? 120_000;
    if (delayMs > 0) {
      this.traySleepTimer = setTimeout(() => {
        this.traySleepTimer = null;
        if (!this.windowHidden || this.win.isDestroyed()) return;
        this.sleepInactiveTabs({ minIdleMs: 0, allowActive: true });
      }, delayMs);
      this.traySleepTimer.unref?.();
    }
  }

  /** Called when the parent window is shown or restored from tray/taskbar. */
  onWindowShown(activeViewIsBrowser: boolean): void {
    this.windowHidden = false;
    if (this.traySleepTimer) {
      clearTimeout(this.traySleepTimer);
      this.traySleepTimer = null;
    }
    if (activeViewIsBrowser) {
      const active = this.activeTabId ? this.tabs.get(this.activeTabId) : undefined;
      if (active && active.state.sleeping && active.state.url !== HOME_URL) {
        this.ensureTabView(active, { loadUrl: true });
      }
      this.setBrowserVisible(true);
    }
  }

  private disposeSpareView(): void {
    if (this.spareWarmupTimer) {
      clearTimeout(this.spareWarmupTimer);
      this.spareWarmupTimer = null;
    }
    if (this.spareView) {
      try {
        if (!this.spareView.view.webContents.isDestroyed()) {
          this.spareView.view.webContents.close();
        }
      } catch { /* spare view torn down concurrently */ }
      this.spareView = null;
    }
  }

  private hasActiveDownloadForSession(ses: Session | null): boolean {
    if (!ses || this.activeDownloads.size === 0) return false;
    for (const entry of this.activeDownloads.values()) {
      try {
        if (entry.item.getState() === 'progressing') return true;
      } catch { /* download item may already be disposed */ }
    }
    return false;
  }

  /** True when any tab is actively playing audio or downloading a file. */
  hasActiveMediaOrDownloads(): { hasAudibleTab: boolean; hasActiveDownload: boolean } {
    let hasAudibleTab = false;
    for (const tab of this.tabs.values()) {
      if (tab.state.audible) {
        hasAudibleTab = true;
        break;
      }
    }
    let hasActiveDownload = false;
    for (const entry of this.activeDownloads.values()) {
      try {
        if (entry.item.getState() === 'progressing') {
          hasActiveDownload = true;
          break;
        }
      } catch { /* disposed */ }
    }
    return { hasAudibleTab, hasActiveDownload };
  }

  /** True when at least one awake (non-sleeping) tab is bound to a non-direct proxy node. */
  hasAwakeProxyTabs(): boolean {
    for (const tab of this.tabs.values()) {
      if (tab.state.sleeping) continue;
      if (tab.state.nodeId && tab.state.nodeId !== DIRECT_NODE_ID) {
        return true;
      }
    }
    return false;
  }

  /**
   * Discards a tab's Chromium WebContentsView to release its renderer process
   * and GPU compositor surfaces while preserving its tab-strip state, URL,
   * exit node, and cookie partition.
   */
  sleepTab(tabId: string, options?: { allowActive?: boolean }): boolean {
    const tab = this.tabs.get(tabId);
    if (!tab || !tab.view) return false;
    if (tab.state.url === HOME_URL) return false;
    if (!options?.allowActive && (tabId === this.activeTabId || tabId === this.splitTabId)) {
      return false;
    }
    if (tab.state.audible || tab.state.isLoading) return false;
    if (this.hasActiveDownloadForSession(tab.ses)) return false;

    const view = tab.view;
    tab.disposeListeners();
    tab.disposeListeners = () => {};
    this.unregisterManagedTab(tab);
    this.countryRetries.delete(tabId);
    this.attachedTabIds.delete(tabId);
    try {
      view.setVisible(false);
    } catch { /* view may already be gone */ }
    this.detachView(view);
    try {
      if (!view.webContents.isDestroyed()) {
        view.webContents.close();
      }
    } catch { /* best-effort teardown */ }

    tab.view = null;
    tab.lastAppliedBounds = undefined;
    tab.fingerprintScriptId = undefined;
    tab.fingerprintScriptRegistered = false;
    tab.appliedLocale = undefined;
    tab.appliedTimezone = undefined;
    tab.state.sleeping = true;
    tab.state.isLoading = false;
    this.emitTabs();
    return true;
  }

  /** Sleeps all eligible tabs idle for at least `minIdleMs` milliseconds. */
  sleepInactiveTabs(options?: { minIdleMs?: number; allowActive?: boolean }): number {
    const minIdleMs = Math.max(0, options?.minIdleMs ?? 0);
    const allowActive = Boolean(options?.allowActive);
    const now = Date.now();
    let slept = 0;
    for (const [id, tab] of this.tabs.entries()) {
      if (!tab.view || tab.state.url === HOME_URL) continue;
      if (!allowActive && (id === this.activeTabId || id === this.splitTabId)) continue;
      if (minIdleMs > 0 && now - tab.lastActiveAt < minIdleMs) continue;
      if (this.sleepTab(id, { allowActive })) {
        slept += 1;
      }
    }
    return slept;
  }

  /** Synchronously materializes a WebContentsView for a lazy or sleeping tab. */
  private ensureTabView(tab: ManagedTab, options?: { loadUrl?: boolean }): WebContentsView {
    if (tab.view && !tab.view.webContents.isDestroyed()) {
      return tab.view;
    }
    const ses = tab.ses ?? session.fromPartition(tab.state.partition);
    tab.ses = ses;
    this.bindDownloadsForSession(ses);
    this.bindLocaleHeadersForSession(ses);
    this.bindPermissionsForSession(ses, tab.state.partition);
    void Promise.resolve(this.callbacks.onSessionCreated?.(ses)).catch((err) => {
      console.warn('[TabManager] background extension sync failed:', err);
    });

    if (tab.state.nodeId !== DIRECT_NODE_ID && tab.appliedPort === null) {
      const proxyTask = (async () => {
        try {
          tab.appliedPort = await this.applyProxyToSession(ses, tab.state.nodeId);
        } catch (err) {
          console.warn('[TabManager] failed to apply proxy while waking tab:', err);
        }
        tab.state.proxyFallback = tab.state.nodeId !== DIRECT_NODE_ID && tab.appliedPort === null;
      })();
      tab.pendingProxyPromise = proxyTask;
      void proxyTask.finally(() => {
        if (tab.pendingProxyPromise === proxyTask) {
          tab.pendingProxyPromise = undefined;
        }
      });
    }

    const view = new WebContentsView({
      webPreferences: {
        partition: tab.state.partition,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        plugins: true,
        backgroundThrottling: true,
        ...(this.stealthPreloadPath ? { preload: this.stealthPreloadPath } : {}),
      },
    });
    try {
      view.setBackgroundColor(this.backgroundColor);
    } catch { /* cosmetic */ }
    view.webContents.setWebRTCIPHandlingPolicy(this.webrtcPolicy());
    if (tab.state.muted) {
      try {
        view.webContents.setAudioMuted(true);
      } catch { /* ignore */ }
    }
    const zoomFactor = tab.state.zoomFactor ?? 1;
    if (zoomFactor !== 1) {
      try {
        view.webContents.setZoomFactor(zoomFactor);
      } catch { /* cosmetic */ }
      view.webContents.once('dom-ready', () => {
        if (!view.webContents.isDestroyed()) {
          try {
            view.webContents.setZoomFactor(tab.state.zoomFactor ?? zoomFactor);
          } catch { /* cosmetic */ }
        }
      });
    }

    tab.view = view;
    tab.state.sleeping = false;
    tab.lastActiveAt = Date.now();
    this.registerManagedTab(tab);
    tab.disposeListeners = this.wireTabEvents(tab);

    const initialBounds = this.viewportBounds ?? { x: 0, y: 80, width: 1280, height: 800 };
    this.applyViewBounds(tab, initialBounds, true);

    if (options?.loadUrl && tab.state.url !== HOME_URL) {
      tab.state.isLoading = true;
      this.emitTabs();
      void (async () => {
        await this.applyLocaleEmulation(tab, { blockOnPortGeo: false });
        await this.loadInTab(tab, tab.state.url);
      })();
    }
    return view;
  }

  /**
   * True when the browser view must cover the whole window instead of sitting inside the
   * measured viewport.
   *
   * Only HTML5 video fullscreen qualifies. Window fullscreen (F11 on Windows/Linux, the
   * green button / Ctrl+Cmd+F on macOS) keeps the tab strip and toolbar visible on every
   * platform, matching Chrome and Safari; the video case still covers them because the
   * view is sized to the whole content area.
   */
  private isEffectiveFullscreen(): boolean {
    if (this.win.isDestroyed()) return false;
    if (!this.win.isFullScreen()) {
      this.htmlFullscreenTabId = null;
      this.windowFullscreen = false;
      return false;
    }
    return this.htmlFullscreenTabId !== null;
  }

  setWindowFullscreen(fullscreen: boolean): void {
    this.windowFullscreen = Boolean(fullscreen);
    if (!this.windowFullscreen) {
      this.htmlFullscreenTabId = null;
      this.callbacks.onFullscreenChanged?.(false);
    }
    this.syncViewAttachment();
  }

  private getFullWindowBounds(): ViewportBounds {
    try {
      const [cw, ch] = this.win.getContentSize();
      return {
        x: 0,
        y: 0,
        width: Math.max(1, cw),
        height: Math.max(1, ch),
      };
    } catch {
      return { x: 0, y: 0, width: 1280, height: 800 };
    }
  }

  setThemeBackground(theme: 'light' | 'dark'): void {
    const color = theme === 'dark' ? '#14171c' : '#ffffff';
    this.backgroundColor = color;
    for (const tab of this.tabs.values()) {
      if (tab.view && !tab.view.webContents.isDestroyed()) {
        try {
          tab.view.setBackgroundColor(color);
        } catch { /* tab can be destroyed between the guard and this call; color is cosmetic */ }
      }
    }
    if (this.spareView && !this.spareView.view.webContents.isDestroyed()) {
      try {
        this.spareView.view.setBackgroundColor(color);
      } catch { /* spare view is torn down concurrently; color is cosmetic */ }
    }
  }

  private scheduleSpareWarmup(delayMs = 450): void {
    if (!this.shouldEnableSpareTab() || this.win.isDestroyed() || this.spareView) return;
    if (this.spareWarmupTimer) {
      clearTimeout(this.spareWarmupTimer);
    }
    this.spareWarmupTimer = setTimeout(() => {
      this.spareWarmupTimer = null;
      if (!this.shouldEnableSpareTab() || this.win.isDestroyed() || this.spareView) return;
      try {
        const id = makeTabId();
        const partition = `persist:tab-${id}`;
        const ses = session.fromPartition(partition);
        const view = new WebContentsView({
          webPreferences: {
            partition,
            contextIsolation: true,
            sandbox: true,
            nodeIntegration: false,
            backgroundThrottling: true,
            // Enables Chromium's built-in PDF viewer instead of downloading PDFs.
            plugins: true,
            ...(this.stealthPreloadPath ? { preload: this.stealthPreloadPath } : {}),
          },
        });
        try {
          view.setBackgroundColor(this.backgroundColor);
        } catch { /* view can already be detached during rapid teardown */ }
        view.webContents.setWebRTCIPHandlingPolicy(this.webrtcPolicy());
        this.spareView = { id, partition, ses, view };
      } catch {
        // Non-fatal; createTab creates views on demand.
      }
    }, delayMs);
    this.spareWarmupTimer.unref?.();
  }

  normalizeUrl(input: string): string {
    return normalizeUrl(input, this.callbacks.getBrowserSettings?.());
  }

  async applyProxyToSession(ses: Session, nodeId: string): Promise<number | null> {
    if (nodeId && nodeId !== DIRECT_NODE_ID && this.callbacks.ensureProxyCoreReady) {
      await this.callbacks.ensureProxyCoreReady();
    }
    const nodes = this.getNodes();
    const countryCode = extractCountryCode(nodeId);
    if (countryCode) {
      const autoPort = computeCountryAutoPorts(nodes).get(countryCode);
      if (autoPort) {
        await ses.setProxy({
          mode: 'fixed_servers',
          proxyRules: `socks5://127.0.0.1:${autoPort}`,
          proxyBypassRules: '<local>',
        });
        return autoPort;
      }
    }

    const node = resolveTargetNode(nodes, nodeId);

    if (!node) {
      if (nodeId && nodeId !== DIRECT_NODE_ID) {
        console.warn(`[TabManager] Proxy target "${nodeId}" unavailable; falling back to direct.`);
        this.callbacks.onProxyFallbackWarning?.(nodeId);
      }
      await ses.setProxy({ mode: 'direct' });
      return null;
    }

    await ses.setProxy({
      mode: 'fixed_servers',
      proxyRules: `socks5://127.0.0.1:${node.localPort}`,
      proxyBypassRules: '<local>',
    });
    return node.localPort;
  }

  async createTab(options: CreateTabOptions = {}): Promise<BrowserTabState> {
    const sourceTab = options.inheritFromTabId ? this.tabs.get(options.inheritFromTabId) : undefined;
    const incognito =
      typeof options.incognito === 'boolean'
        ? options.incognito
        : Boolean(sourceTab?.state.incognito);
    const explicitPartition = options.partition?.trim();
    const inheritedPartition =
      !explicitPartition && sourceTab && typeof options.incognito !== 'boolean'
        ? sourceTab.state.partition
        : !explicitPartition && sourceTab && options.incognito === Boolean(sourceTab.state.incognito)
          ? sourceTab.state.partition
          : '';
    const customPartition = Boolean(explicitPartition || inheritedPartition);
    const useSpare =
      !incognito &&
      !customPartition &&
      !sourceTab &&
      this.spareView !== null &&
      !this.spareView.view.webContents.isDestroyed();
    const spare = useSpare ? this.spareView : null;
    if (spare) {
      this.spareView = null;
    }

    const id = spare?.id ?? makeTabId();
    const partition =
      explicitPartition ||
      inheritedPartition ||
      spare?.partition ||
      (incognito ? `incognito-${id}` : `persist:tab-${id}`);
    const nodeId = options.nodeId?.trim() || sourceTab?.state.nodeId || DIRECT_NODE_ID;
    const url = normalizeUrl(options.url ?? '', this.callbacks.getBrowserSettings?.());
    const browserSettings = this.callbacks.getBrowserSettings?.();
    const fingerprintProtection =
      options.fingerprintProtection ??
      (sourceTab
        ? Boolean(sourceTab.state.fingerprintProtection)
        : Boolean(browserSettings?.ultimateStealthMode || browserSettings?.fingerprintProtectionByDefault));

    const rawZoom = options.zoomFactor ?? sourceTab?.state.zoomFactor;
    const zoomFactor =
      typeof rawZoom === 'number' && Number.isFinite(rawZoom)
        ? Math.min(3, Math.max(0.25, Math.round(rawZoom * 100) / 100))
        : 1;

    // Lazy background restore: keep zero Chromium WebContentsView / StoragePartition
    // until the user actually clicks the tab.
    if (options.lazy && url !== HOME_URL) {
      const lazyId = makeTabId();
      const lazyPartition =
        explicitPartition ||
        inheritedPartition ||
        (incognito ? `incognito-${lazyId}` : `persist:tab-${lazyId}`);
      const lazyState: BrowserTabState = {
        id: lazyId,
        title: options.title?.trim() || url,
        url,
        isLoading: false,
        canGoBack: false,
        canGoForward: false,
        nodeId,
        partition: lazyPartition,
        incognito,
        zoomFactor,
        fingerprintProtection,
        sleeping: true,
        ...(options.profileId ? { profileId: options.profileId } : {}),
        createdAt: Date.now(),
      };
      const lazyTab: ManagedTab = {
        state: lazyState,
        view: null,
        ses: null,
        appliedPort: null,
        lastActiveAt: Date.now(),
        consoleLogs: [],
        disposeListeners: () => {},
        ...(options.fingerprint ? { fingerprintOverrides: options.fingerprint } : {}),
      };
      const insertAfterId = options.insertAfterTabId || options.inheritFromTabId;
      if (insertAfterId && this.tabs.has(insertAfterId)) {
        const ordered = [...this.tabs.entries()];
        const afterIdx = ordered.findIndex(([entryId]) => entryId === insertAfterId);
        ordered.splice(afterIdx + 1, 0, [lazyId, lazyTab]);
        this.tabs.clear();
        for (const [k, v] of ordered) this.tabs.set(k, v);
      } else {
        this.tabs.set(lazyId, lazyTab);
      }
      if (!options.background || !this.activeTabId) {
        this.activeTabId = lazyId;
      }
      this.emitTabs();
      return { ...lazyState };
    }

    const ses = spare?.ses ?? session.fromPartition(partition);

    this.bindDownloadsForSession(ses);
    this.bindLocaleHeadersForSession(ses);
    this.bindPermissionsForSession(ses, partition);
    void Promise.resolve(this.callbacks.onSessionCreated?.(ses)).catch((err) => {
      console.warn('[TabManager] background extension sync failed:', err);
    });

    let appliedPort: number | null = null;
    if (nodeId !== DIRECT_NODE_ID || customPartition) {
      try {
        appliedPort = await this.applyProxyToSession(ses, nodeId);
      } catch (err) {
        console.warn('[TabManager] failed to apply proxy for new tab:', err);
      }
    }
    const proxyFallback = nodeId !== DIRECT_NODE_ID && appliedPort === null;

    // `about:home` is rendered by React inside the main window chrome and never
    // displays a WebContentsView — avoid spawning an idle ~80 MB Chromium
    // renderer process until the tab navigates to a real URL.
    const deferHomeView = url === HOME_URL && !spare;
    const view = deferHomeView
      ? null
      : (spare?.view ??
        new WebContentsView({
          webPreferences: {
            partition,
            contextIsolation: true,
            sandbox: true,
            nodeIntegration: false,
            plugins: true,
            backgroundThrottling: true,
            ...(this.stealthPreloadPath ? { preload: this.stealthPreloadPath } : {}),
          },
        }));
    if (view) {
      try {
        view.setBackgroundColor(this.backgroundColor);
      } catch { /* view can already be detached during rapid teardown */ }
    }

    const state: BrowserTabState = {
      id,
      title: url === HOME_URL ? (incognito ? '无痕新标签页' : HOME_TITLE) : (options.title?.trim() || url),
      url,
      isLoading: url !== HOME_URL,
      canGoBack: false,
      canGoForward: false,
      nodeId,
      partition,
      incognito,
      zoomFactor,
      fingerprintProtection,
      ...(proxyFallback ? { proxyFallback: true } : {}),
      ...(options.profileId ? { profileId: options.profileId } : {}),
      createdAt: Date.now(),
    };

    const tab: ManagedTab = {
      state,
      view,
      ses,
      appliedPort,
      lastActiveAt: Date.now(),
      consoleLogs: [],
      disposeListeners: () => {},
      ...(options.fingerprint ? { fingerprintOverrides: options.fingerprint } : {}),
    };
    const insertAfterId = options.insertAfterTabId || options.inheritFromTabId;
    if (insertAfterId && this.tabs.has(insertAfterId)) {
      const ordered = [...this.tabs.entries()];
      const afterIdx = ordered.findIndex(([entryId]) => entryId === insertAfterId);
      ordered.splice(afterIdx + 1, 0, [id, tab]);
      this.tabs.clear();
      for (const [k, v] of ordered) {
        this.tabs.set(k, v);
      }
    } else {
      this.tabs.set(id, tab);
    }
    this.registerManagedTab(tab);
    if (view) {
      tab.disposeListeners = this.wireTabEvents(tab);

      view.webContents.setWebRTCIPHandlingPolicy(this.webrtcPolicy());
      if (zoomFactor !== 1) {
        try {
          view.webContents.setZoomFactor(zoomFactor);
        } catch { /* zoom is cosmetic; the tab falls back to the default zoom */ }
        view.webContents.once('dom-ready', () => {
          if (!view.webContents.isDestroyed()) {
            try {
              view.webContents.setZoomFactor(tab.state.zoomFactor ?? zoomFactor);
            } catch { /* restored zoom is cosmetic; re-applied on the next attach */ }
          }
        });
      }

      // Give every WebContentsView logical viewport bounds immediately so background
      // or parallel multi-IP tabs never stay at 0x0 before their first attachment.
      const initialBounds = this.viewportBounds ?? { x: 0, y: 80, width: 1280, height: 800 };
      this.applyViewBounds(tab, initialBounds, true);
    }

    if (!options.background || !this.activeTabId) {
      this.activeTabId = id;
      if (this.splitTabId === id) {
        this.splitTabId = null;
      }
    }
    this.syncViewAttachment();
    this.emitTabs();

    if (url !== HOME_URL && view) {
      void (async () => {
        await this.applyLocaleEmulation(tab, { blockOnPortGeo: false });
        await this.loadInTab(tab, url);
      })();
    } else if (view) {
      void this.applyLocaleEmulation(tab, { blockOnPortGeo: false });
    }
    this.scheduleSpareWarmup(500);

    return { ...state };
  }

  closeTab(tabId: string): void {
    const tab = this.tabs.get(tabId);
    if (!tab) return;

    const ids = [...this.tabs.keys()];
    const index = ids.indexOf(tabId);
    const wasActive = this.activeTabId === tabId;

    if (!tab.state.incognito && tab.state.url && tab.state.url !== HOME_URL) {
      this.closedTabs.push({
        url: tab.state.url,
        nodeId: tab.state.nodeId,
        ...(tab.state.partition.startsWith('persist:') ? { partition: tab.state.partition } : {}),
        ...(typeof tab.state.fingerprintProtection === 'boolean'
          ? { fingerprintProtection: tab.state.fingerprintProtection }
          : {}),
        ...(typeof tab.state.zoomFactor === 'number' ? { zoomFactor: tab.state.zoomFactor } : {}),
      });
      if (this.closedTabs.length > 20) {
        this.closedTabs.splice(0, this.closedTabs.length - 20);
      }
    }

    this.tabs.delete(tabId);
    this.unregisterManagedTab(tab);
    tab.disposeListeners();
    this.countryRetries.delete(tabId);
    this.attachedTabIds.delete(tabId);
    const lruIdx = this.tabLruOrder.indexOf(tabId);
    if (lruIdx >= 0) this.tabLruOrder.splice(lruIdx, 1);
    if (this.splitTabId === tabId) {
      this.splitTabId = null;
    }
    if (this.htmlFullscreenTabId === tabId) {
      this.htmlFullscreenTabId = null;
      this.callbacks.onFullscreenChanged?.(this.windowFullscreen);
    }

    if (tab.view) {
      try {
        tab.view.setVisible(false);
      } catch {
        /* view already torn down */
      }
      this.detachView(tab.view);
      try {
        if (!tab.view.webContents.isDestroyed()) {
          tab.view.webContents.close();
        }
      } catch (err) {
        console.warn('[TabManager] failed to close tab contents:', err);
      }
    }

    if (wasActive) {
      const remaining = ids.filter((candidate) => candidate !== tabId);
      this.activeTabId =
        remaining.length === 0
          ? null
          : remaining[Math.min(Math.max(index, 0), remaining.length - 1)] ?? null;
      if (this.splitTabId === this.activeTabId) {
        this.splitTabId = null;
      }
    }

    this.syncViewAttachment();
    this.emitTabs();
  }

  async reopenLastClosedTab(): Promise<BrowserTabState | null> {
    const entry = this.closedTabs.pop();
    if (!entry) return null;
    return this.createTab({
      url: entry.url,
      nodeId: entry.nodeId,
      ...(entry.partition ? { partition: entry.partition } : {}),
      ...(typeof entry.fingerprintProtection === 'boolean'
        ? { fingerprintProtection: entry.fingerprintProtection }
        : {}),
      ...(typeof entry.zoomFactor === 'number' ? { zoomFactor: entry.zoomFactor } : {}),
    });
  }

  switchTabByOffset(delta: number): void {
    const ids = [...this.tabs.keys()];
    if (ids.length <= 1) return;
    const currentIdx = this.activeTabId ? ids.indexOf(this.activeTabId) : 0;
    const safeIdx = currentIdx >= 0 ? currentIdx : 0;
    const nextIdx = (safeIdx + delta + ids.length) % ids.length;
    const targetId = ids[nextIdx];
    if (targetId) this.activateTab(targetId);
  }

  activateTabByIndex(indexOneBased: number): void {
    const ids = [...this.tabs.keys()];
    if (ids.length === 0) return;
    if (indexOneBased === 9) {
      this.activateTab(ids[ids.length - 1]);
      return;
    }
    if (indexOneBased >= 1 && indexOneBased <= ids.length) {
      this.activateTab(ids[indexOneBased - 1]);
    }
  }

  adjustActiveZoom(mode: 'in' | 'out' | 'reset'): number | null {
    if (!this.activeTabId) return null;
    const tab = this.tabs.get(this.activeTabId);
    if (!tab) return null;
    const current = tab.state.zoomFactor ?? 1;
    const next = mode === 'reset' ? 1 : current + (mode === 'in' ? 0.1 : -0.1);
    return this.setTabZoom(this.activeTabId, next);
  }

  activateTab(tabId: string): void {
    const tab = this.tabs.get(tabId);
    if (!tab) return;
    if (this.activeTabId && this.activeTabId !== tabId) {
      const prev = this.tabs.get(this.activeTabId);
      if (prev) prev.lastActiveAt = Date.now();
    }
    this.activeTabId = tabId;
    tab.lastActiveAt = Date.now();
    if (this.splitTabId === tabId) {
      this.splitTabId = null;
    }
    if (this.htmlFullscreenTabId && this.htmlFullscreenTabId !== tabId) {
      this.htmlFullscreenTabId = null;
      this.callbacks.onFullscreenChanged?.(this.windowFullscreen);
    }
    if (tab.state.sleeping && tab.state.url !== HOME_URL) {
      this.ensureTabView(tab, { loadUrl: true });
    }
    this.syncViewAttachment();
    this.emitTabs();
  }

  async navigate(tabId: string, urlOrQuery: string): Promise<void> {
    const tab = this.tabs.get(tabId);
    if (!tab) return;
    tab.lastActiveAt = Date.now();

    const target = normalizeUrl(urlOrQuery, this.callbacks.getBrowserSettings?.());

    if (target === HOME_URL) {
      if (tab.view) {
        const wc = tab.view.webContents;
        if (!wc.isDestroyed()) {
          try {
            wc.stop();
          } catch { /* teardown can land between the guard and stop() */ }
          try {
            wc.navigationHistory.clear();
          } catch { /* history clearing is best-effort on a dying webContents */ }
        }
      }
      tab.hasLoadError = false;
      tab.state.url = HOME_URL;
      tab.state.title = tab.state.incognito ? '无痕新标签页' : HOME_TITLE;
      tab.state.favicon = undefined;
      tab.state.isLoading = false;
      tab.state.sleeping = false;
      tab.state.canGoBack = false;
      tab.state.canGoForward = false;
      this.syncViewAttachment();
      this.emitTabs();
      return;
    }

    this.ensureTabView(tab, { loadUrl: false });
    tab.hasLoadError = false;
    tab.state.url = target;
    tab.state.favicon = undefined;
    tab.state.sleeping = false;
    tab.state.isLoading = true;
    this.syncViewAttachment();
    this.emitTabs();

    const browserSettings = this.callbacks.getBrowserSettings?.();
    const shouldAlignStealth = Boolean(
      browserSettings?.ultimateStealthMode ||
        tab.state.fingerprintProtection ||
        browserSettings?.alignLocaleWithExit,
    );
    const hasFreshPortGeo = (port: number | null): boolean => {
      if (!port) return true;
      const cached = this.portGeoCache.get(port);
      return Boolean(cached && Date.now() - cached.fetchedAt < PORT_GEO_TTL_MS);
    };
    const needsEmulationPrep =
      shouldAlignStealth &&
      (!tab.appliedTimezone || (tab.appliedPort !== null && !hasFreshPortGeo(tab.appliedPort)));

    if (needsEmulationPrep) {
      void (async () => {
        if (tab.appliedPort !== null && !hasFreshPortGeo(tab.appliedPort)) {
          this.warmPortGeoAndReapply(tab.appliedPort);
          const pending = this.pendingPortGeo.get(tab.appliedPort);
          if (pending) {
            let capTimer: NodeJS.Timeout | undefined;
            await Promise.race([
              pending,
              new Promise<void>((resolve) => {
                capTimer = setTimeout(resolve, 350);
                capTimer.unref?.();
              }),
            ]);
            if (capTimer) clearTimeout(capTimer);
          }
        }
        await this.applyLocaleEmulation(tab, { blockOnPortGeo: false });
        await this.loadInTab(tab, target);
      })();
    } else {
      void this.loadInTab(tab, target);
    }
  }

  goBack(tabId: string): void {
    const tab = this.tabs.get(tabId);
    if (!tab || tab.state.url === HOME_URL) return;
    const history = this.historyOf(tab);
    if (history?.canGoBack()) history.goBack();
  }

  goForward(tabId: string): void {
    const tab = this.tabs.get(tabId);
    if (!tab || tab.state.url === HOME_URL) return;
    const history = this.historyOf(tab);
    if (history?.canGoForward()) history.goForward();
  }

  reload(tabId: string, ignoreCache = false): void {
    const tab = this.tabs.get(tabId);
    if (!tab || tab.state.url === HOME_URL) return;
    if (!tab.view || tab.view.webContents.isDestroyed()) {
      this.ensureTabView(tab, { loadUrl: true });
      this.syncViewAttachment();
      return;
    }
    const wc = tab.view.webContents;
    if (wc.isDestroyed()) return;
    const currentUrl = wc.getURL();
    if (
      tab.hasLoadError ||
      !currentUrl ||
      currentUrl === 'about:blank' ||
      isErrorPageUrl(currentUrl)
    ) {
      tab.hasLoadError = false;
      tab.state.isLoading = true;
      this.emitTabs();
      void this.loadInTab(tab, tab.state.url);
      return;
    }
    if (ignoreCache) wc.reloadIgnoringCache();
    else wc.reload();
  }

  stop(tabId: string): void {
    const tab = this.tabs.get(tabId);
    if (!tab || tab.state.url === HOME_URL || !tab.view) return;
    const wc = tab.view.webContents;
    if (wc.isDestroyed()) return;
    wc.stop();
    tab.state.isLoading = false;
    this.emitTabs();
  }

  async setTabNode(tabId: string, nodeId: string, reloadAfter = false): Promise<void> {
    const tab = this.tabs.get(tabId);
    if (!tab) return;

    const nextNodeId = nodeId?.trim() || DIRECT_NODE_ID;
    tab.state.nodeId = nextNodeId;
    this.emitTabs();

    if (!tab.ses) {
      // Sleeping tab without an initialized session yet: proxy applies when woken.
      tab.appliedPort = null;
      return;
    }
    const tabSes = tab.ses;

    const proxyTask = (async () => {
      try {
        tab.appliedPort = await this.applyProxyToSession(tabSes, nextNodeId);
      } catch (err) {
        console.warn('[TabManager] failed to update proxy for tab:', err);
      }
      tab.state.proxyFallback = nextNodeId !== DIRECT_NODE_ID && tab.appliedPort === null;
      for (const candidate of this.tabs.values()) {
        if (candidate !== tab && candidate.ses === tabSes) {
          candidate.state.nodeId = nextNodeId;
          candidate.state.proxyFallback = tab.state.proxyFallback;
          candidate.appliedPort = tab.appliedPort;
        }
      }
      this.emitTabs();
      if (tab.state.url !== HOME_URL) {
        try {
          await tabSes.closeAllConnections();
        } catch (err) {
          console.warn('[TabManager] failed to close tab connections:', err);
        }
      }
    })();

    tab.pendingProxyPromise = proxyTask;
    try {
      await proxyTask;
    } finally {
      if (tab.pendingProxyPromise === proxyTask) {
        tab.pendingProxyPromise = undefined;
      }
    }

    await this.applyLocaleEmulation(tab, { blockOnPortGeo: false });
    this.warmPortGeoAndReapply(tab.appliedPort);

    if (reloadAfter && tab.state.url !== HOME_URL && tab.view) {
      this.reload(tab.state.id, true);
    }
  }

  async setTabFingerprint(tabId: string, enabled: boolean, reloadAfter = false): Promise<void> {
    const tab = this.tabs.get(tabId);
    if (!tab) return;

    const nextEnabled = Boolean(enabled);
    tab.state.fingerprintProtection = nextEnabled;
    await this.applyLocaleEmulation(tab, { blockOnPortGeo: false });
    for (const candidate of this.tabs.values()) {
      if (candidate !== tab && tab.ses && candidate.ses === tab.ses) {
        candidate.state.fingerprintProtection = nextEnabled;
        void this.applyLocaleEmulation(candidate, { blockOnPortGeo: false });
      }
    }
    this.emitTabs();

    if (reloadAfter && tab.state.url !== HOME_URL && tab.view) {
      this.reload(tab.state.id, true);
    }
  }

  async clearTabData(tabId: string): Promise<void> {
    const tab = this.tabs.get(tabId);
    if (!tab) return;
    const ses = tab.ses ?? session.fromPartition(tab.state.partition);
    await ses.clearStorageData().catch(() => {});
    await ses.clearCache().catch(() => {});
    tab.state.favicon = undefined;
    this.emitTabs();
  }

  async clearAllSessionsData(opts: { cache?: boolean; cookies?: boolean }): Promise<void> {
    const tasks: Promise<void>[] = [];
    for (const tab of this.tabs.values()) {
      const ses = tab.ses ?? session.fromPartition(tab.state.partition);
      if (opts.cache) tasks.push(ses.clearCache().catch(() => {}));
      if (opts.cookies) tasks.push(ses.clearStorageData().catch(() => {}));
    }
    await Promise.all(tasks);
  }

  openDevTools(tabId: string): void {
    const tab = this.tabs.get(tabId);
    if (!tab || !tab.view || tab.view.webContents.isDestroyed()) return;
    tab.view.webContents.openDevTools({ mode: 'detach' });
  }

  toggleDevTools(tabId: string): void {
    const tab = this.tabs.get(tabId);
    if (!tab || !tab.view || tab.view.webContents.isDestroyed()) return;
    if (tab.view.webContents.isDevToolsOpened()) {
      tab.view.webContents.closeDevTools();
    } else {
      tab.view.webContents.openDevTools({ mode: 'detach' });
    }
  }

  setTabZoom(tabId: string, zoomFactor: number): number {
    const tab = this.tabs.get(tabId);
    if (!tab) return 1;
    const clamped = Math.min(2.0, Math.max(0.5, Math.round(zoomFactor * 100) / 100));
    tab.state.zoomFactor = clamped;
    if (tab.view && !tab.view.webContents.isDestroyed()) {
      tab.view.webContents.setZoomFactor(clamped);
    }
    // Remember the factor for this origin so other tabs (and future tabs) inherit it.
    const origin = TabManager.originOf(tab.state.url);
    if (origin) {
      this.callbacks.onSiteZoomChange?.(origin, clamped);
    }
    this.emitTabs();
    return clamped;
  }

  /** Mute / unmute a tab's audio output. */
  setTabMuted(tabId: string, muted: boolean): void {
    const tab = this.tabs.get(tabId);
    if (!tab) return;
    if (tab.view && !tab.view.webContents.isDestroyed()) {
      tab.view.webContents.setAudioMuted(Boolean(muted));
    }
    tab.state.muted = Boolean(muted);
    this.emitTabs();
  }

  /** `https://host` origin for http(s) pages, otherwise `null`. */
  static originOf(url: string): string | null {
    if (!url || url === HOME_URL) return null;
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
      return parsed.origin;
    } catch {
      return null;
    }
  }

  findInPage(tabId: string, text: string, options?: { forward?: boolean; findNext?: boolean }): void {
    const tab = this.tabs.get(tabId);
    if (!tab || tab.state.url === HOME_URL || !tab.view || tab.view.webContents.isDestroyed()) return;
    const query = text.trim();
    if (!query) {
      tab.view.webContents.stopFindInPage('clearSelection');
      return;
    }
    tab.view.webContents.findInPage(query, {
      forward: options?.forward ?? true,
      findNext: options?.findNext ?? false,
    });
  }

  stopFindInPage(tabId: string): void {
    const tab = this.tabs.get(tabId);
    if (!tab || !tab.view || tab.view.webContents.isDestroyed()) return;
    tab.view.webContents.stopFindInPage('clearSelection');
  }

  printTab(tabId: string): void {
    const tab = this.tabs.get(tabId);
    if (!tab || tab.state.url === HOME_URL || !tab.view || tab.view.webContents.isDestroyed()) return;
    tab.view.webContents.print({});
  }

  async captureScreenshot(tabId: string): Promise<NativeImage | null> {
    const tab = this.tabs.get(tabId);
    if (!tab || tab.state.url === HOME_URL || !tab.view || tab.view.webContents.isDestroyed()) {
      return this.win.webContents.capturePage();
    }
    return await tab.view.webContents.capturePage();
  }

  setSplitTab(tabId: string | null): void {
    if (!tabId || tabId === this.activeTabId || !this.tabs.has(tabId)) {
      this.splitTabId = null;
    } else {
      this.splitTabId = tabId;
      const splitTab = this.tabs.get(tabId);
      if (splitTab && splitTab.state.sleeping && splitTab.state.url !== HOME_URL) {
        this.ensureTabView(splitTab, { loadUrl: true });
      }
    }
    this.syncViewAttachment();
    this.emitTabs();
  }

  setSplitBounds(left: ViewportBounds, right: ViewportBounds): void {
    const leftBounds = normalizeBounds(left);
    const rightBounds = normalizeBounds(right);
    this.splitLeftBounds = leftBounds;
    this.splitRightBounds = rightBounds;

    // Fast path: both split views are already mounted, so a resize only needs
    // two native setBounds calls instead of a full attachment reconciliation.
    if (
      leftBounds &&
      rightBounds &&
      leftBounds.width > 0 &&
      leftBounds.height > 0 &&
      rightBounds.width > 0 &&
      rightBounds.height > 0 &&
      this.browserVisible &&
      this.activeTabId &&
      this.splitTabId &&
      this.splitTabId !== this.activeTabId &&
      !this.isEffectiveFullscreen()
    ) {
      const active = this.tabs.get(this.activeTabId);
      const split = this.tabs.get(this.splitTabId);
      if (
        active &&
        split &&
        this.attachedTabIds.has(active.state.id) &&
        this.attachedTabIds.has(split.state.id)
      ) {
        if (active.state.url !== HOME_URL) {
          this.applyViewBounds(active, leftBounds);
          this.touchTabLru(active.state.id);
        }
        if (split.state.url !== HOME_URL) {
          this.applyViewBounds(split, rightBounds);
          this.touchTabLru(split.state.id);
        }
        return;
      }
    }

    this.syncViewAttachment();
  }

  setViewportBounds(bounds: ViewportBounds): void {
    const normalized = normalizeBounds(bounds);
    if (!normalized) return;
    const isFs = this.isEffectiveFullscreen();
    if (!isFs || normalized.y > 0) {
      this.viewportBounds = normalized;
    }

    if (!this.browserVisible || this.splitTabId) return;
    const active = this.activeTabId ? this.tabs.get(this.activeTabId) : undefined;
    if (!active || active.state.url === HOME_URL) return;
    if (this.win.isDestroyed() || !active.view || active.view.webContents.isDestroyed()) return;
    if (isFs) {
      this.applyViewBounds(active, this.getFullWindowBounds());
      return;
    }
    if (!this.attachedTabIds.has(active.state.id)) {
      this.syncViewAttachment();
      return;
    }
    this.applyViewBounds(active, normalized);
  }

  setBrowserVisible(visible: boolean): void {
    this.browserVisible = !!visible;
    this.syncViewAttachment();
  }

  /**
   * A tab on a country group rides a kernel `urltest` member that the group
   * re-selects by itself (within ~1 min once the member stops answering). Until
   * that happens the page has already failed, so retry it quietly instead of
   * leaving the user on the error page.
   *
   * Bounded on purpose: two attempts per minute at most, and each one only fires
   * while the tab still shows the same failed URL on the same country target. A
   * group with no healthy member therefore ends on the error page rather than
   * reloading forever.
   */
  private scheduleCountryAutoRetry(tab: ManagedTab, targetUrl: string): void {
    if (!targetUrl || isErrorPageUrl(targetUrl)) return;
    const code = extractCountryCode(tab.state.nodeId);
    if (!code) return;

    const now = Date.now();
    const state = this.countryRetries.get(tab.state.id) ?? { attempts: 0, at: 0 };
    if (now - state.at > 60_000) state.attempts = 0;
    if (state.attempts >= 2) return;
    state.attempts += 1;
    state.at = now;
    this.countryRetries.set(tab.state.id, state);

    const attempt = state.attempts;
    const reloadIfStillFailed = (): void => {
      if (!this.isLive(tab) || !tab.hasLoadError || !tab.view) return;
      if (tab.state.url !== targetUrl) return;
      if (extractCountryCode(tab.state.nodeId) !== code) return;
      const wc = tab.view.webContents;
      if (wc.isDestroyed()) return;
      void wc.loadURL(targetUrl).catch(() => {});
    };

    // On the first failure, immediately ask browser-core's CountryAutoGuard to
    // retest `auto-<CODE>` and drop stale dead sockets before reloading.
    if (attempt === 1 && typeof this.callbacks.onCountryLoadFailure === 'function') {
      void Promise.race([
        this.callbacks.onCountryLoadFailure(code).catch(() => false),
        new Promise<boolean>((resolve) => {
          const t = setTimeout(() => resolve(false), 4500);
          t.unref?.();
        }),
      ]).then((failedOver) => {
        const delayMs = failedOver ? 400 : 3500;
        const timer = setTimeout(reloadIfStillFailed, delayMs);
        timer.unref?.();
      });
      return;
    }

    const delayMs = attempt === 1 ? 5_000 : 15_000;
    const timer = setTimeout(reloadIfStillFailed, delayMs);
    timer.unref?.();
  }

  async refreshProxiesForNodes(): Promise<void> {
    const tabs = [...this.tabs.values()];
    await Promise.all(
      tabs.map(async (tab) => {
        if (!tab.ses) return;
        try {
          const nextPort = await this.applyProxyToSession(tab.ses, tab.state.nodeId);
          tab.state.proxyFallback =
            tab.state.nodeId !== DIRECT_NODE_ID && nextPort === null;
          if (nextPort !== tab.appliedPort) {
            tab.appliedPort = nextPort;
            await tab.ses.closeAllConnections();
          }
          await this.applyLocaleEmulation(tab);
        } catch (err) {
          console.warn('[TabManager] failed to refresh proxy for tab:', err);
        }
      }),
    );
  }

  getTabsState(): TabsChangedPayload {
    return {
      tabs: [...this.tabs.values()].map((tab) => ({ ...tab.state })),
      activeTabId: this.activeTabId,
      splitTabId: this.splitTabId,
    };
  }

  getTab(tabId: string): BrowserTabState | undefined {
    const found = this.tabs.get(tabId);
    return found ? { ...found.state } : undefined;
  }

  getTabWebContents(tabId: string): WebContents | null {
    const found = this.tabs.get(tabId);
    if (!found) return null;
    if (!found.view || found.view.webContents.isDestroyed()) {
      const view = this.ensureTabView(found, { loadUrl: found.state.url !== HOME_URL });
      return view.webContents.isDestroyed() ? null : view.webContents;
    }
    return found.view.webContents;
  }

  getTabConsoleLogs(tabId: string): TabConsoleEntry[] {
    const found = this.tabs.get(tabId);
    return found ? [...found.consoleLogs] : [];
  }

  isTabAttachedAndVisible(tabId: string): boolean {
    return this.browserVisible && this.attachedTabIds.has(tabId);
  }

  async withTabVisibleForCapture<T>(tabId: string, fn: () => Promise<T>): Promise<T> {
    if (this.isTabAttachedAndVisible(tabId) || this.win.isDestroyed()) {
      return await fn();
    }
    const tab = this.tabs.get(tabId);
    if (!tab || !tab.view || tab.view.webContents.isDestroyed()) {
      return await fn();
    }

    const bounds = this.viewportBounds ?? { x: 0, y: 80, width: 1280, height: 800 };
    const view = tab.view;
    try {
      this.win.contentView.addChildView(view);
      this.applyViewBounds(tab, bounds, true);
      view.setVisible(true);
      await new Promise((r) => setTimeout(r, 40));
      return await fn();
    } finally {
      try {
        view.setVisible(false);
        this.detachView(view);
      } catch { /* cleanup must never mask the awaited result in finally */ }
      this.syncViewAttachment();
    }
  }

  async waitForTabLoad(tabId: string, timeoutMs = 15000): Promise<boolean> {
    const found = this.tabs.get(tabId);
    if (!found) return false;
    if (!found.state.isLoading) return true;
    if (!found.view) return false;
    const wc = found.view.webContents;
    if (wc.isDestroyed()) return false;

    return await new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (!wc.isDestroyed()) {
          wc.removeListener('did-stop-loading', onStop);
          wc.removeListener('did-fail-load', onFail);
        }
        resolve(ok);
      };
      // `did-fail-load` also fires for aborted loads (ERR_ABORTED = -3) caused by
      // redirects / downloads, or for sub-frames; those must not be reported as a
      // failed navigation. A main-frame hard failure resolves `false`.
      const onFail = (
        _event: Electron.Event,
        errorCode: number,
        errorDescription: string,
        _validatedUrl: string,
        isMainFrame?: boolean,
      ) => {
        const aborted = errorCode === -3 || /ERR_ABORTED/i.test(errorDescription || '');
        if (isMainFrame === false) return;
        if (aborted) {
          done(true);
          return;
        }
        found.hasLoadError = true;
        done(false);
      };
      const onStop = () => done(true);
      const timer = setTimeout(() => done(false), Math.max(200, timeoutMs));
      wc.once('did-stop-loading', onStop);
      wc.once('did-fail-load', onFail);
    });
  }

  /** WebRTC leak policy configured in browser settings (`proxy-only` by default). */
  private webrtcPolicy(): 'disable_non_proxied_udp' | 'default' {
    const mode = this.callbacks.getBrowserSettings?.().webrtcMode;
    return mode === 'real' ? 'default' : 'disable_non_proxied_udp';
  }

  private permissionKey(partition: string, origin: string, permission: string): string {
    return `${partition}|${origin}|${permission}`;
  }

  /** Map a Chromium permission name onto the coarse names the UI shows. */
  private normalizePermissionName(raw: string): BrowserPermissionName {
    const value = String(raw || '').toLowerCase();
    if (value.startsWith('media')) return 'media';
    if (value === 'geolocation') return 'geolocation';
    if (value === 'notifications') return 'notifications';
    if (value === 'clipboard-read') return 'clipboard-read';
    if (value === 'midi') return 'midi';
    if (value === 'midisysex') return 'midiSysex';
    if (value === 'display-capture') return 'display-capture';
    if (value === 'openexternal') return 'openExternal';
    return 'other';
  }

  /** Applies a permission decision answered by the renderer. */
  grantPermission(requestId: string, allow: boolean, remember = false): void {
    const pending = this.pendingPermissions.get(requestId);
    if (!pending) return;
    this.pendingPermissions.delete(requestId);
    if (remember) {
      this.permissionGrants.set(
        this.permissionKey(pending.partition, pending.origin, pending.permission),
        allow,
      );
    }
    pending.resolve(allow);
  }

  private readonly pendingPermissions = new Map<
    string,
    { partition: string; origin: string; permission: string; resolve: (allow: boolean) => void }
  >();

  /**
   * Installs a permission request handler so pages can never silently obtain
   * camera / microphone / geolocation / notification access. Decisions are
   * remembered per partition + origin when the user ticks "remember".
   */
  private bindPermissionsForSession(ses: Session, partition: string): void {
    if (this.permissionBoundSessions.has(ses)) return;
    this.permissionBoundSessions.add(ses);

    ses.setPermissionRequestHandler((webContents, permission, callback, details) => {
      const rawPermission = String(permission);
      const origin = (() => {
        try {
          return new URL(details?.requestingUrl || webContents.getURL() || '').origin;
        } catch {
          return details?.requestingUrl || '未知来源';
        }
      })();

      // Non-privileged permissions are always allowed; anything that can expose
      // the user, their devices or their location goes through the prompt.
      const coarse = this.normalizePermissionName(rawPermission);
      if (coarse === 'other') {
        callback(true);
        return;
      }

      const key = this.permissionKey(partition, origin, rawPermission);
      const remembered = this.permissionGrants.get(key);
      if (remembered !== undefined) {
        callback(remembered);
        return;
      }

      const tab = [...this.tabs.values()].find((candidate) => candidate.ses === ses);
      const id = `perm_${Date.now().toString(36)}_${(this.permissionSeq += 1)}`;
      let settled = false;
      const finish = (allow: boolean) => {
        if (settled) return;
        settled = true;
        this.pendingPermissions.delete(id);
        try {
          callback(allow);
        } catch {
          // The requesting frame may already be gone.
        }
      };
      this.pendingPermissions.set(id, {
        partition,
        origin,
        permission: rawPermission,
        resolve: finish,
      });

      const mediaTypes =
        coarse === 'media' && 'mediaTypes' in details && Array.isArray(details.mediaTypes)
          ? details.mediaTypes.join(', ')
          : '';
      const payload = {
        id,
        ...(tab ? { tabId: tab.state.id } : {}),
        origin,
        permission: coarse,
        rawPermission,
        ...(mediaTypes ? { details: mediaTypes } : {}),
      };
      const resolveWithRemember = (allow: boolean, remember = false) => {
        if (remember) this.permissionGrants.set(key, allow);
        finish(allow);
      };
      if (this.callbacks.onPermissionRequest) {
        this.callbacks.onPermissionRequest({ payload, resolve: resolveWithRemember });
      } else {
        finish(false);
      }
      // Never leave a page hanging forever waiting for the answer.
      const timer = setTimeout(() => finish(false), 60_000);
      timer.unref?.();
    });

    ses.setPermissionCheckHandler((_webContents, permission, requestingOrigin, details) => {
      const rawPermission = String(permission);
      const coarse = this.normalizePermissionName(rawPermission);
      if (coarse === 'other') return true;
      const origin = (() => {
        try {
          return new URL(details?.requestingUrl || requestingOrigin || '').origin;
        } catch {
          return requestingOrigin || '';
        }
      })();
      return this.permissionGrants.get(this.permissionKey(partition, origin, rawPermission)) === true;
    });
  }

  getAllSessions(): Session[] {
    const sessions: Session[] = [];
    for (const tab of this.tabs.values()) {
      if (tab.ses) sessions.push(tab.ses);
    }
    return sessions;
  }

  reorderTabs(fromIndex: number, toIndex: number): void {
    const entries = [...this.tabs.entries()];
    if (
      fromIndex < 0 ||
      toIndex < 0 ||
      fromIndex >= entries.length ||
      toIndex >= entries.length ||
      fromIndex === toIndex
    ) {
      return;
    }
    const [moved] = entries.splice(fromIndex, 1);
    entries.splice(toIndex, 0, moved);
    this.tabs.clear();
    for (const [k, v] of entries) {
      this.tabs.set(k, v);
    }
    this.emitTabs();
  }

  detachTab(tabId: string): DetachedTab | null {
    const tab = this.tabs.get(tabId);
    if (!tab) return null;

    const view = this.ensureTabView(tab, { loadUrl: tab.state.url !== HOME_URL && Boolean(tab.state.sleeping) });
    const ses = tab.ses ?? session.fromPartition(tab.state.partition);

    const ids = [...this.tabs.keys()];
    const index = ids.indexOf(tabId);
    const wasActive = this.activeTabId === tabId;

    tab.disposeListeners();
    this.tabs.delete(tabId);
    this.unregisterManagedTab(tab);
    this.countryRetries.delete(tabId);
    this.attachedTabIds.delete(tabId);
    const lruIdx = this.tabLruOrder.indexOf(tabId);
    if (lruIdx >= 0) this.tabLruOrder.splice(lruIdx, 1);
    if (this.splitTabId === tabId) {
      this.splitTabId = null;
    }
    if (this.htmlFullscreenTabId === tabId) {
      this.htmlFullscreenTabId = null;
      this.callbacks.onFullscreenChanged?.(this.windowFullscreen);
    }

    try {
      view.setVisible(false);
    } catch { /* tab may be destroyed while hiding; visibility is cosmetic */ }
    this.detachView(view);

    if (wasActive) {
      const remaining = ids.filter((candidate) => candidate !== tabId);
      this.activeTabId =
        remaining.length === 0
          ? null
          : remaining[Math.min(Math.max(index, 0), remaining.length - 1)] ?? null;
      if (this.splitTabId === this.activeTabId) {
        this.splitTabId = null;
      }
    }

    this.syncViewAttachment();
    this.emitTabs();

    return {
      state: tab.state,
      view,
      ses,
      appliedPort: tab.appliedPort,
      fingerprintScriptId: tab.fingerprintScriptId,
      fingerprintScriptRegistered: tab.fingerprintScriptRegistered,
      userAgentOverridden: tab.userAgentOverridden,
      defaultUserAgent: tab.defaultUserAgent,
      appliedLocale: tab.appliedLocale,
      appliedTimezone: tab.appliedTimezone,
    };
  }

  adoptTab(detached: DetachedTab, activate = true): BrowserTabState {
    this.bindDownloadsForSession(detached.ses);
    this.bindLocaleHeadersForSession(detached.ses);
    this.bindPermissionsForSession(detached.ses, detached.state.partition);
    const tab: ManagedTab = {
      state: detached.state,
      view: detached.view,
      ses: detached.ses,
      appliedPort: detached.appliedPort,
      lastActiveAt: Date.now(),
      consoleLogs: [],
      disposeListeners: () => {},
      fingerprintScriptId: detached.fingerprintScriptId,
      fingerprintScriptRegistered: detached.fingerprintScriptRegistered,
      userAgentOverridden: detached.userAgentOverridden,
      defaultUserAgent: detached.defaultUserAgent,
      appliedLocale: detached.appliedLocale,
      appliedTimezone: detached.appliedTimezone,
    };
    this.tabs.set(tab.state.id, tab);
    this.registerManagedTab(tab);
    tab.disposeListeners = this.wireTabEvents(tab);
    void this.applyLocaleEmulation(tab);

    if (!detached.view.webContents.isDestroyed()) {
      try {
        detached.view.webContents.setZoomFactor(detached.state.zoomFactor ?? 1);
      } catch { /* detached tab may be gone already; zoom is cosmetic */ }
    }

    if (activate || !this.activeTabId) {
      this.activeTabId = tab.state.id;
    }
    if (this.splitTabId === tab.state.id) {
      this.splitTabId = null;
    }

    this.syncViewAttachment();
    this.emitTabs();
    return { ...tab.state };
  }

  destroy(): void {
    try {
      this.win.removeListener('resize', this.onWindowResizeBound);
    } catch { /* window may already be destroyed; its listeners went with it */ }
    if (this.tabSleepTimer) {
      clearInterval(this.tabSleepTimer);
      this.tabSleepTimer = null;
    }
    if (this.traySleepTimer) {
      clearTimeout(this.traySleepTimer);
      this.traySleepTimer = null;
    }
    this.disposeSpareView();
    if (this.emitTabsTimer) {
      clearTimeout(this.emitTabsTimer);
      this.emitTabsTimer = null;
    }

    const tabs = [...this.tabs.values()];
    this.tabs.clear();
    this.webContentsIdToTab.clear();
    this.activeDownloads.clear();
    this.activeTabId = null;
    this.splitTabId = null;
    this.attachedTabIds.clear();
    this.tabLruOrder.length = 0;

    for (const tab of tabs) {
      tab.disposeListeners();
      if (!tab.view) continue;
      try {
        tab.view.setVisible(false);
      } catch { /* tab may already be destroyed during window teardown */ }
      this.detachView(tab.view);
      try {
        if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close();
      } catch { /* webContents can die between the guard and close() */ }
    }
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  private touchTabLru(tabId: string): void {
    const idx = this.tabLruOrder.indexOf(tabId);
    if (idx === 0) return;
    if (idx > 0) this.tabLruOrder.splice(idx, 1);
    this.tabLruOrder.unshift(tabId);
  }

  private registerManagedTab(tab: ManagedTab): void {
    if (tab.ses) {
      this.sessionToTab.set(tab.ses, tab);
    }
    if (tab.view && !tab.view.webContents.isDestroyed()) {
      this.webContentsIdToTab.set(tab.view.webContents.id, tab);
    }
  }

  private unregisterManagedTab(tab: ManagedTab): void {
    if (tab.ses && this.sessionToTab.get(tab.ses) === tab) {
      this.sessionToTab.delete(tab.ses);
      // Sessions can be shared by several tabs (same partition); fall back to a
      // surviving tab so request hooks keep seeing a live tab.
      for (const candidate of this.tabs.values()) {
        if (candidate !== tab && candidate.ses === tab.ses) {
          this.sessionToTab.set(tab.ses, candidate);
          break;
        }
      }
    }
    if (tab.view) {
      try {
        const id = tab.view.webContents.id;
        if (this.webContentsIdToTab.get(id) === tab) {
          this.webContentsIdToTab.delete(id);
        }
      } catch { /* webContents already gone; the map entry dies with the manager */ }
    }
  }

  private applyViewBounds(tab: ManagedTab, bounds: ViewportBounds, force = false): void {
    if (!tab.view || tab.view.webContents.isDestroyed()) return;
    if (!force && sameBounds(tab.lastAppliedBounds, bounds)) return;
    try {
      tab.view.setBounds(bounds);
      tab.lastAppliedBounds = {
        x: bounds.x,
        y: bounds.y,
        width: bounds.width,
        height: bounds.height,
      };
    } catch { /* bounds are best-effort; re-applied on the next attach */ }
  }

  private resolveHeaderConfig(tab: ManagedTab): CachedTabHeaderConfig {
    const settings = this.callbacks.getBrowserSettings?.();
    const ultimateStealth = Boolean(settings?.ultimateStealthMode);
    const fingerprintEnabled = ultimateStealth || Boolean(tab.state.fingerprintProtection);
    const alignLocale = Boolean(settings?.alignLocaleWithExit);
    const stealthOsProfile = settings?.stealthOsProfile ?? 'auto';
    const cachedGeo =
      tab.appliedPort !== null ? this.portGeoCache.get(tab.appliedPort) : undefined;
    const portGeoFetchedAt = cachedGeo?.fetchedAt ?? 0;
    const overridesRef = tab.fingerprintOverrides;
    const cached = tab.headerConfig;
    if (
      cached &&
      cached.nodeId === tab.state.nodeId &&
      cached.fingerprintEnabled === fingerprintEnabled &&
      cached.ultimateStealth === ultimateStealth &&
      cached.alignLocale === alignLocale &&
      cached.stealthOsProfile === stealthOsProfile &&
      cached.appliedPort === tab.appliedPort &&
      cached.portGeoFetchedAt === portGeoFetchedAt &&
      cached.overridesRef === overridesRef
    ) {
      return cached;
    }

    const fingerprint = fingerprintEnabled ? this.resolveEffectiveFingerprint(tab) : null;
    const localeProfile =
      !fingerprint && alignLocale
        ? this.resolveTabLocale(tab.state.nodeId, false, tab.appliedPort)
        : null;
    const config: CachedTabHeaderConfig = {
      nodeId: tab.state.nodeId,
      fingerprintEnabled,
      ultimateStealth,
      alignLocale,
      stealthOsProfile,
      appliedPort: tab.appliedPort,
      portGeoFetchedAt,
      overridesRef,
      fingerprint,
      localeProfile,
    };
    tab.headerConfig = config;
    return config;
  }

  private syncViewAttachment(): void {
    if (this.win.isDestroyed()) return;

    const active = this.activeTabId ? this.tabs.get(this.activeTabId) : undefined;
    const split =
      this.splitTabId && this.splitTabId !== this.activeTabId
        ? this.tabs.get(this.splitTabId)
        : undefined;

    const desired = new Map<string, { tab: ManagedTab; bounds: ViewportBounds | null }>();

    const hasPositiveSize = (b: ViewportBounds | null): b is ViewportBounds =>
      Boolean(b && b.width > 0 && b.height > 0);

    const isFs = this.isEffectiveFullscreen();
    const htmlFsTab =
      isFs && this.htmlFullscreenTabId ? this.tabs.get(this.htmlFullscreenTabId) : undefined;

    if (this.browserVisible) {
      if (htmlFsTab && htmlFsTab.view && !htmlFsTab.view.webContents.isDestroyed()) {
        desired.set(htmlFsTab.state.id, { tab: htmlFsTab, bounds: this.getFullWindowBounds() });
        this.touchTabLru(htmlFsTab.state.id);
      } else if (split && !isFs) {
        if (active && active.view && active.state.url !== HOME_URL && hasPositiveSize(this.splitLeftBounds)) {
          desired.set(active.state.id, { tab: active, bounds: this.splitLeftBounds });
          this.touchTabLru(active.state.id);
        }
        if (split.view && split.state.url !== HOME_URL && hasPositiveSize(this.splitRightBounds)) {
          desired.set(split.state.id, { tab: split, bounds: this.splitRightBounds });
          this.touchTabLru(split.state.id);
        }
      } else if (active && active.view && active.state.url !== HOME_URL) {
        const targetBounds = isFs ? this.getFullWindowBounds() : this.viewportBounds;
        if (hasPositiveSize(targetBounds)) {
          desired.set(active.state.id, { tab: active, bounds: targetBounds });
          this.touchTabLru(active.state.id);
        }
      }
    }

    // Keep only a small number of recently used web views attached (1 in lite,
    // 2 in balanced) while browser is visible so background tabs do not hold
    // extra GPU compositor surfaces. When browser is hidden, detach all.
    const maxAttached = this.maxAttachedWebTabs();
    const keepAttached = new Set<string>(desired.keys());
    if (this.browserVisible) {
      for (const lruId of this.tabLruOrder) {
        if (keepAttached.size >= maxAttached) break;
        if (keepAttached.has(lruId)) continue;
        const candidate = this.tabs.get(lruId);
        if (
          candidate &&
          candidate.view &&
          candidate.state.url !== HOME_URL &&
          this.attachedTabIds.has(lruId) &&
          !candidate.view.webContents.isDestroyed()
        ) {
          keepAttached.add(lruId);
        }
      }
    }

    for (const oldId of [...this.attachedTabIds]) {
      if (!desired.has(oldId)) {
        const oldTab = this.tabs.get(oldId);
        if (keepAttached.has(oldId) && oldTab?.view) {
          try {
            oldTab.view.setVisible(false);
          } catch { /* old tab may already be destroyed during reconciliation */ }
        } else {
          this.hideAndDetach(oldTab);
          this.attachedTabIds.delete(oldId);
        }
      }
    }

    for (const [id, { tab, bounds }] of desired.entries()) {
      if (!tab.view) continue;
      if (!this.attachedTabIds.has(id)) {
        try {
          this.win.contentView.addChildView(tab.view);
          this.attachedTabIds.add(id);
        } catch (err) {
          console.warn('[TabManager] failed to attach tab view:', err);
          continue;
        }
      }
      try {
        tab.view.setVisible(true);
      } catch { /* tab may be closed by a concurrent tab-close right after attach */ }
      if (bounds) {
        this.applyViewBounds(tab, bounds);
      }
    }
  }

  private hideAndDetach(tab: ManagedTab | undefined): void {
    if (!tab || !tab.view) return;
    try {
      tab.view.setVisible(false);
    } catch { /* tab may already be destroyed while detaching */ }
    this.detachView(tab.view);
  }

  private detachView(view: WebContentsView): void {
    if (this.win.isDestroyed()) return;
    try {
      this.win.contentView.removeChildView(view);
    } catch { /* window can be destroyed between the guard and this call */ }
  }

  private historyOf(tab: ManagedTab): NavigationHistory | null {
    if (!tab.view) return null;
    const wc = tab.view.webContents;
    if (wc.isDestroyed()) return null;
    return wc.navigationHistory ?? null;
  }

  private syncHistory(tab: ManagedTab): void {
    const history = this.historyOf(tab);
    if (!history) return;
    try {
      tab.state.canGoBack = history.canGoBack();
      tab.state.canGoForward = history.canGoForward();
    } catch { /* history unavailable on a destroyed webContents; state stays stale */ }
  }

  private async loadInTab(tab: ManagedTab, url: string): Promise<void> {
    if (!tab.view) return;
    const wc = tab.view.webContents;
    if (wc.isDestroyed()) return;
    if (tab.pendingProxyPromise) {
      await tab.pendingProxyPromise.catch(() => {});
      if (wc.isDestroyed() || !this.isLive(tab)) return;
    }
    tab.hasLoadError = false;
    try {
      await wc.loadURL(url);
    } catch (err) {
      if (isErrorPageUrl(url)) return;
      const errMsg = err instanceof Error ? err.message : String(err);
      if (!/ERR_ABORTED|-3\b/i.test(errMsg)) {
        console.warn('[TabManager] failed to load url:', url, err);
      }
      if (this.tabs.get(tab.state.id) === tab && !tab.hasLoadError) {
        tab.state.isLoading = false;
        this.emitTabs();
      }
    }
  }

  private isLive(tab: ManagedTab): boolean {
    return this.tabs.get(tab.state.id) === tab && Boolean(tab.view && !tab.view.webContents.isDestroyed());
  }

  private emitTabs(): void {
    if (this.emitTabsTimer) {
      clearTimeout(this.emitTabsTimer);
      this.emitTabsTimer = null;
    }
    try {
      this.callbacks.onTabsChanged(this.getTabsState());
    } catch (err) {
      console.warn('[TabManager] onTabsChanged handler threw:', err);
    }
  }

  private scheduleEmitTabs(): void {
    if (this.emitTabsTimer) return;
    this.emitTabsTimer = setTimeout(() => {
      this.emitTabsTimer = null;
      this.emitTabs();
    }, 16);
    this.emitTabsTimer.unref?.();
  }

  private async ensurePortGeo(port: number | null, timeoutMs = 1500, geoOnly = false): Promise<void> {
    if (!port) return;
    const cached = this.portGeoCache.get(port);
    if (cached && Date.now() - cached.fetchedAt < PORT_GEO_TTL_MS) {
      return;
    }
    const existing = this.pendingPortGeo.get(port);
    if (existing) {
      await existing;
      return;
    }
    const task = (async () => {
      try {
        const info = await lookupExitInfo(port, timeoutMs, undefined, { geoOnly });
        if (info?.timezone || typeof info?.lat === 'number') {
          this.portGeoCache.set(port, {
            timezone: info.timezone,
            lat: info.lat,
            lon: info.lon,
            fetchedAt: Date.now(),
          });
        }
      } catch {
        // Non-fatal; fallback to country default coordinates/timezone.
      } finally {
        this.pendingPortGeo.delete(port);
      }
    })();
    this.pendingPortGeo.set(port, task);
    await task;
  }

  private warmPortGeoAndReapply(port: number | null): void {
    if (!port) return;
    const cached = this.portGeoCache.get(port);
    if (cached && Date.now() - cached.fetchedAt < PORT_GEO_TTL_MS) {
      return;
    }
    void this.ensurePortGeo(port, 1600, true).then(() => {
      const resolved = this.portGeoCache.get(port);
      if (!resolved?.timezone) return;
      for (const candidate of this.tabs.values()) {
        if (
          this.isLive(candidate) &&
          candidate.appliedPort === port &&
          candidate.state.nodeId !== DIRECT_NODE_ID &&
          candidate.appliedTimezone !== resolved.timezone
        ) {
          void this.applyLocaleEmulation(candidate, { blockOnPortGeo: false });
        }
      }
    });
  }

  getInjectionScriptForWebContents(webContentsId: number): string | null {
    const tab = this.webContentsIdToTab.get(webContentsId);
    if (!tab) return null;
    if (!tab.view || tab.view.webContents.isDestroyed() || tab.view.webContents.id !== webContentsId) {
      this.webContentsIdToTab.delete(webContentsId);
      return null;
    }
    if (tab.state.url === HOME_URL) return null;
    const fp = this.resolveHeaderConfig(tab).fingerprint;
    tab.activeFingerprint = fp;
    return fp
      ? buildFingerprintInjectionScript(fp)
      : buildChromeBaselineScript(process.versions.chrome);
  }

  async refreshLocaleAlignment(): Promise<void> {
    await Promise.all([...this.tabs.values()].map((tab) => this.applyLocaleEmulation(tab)));
  }

  private resolveTabLocale(
    nodeId: string,
    forceForFingerprint = false,
    appliedPort: number | null = null,
  ): CountryLocaleProfile | null {
    if (!forceForFingerprint && !this.callbacks.getBrowserSettings?.().alignLocaleWithExit) {
      return null;
    }
    const resolved = resolveLocaleForTarget(this.getNodes(), nodeId);
    if (!resolved) return null;

    if (appliedPort) {
      const cached = this.portGeoCache.get(appliedPort);
      if (cached && Date.now() - cached.fetchedAt < PORT_GEO_TTL_MS) {
        return {
          ...resolved,
          ...(cached.timezone ? { timezone: cached.timezone } : {}),
          ...(typeof cached.lat === 'number' && typeof cached.lon === 'number'
            ? { latitude: cached.lat, longitude: cached.lon }
            : {}),
        };
      }
    }
    return resolved;
  }

  private resolveEffectiveFingerprint(tab: ManagedTab): TabFingerprintProfile | null {
    const settings = this.callbacks.getBrowserSettings?.();
    const ultimateStealth = Boolean(settings?.ultimateStealthMode);
    const fpEnabled = ultimateStealth || Boolean(tab.state.fingerprintProtection);
    if (!fpEnabled) return null;

    const localeProfile = this.resolveTabLocale(tab.state.nodeId, true, tab.appliedPort);
    const stealthOs = settings?.stealthOsProfile ?? 'auto';
    const osOverride: 'host' | 'win' | 'mac' | 'linux' =
      stealthOs === 'auto'
        ? ultimateStealth && tab.state.nodeId !== DIRECT_NODE_ID
          ? 'linux'
          : 'host'
        : stealthOs;

    const base = deriveFingerprintProfile(tab.state.partition, localeProfile, process.platform, {
      osOverride,
      ultimateStealth,
    });

    const overrides = tab.fingerprintOverrides;
    if (!overrides) return base;
    return {
      ...base,
      ...(typeof overrides.hardwareConcurrency === 'number'
        ? { hardwareConcurrency: overrides.hardwareConcurrency }
        : {}),
      ...(typeof overrides.deviceMemory === 'number' ? { deviceMemory: overrides.deviceMemory } : {}),
      ...(overrides.webglVendor ? { webglVendor: overrides.webglVendor } : {}),
      ...(overrides.webglRenderer ? { webglRenderer: overrides.webglRenderer } : {}),
      ...(overrides.acceptLanguage ? { acceptLanguage: overrides.acceptLanguage } : {}),
      ...(overrides.acceptLanguage
        ? { locale: overrides.acceptLanguage.split(',')[0].split(';')[0].trim() }
        : {}),
      ...(overrides.timezone ? { timezone: overrides.timezone } : {}),
      ...(overrides.canvasNoise === false ? { canvasNoise: false } : {}),
    };
  }

  /** Re-applies a user-chosen per-origin zoom factor after a navigation commit. */
  private applyStoredSiteZoom(tab: ManagedTab): void {
    if (tab.state.url === HOME_URL) return;
    const origin = TabManager.originOf(tab.state.url);
    if (!origin) return;
    const zoom = this.callbacks.getBrowserSettings?.().siteZoom?.[origin];
    if (typeof zoom !== 'number' || !Number.isFinite(zoom)) return;
    if (!tab.view || tab.view.webContents.isDestroyed()) return;
    const clamped = Math.min(2, Math.max(0.5, Math.round(zoom * 100) / 100));
    try {
      tab.view.webContents.setZoomFactor(clamped);
      tab.state.zoomFactor = clamped;
    } catch {
      // webContents may be tearing down
    }
  }

  private bindLocaleHeadersForSession(ses: Session): void {
    if (this.localeBoundSessions.has(ses)) return;
    this.localeBoundSessions.add(ses);

    ses.webRequest.onBeforeRequest((details, callback) => {
      const tab = this.sessionToTab.get(ses);
      if (
        tab &&
        this.callbacks.getBrowserSettings?.().ultimateStealthMode &&
        tab.state.nodeId !== DIRECT_NODE_ID
      ) {
        const url = details.url || '';
        if (/^https?:\/\/\[/i.test(url)) {
          callback({ cancel: true });
          return;
        }
        try {
          const host = new URL(url).hostname;
          if (/(?:^|\.)(?:ipv6|ip6|v6)\./i.test(host)) {
            callback({ cancel: true });
            return;
          }
        } catch { /* malformed/custom-scheme URL; the IPv6-literal check does not apply */ }
      }
      callback({});
    });

    ses.webRequest.onBeforeSendHeaders((details, callback) => {
      const passthrough = () => callback({ requestHeaders: details.requestHeaders });

      const tab = this.sessionToTab.get(ses);
      if (!tab) {
        passthrough();
        return;
      }

      const config = this.resolveHeaderConfig(tab);
      const fp = config.fingerprint;
      tab.activeFingerprint = fp;
      if (fp) {
        const presentLower = new Set(Object.keys(details.requestHeaders).map((k) => k.toLowerCase()));
        const nextHeaders: Record<string, string | string[]> = {};
        for (const [k, v] of Object.entries(details.requestHeaders)) {
          if (!STRIPPED_STEALTH_HEADERS.has(k.toLowerCase())) {
            nextHeaders[k] = v;
          }
        }
        nextHeaders['Accept-Language'] = fp.acceptLanguage;
        nextHeaders['User-Agent'] = fp.userAgent;
        nextHeaders['Sec-CH-UA'] = fp.secChUa;
        nextHeaders['Sec-CH-UA-Platform'] = fp.secChUaPlatform;
        nextHeaders['Sec-CH-UA-Mobile'] = fp.secChUaMobile;

        if (presentLower.has('sec-ch-ua-full-version-list')) {
          nextHeaders['Sec-CH-UA-Full-Version-List'] = fp.secChUaFullVersionList;
        }
        if (presentLower.has('sec-ch-ua-platform-version')) {
          nextHeaders['Sec-CH-UA-Platform-Version'] = `"${fp.userAgentMetadata.platformVersion}"`;
        }
        if (presentLower.has('sec-ch-ua-arch')) {
          nextHeaders['Sec-CH-UA-Arch'] = `"${fp.userAgentMetadata.architecture}"`;
        }
        if (presentLower.has('sec-ch-ua-bitness')) {
          nextHeaders['Sec-CH-UA-Bitness'] = `"${fp.userAgentMetadata.bitness}"`;
        }
        if (presentLower.has('sec-ch-ua-model')) {
          nextHeaders['Sec-CH-UA-Model'] = `"${fp.userAgentMetadata.model}"`;
        }
        if (presentLower.has('sec-ch-ua-wow64')) {
          nextHeaders['Sec-CH-UA-WoW64'] = fp.userAgentMetadata.wow64 ? '?1' : '?0';
        }
        callback({ requestHeaders: nextHeaders });
        return;
      }

      const profile = config.localeProfile;
      const normalHints = STANDARD_CHROME_CLIENT_HINTS;
      let mutated = false;
      const nextHeaders: Record<string, string | string[]> = {};

      for (const [k, v] of Object.entries(details.requestHeaders)) {
        const lower = k.toLowerCase();
        if (lower === 'accept-language' && profile?.acceptLanguage) {
          mutated = true;
          continue;
        }
        if (lower === 'user-agent' && typeof v === 'string' && /Electron\/|(?:prismx|multiroute-browser)\//i.test(v)) {
          nextHeaders[k] = sanitizeChromeUserAgent(v, process.versions.chrome);
          mutated = true;
          continue;
        }
        if (lower === 'sec-ch-ua') {
          nextHeaders[k] = normalHints.secChUa;
          mutated = true;
          continue;
        }
        if (lower === 'sec-ch-ua-full-version-list') {
          nextHeaders[k] = normalHints.secChUaFullVersionList;
          mutated = true;
          continue;
        }
        nextHeaders[k] = v;
      }
      if (profile?.acceptLanguage) {
        nextHeaders['Accept-Language'] = profile.acceptLanguage;
        mutated = true;
      }
      callback({ requestHeaders: mutated ? nextHeaders : details.requestHeaders });
    });
  }

  private async sendCdpCommand(
    wc: WebContents,
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = 1500,
  ): Promise<{ ok: boolean; value?: unknown }> {
    if (wc.isDestroyed() || !wc.debugger.isAttached()) {
      return { ok: false };
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      const value = await Promise.race([
        wc.debugger.sendCommand(method, params),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error(`CDP timeout: ${method}`)), timeoutMs);
          timer.unref?.();
        }),
      ]);
      return { ok: true, value };
    } catch (err) {
      if (!wc.isDestroyed()) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!/target closed|not attached/i.test(msg)) {
          console.warn(`[TabManager] CDP ${method} failed:`, msg);
        }
      }
      return { ok: false };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async setLocaleOverrideSafe(
    wc: WebContents,
    tab: ManagedTab,
    nextLocale: string,
  ): Promise<void> {
    if (tab.appliedLocale === nextLocale) return;
    if (tab.appliedLocale && nextLocale) {
      await this.sendCdpCommand(wc, 'Emulation.setLocaleOverride', { locale: '' });
      tab.appliedLocale = '';
    }
    const res = await this.sendCdpCommand(wc, 'Emulation.setLocaleOverride', {
      locale: nextLocale,
    });
    if (res.ok) {
      tab.appliedLocale = nextLocale;
    }
  }

  private async applyLocaleEmulation(
    tab: ManagedTab,
    options?: { blockOnPortGeo?: boolean },
  ): Promise<void> {
    if (!tab.view) return;
    const wc = tab.view.webContents;
    if (wc.isDestroyed() || wc.isDevToolsOpened()) return;

    const settings = this.callbacks.getBrowserSettings?.();
    const shouldLookupPortGeo =
      tab.appliedPort !== null &&
      tab.state.nodeId !== DIRECT_NODE_ID &&
      Boolean(
        settings?.ultimateStealthMode ||
          tab.state.fingerprintProtection ||
          settings?.alignLocaleWithExit,
      );
    if (shouldLookupPortGeo) {
      if (options?.blockOnPortGeo) {
        await this.ensurePortGeo(tab.appliedPort, 1500, true);
      } else {
        this.warmPortGeoAndReapply(tab.appliedPort);
      }
    }

    const fp = this.resolveEffectiveFingerprint(tab);
    tab.activeFingerprint = fp;
    const localeProfile = fp
      ? null
      : this.resolveTabLocale(tab.state.nodeId, false, tab.appliedPort);

    if (
      !fp &&
      !localeProfile &&
      !wc.debugger.isAttached() &&
      !tab.fingerprintScriptId &&
      !tab.userAgentOverridden
    ) {
      return;
    }

    try {
      if (fp) {
        if (!wc.debugger.isAttached()) {
          wc.debugger.attach('1.3');
        }

        const previousScriptId = tab.fingerprintScriptId;
        tab.fingerprintScriptId = undefined;
        tab.fingerprintScriptRegistered = false;

        if (!tab.defaultUserAgent) {
          tab.defaultUserAgent = wc.getUserAgent() || undefined;
        }
        // Set Electron WebContents UA *before* CDP Emulation.setUserAgentOverride
        // because WebContents::SetUserAgent overwrites Blink UA override without metadata.
        wc.setUserAgent(fp.userAgent);
        tab.userAgentOverridden = true;

        const cdpUserAgentMetadata = {
          brands: fp.userAgentMetadata.brands,
          fullVersionList: fp.userAgentMetadata.fullVersionList,
          platform: fp.userAgentMetadata.platform,
          platformVersion: fp.userAgentMetadata.platformVersion,
          architecture: fp.userAgentMetadata.architecture,
          model: fp.userAgentMetadata.model,
          mobile: fp.userAgentMetadata.mobile,
          bitness: fp.userAgentMetadata.bitness,
          wow64: fp.userAgentMetadata.wow64,
        };

        const [, , scriptRes] = await Promise.all([
          this.sendCdpCommand(wc, 'Page.enable'),
          previousScriptId
            ? this.sendCdpCommand(wc, 'Page.removeScriptToEvaluateOnNewDocument', {
                identifier: previousScriptId,
              })
            : Promise.resolve(),
          this.sendCdpCommand(wc, 'Page.addScriptToEvaluateOnNewDocument', {
            source: buildFingerprintInjectionScript(fp),
          }),
          (async () => {
            const uaRes = await this.sendCdpCommand(wc, 'Emulation.setUserAgentOverride', {
              userAgent: fp.userAgent,
              acceptLanguage: fp.acceptLanguage,
              platform: fp.platform,
              userAgentMetadata: cdpUserAgentMetadata,
            });
            if (!uaRes.ok) {
              await this.sendCdpCommand(wc, 'Emulation.setUserAgentOverride', {
                userAgent: fp.userAgent,
                acceptLanguage: fp.acceptLanguage,
                platform: fp.platform,
              });
            }
          })(),
          (async () => {
            const nextTz = fp.timezone ?? '';
            if (tab.appliedTimezone !== nextTz) {
              const tzRes = await this.sendCdpCommand(wc, 'Emulation.setTimezoneOverride', {
                timezoneId: nextTz,
              });
              if (tzRes.ok) tab.appliedTimezone = nextTz;
            }
          })(),
          // Native override: unlike a JS getter on Navigator.prototype this is
          // applied inside Blink, so navigator.hardwareConcurrency still reads
          // as a native accessor. A rejected command just leaves the real core
          // count in place -- a valid Chrome value, never a detectable wrapper.
          this.sendCdpCommand(wc, 'Emulation.setHardwareConcurrencyOverride', {
            hardwareConcurrency: fp.hardwareConcurrency,
          }),
          this.setLocaleOverrideSafe(wc, tab, fp.locale),
          typeof fp.latitude === 'number' && typeof fp.longitude === 'number'
            ? this.sendCdpCommand(wc, 'Emulation.setGeolocationOverride', {
                latitude: fp.latitude,
                longitude: fp.longitude,
                accuracy: fp.accuracy ?? 65,
              })
            : this.sendCdpCommand(wc, 'Emulation.clearGeolocationOverride'),
        ]);

        const scriptResult = scriptRes.value as { identifier?: string } | undefined;
        tab.fingerprintScriptId =
          typeof scriptResult?.identifier === 'string' ? scriptResult.identifier : undefined;
        tab.fingerprintScriptRegistered = Boolean(tab.fingerprintScriptId);
        return;
      }

      if (tab.fingerprintScriptId) {
        const previousId = tab.fingerprintScriptId;
        tab.fingerprintScriptId = undefined;
        tab.fingerprintScriptRegistered = false;
        if (wc.debugger.isAttached()) {
          await this.sendCdpCommand(wc, 'Page.removeScriptToEvaluateOnNewDocument', {
            identifier: previousId,
          });
        }
      }

      if (tab.userAgentOverridden) {
        const defaultUserAgent = tab.defaultUserAgent || '';
        wc.setUserAgent(defaultUserAgent);
        tab.userAgentOverridden = false;
        if (wc.debugger.isAttached()) {
          await this.sendCdpCommand(wc, 'Emulation.setUserAgentOverride', {
            userAgent: defaultUserAgent,
          });
        }
      }

      if (wc.debugger.isAttached()) {
        await this.sendCdpCommand(wc, 'Emulation.clearGeolocationOverride');
        // 0 restores the real core count (CDP treats it as "default").
        await this.sendCdpCommand(wc, 'Emulation.setHardwareConcurrencyOverride', {
          hardwareConcurrency: 0,
        });
      }

      if (localeProfile) {
        if (!wc.debugger.isAttached()) {
          wc.debugger.attach('1.3');
        }
        await Promise.all([
          (async () => {
            if (tab.appliedTimezone !== localeProfile.timezone) {
              const tzRes = await this.sendCdpCommand(wc, 'Emulation.setTimezoneOverride', {
                timezoneId: localeProfile.timezone,
              });
              if (tzRes.ok) tab.appliedTimezone = localeProfile.timezone;
            }
          })(),
          this.setLocaleOverrideSafe(wc, tab, localeProfile.locale),
        ]);
      } else if (wc.debugger.isAttached()) {
        await Promise.all([
          tab.appliedTimezone
            ? this.sendCdpCommand(wc, 'Emulation.setTimezoneOverride', { timezoneId: '' })
            : Promise.resolve(),
          this.setLocaleOverrideSafe(wc, tab, ''),
        ]);
        tab.appliedTimezone = '';
        try {
          wc.debugger.detach();
        } catch { /* detach throws when no debugger is attached; nothing left to clean */ }
      }
    } catch {
      // Debugger/emulation can fail if DevTools attaches concurrently or the
      // target closes mid-call; never let that break tab lifecycle.
    }
  }

  pauseDownload(id: string): boolean {
    const entry = this.activeDownloads.get(id);
    if (!entry) return false;
    try {
      if (!entry.item.isPaused()) {
        entry.item.pause();
      }
      entry.emitCurrent(0);
      return true;
    } catch {
      return false;
    }
  }

  resumeDownload(id: string): boolean {
    const entry = this.activeDownloads.get(id);
    if (!entry) return false;
    try {
      if (entry.item.canResume()) {
        entry.item.resume();
      }
      entry.emitCurrent(0);
      return true;
    } catch {
      return false;
    }
  }

  cancelDownload(id: string): boolean {
    const entry = this.activeDownloads.get(id);
    if (!entry) return false;
    try {
      entry.item.cancel();
      return true;
    } catch {
      return false;
    }
  }

  private bindDownloadsForSession(ses: Session): void {
    if (this.downloadBoundSessions.has(ses)) return;
    this.downloadBoundSessions.add(ses);

    ses.on('will-download', (_event, item) => {
      const id = `dl_${crypto.randomBytes(5).toString('hex')}`;
      const startedAt = Date.now();
      const downloadsDir = app.getPath('downloads');
      try {
        fs.mkdirSync(downloadsDir, { recursive: true });
      } catch { /* directory normally exists; a real save failure is warned below */ }

      const safeFilename = sanitizeDownloadFilename(item.getFilename() || 'download');
      const finalTargetPath = allocateUniqueFilePath(downloadsDir, safeFilename, (p) =>
        fs.existsSync(p),
      );
      let tempPath = `${finalTargetPath}.crdownload`;
      try {
        item.setSavePath(tempPath);
      } catch (err) {
        console.warn('[TabManager] failed to set .crdownload save path:', err);
        tempPath = item.getSavePath() || finalTargetPath;
      }

      let lastSpeedBytes = 0;
      let lastSpeedAt = startedAt;
      let currentSpeedBps = 0;

      const emitItem = (
        state: DownloadItem['state'],
        overrides?: Partial<
          Pick<
            DownloadItem,
            'filename' | 'savePath' | 'receivedBytes' | 'totalBytes' | 'paused' | 'canResume' | 'speedBps'
          >
        >,
      ) => {
        let paused = false;
        let canResume = false;
        try {
          paused = item.isPaused();
          canResume = item.canResume();
        } catch { /* item can be destroyed after completion; defaults stay false */ }
        this.callbacks.onDownloadUpdate?.({
          id,
          filename: overrides?.filename ?? path.basename(finalTargetPath),
          url: item.getURL(),
          savePath: overrides?.savePath ?? '',
          receivedBytes: overrides?.receivedBytes ?? item.getReceivedBytes(),
          totalBytes: overrides?.totalBytes ?? item.getTotalBytes(),
          state,
          startedAt,
          paused: overrides?.paused ?? paused,
          canResume: overrides?.canResume ?? canResume,
          speedBps: overrides?.speedBps ?? (paused ? 0 : currentSpeedBps),
        });
      };

      this.activeDownloads.set(id, {
        item,
        emitCurrent: (overrideSpeed) => {
          if (overrideSpeed !== undefined) {
            currentSpeedBps = overrideSpeed;
            lastSpeedBytes = item.getReceivedBytes();
            lastSpeedAt = Date.now();
          }
          const st = item.getState();
          emitItem(st === 'interrupted' ? 'interrupted' : 'progressing');
        },
      });

      emitItem('progressing');
      let lastUpdateEmitAt = startedAt;
      let lastState: string = 'progressing';
      let lastPaused = false;
      let lastCanResume = false;

      item.on('updated', (_e, dlState) => {
        const mappedState: DownloadItem['state'] =
          dlState === 'interrupted' ? 'interrupted' : 'progressing';
        const now = Date.now();
        let paused = false;
        let canResume = false;
        try {
          paused = item.isPaused();
          canResume = item.canResume();
        } catch { /* item can be destroyed mid-update; defaults stay false */ }
        const received = item.getReceivedBytes();
        if (paused) {
          currentSpeedBps = 0;
          lastSpeedBytes = received;
          lastSpeedAt = now;
        } else if (now - lastSpeedAt >= 250) {
          const deltaBytes = Math.max(0, received - lastSpeedBytes);
          const deltaMs = Math.max(1, now - lastSpeedAt);
          currentSpeedBps = Math.round((deltaBytes * 1000) / deltaMs);
          lastSpeedBytes = received;
          lastSpeedAt = now;
        }
        if (
          mappedState !== lastState ||
          paused !== lastPaused ||
          canResume !== lastCanResume ||
          now - lastUpdateEmitAt >= 200
        ) {
          lastUpdateEmitAt = now;
          lastState = mappedState;
          lastPaused = paused;
          lastCanResume = canResume;
          emitItem(mappedState);
        }
      });

      item.once('done', (_e, dlState) => {
        this.activeDownloads.delete(id);
        // Finalize asynchronously: a large cross-volume copy must never block the
        // main thread / renderer while the download finishes.
        void (async () => {
          if (dlState === 'completed') {
            let resolvedFinal = finalTargetPath;
            const actualTempPath = item.getSavePath() || tempPath;
            try {
              if (actualTempPath && actualTempPath !== resolvedFinal) {
                let targetExists = false;
                try {
                  await fs.promises.access(resolvedFinal);
                  targetExists = true;
                } catch { /* target does not exist yet */ }
                if (targetExists) {
                  let existingNames: Set<string> | null = null;
                  try {
                    existingNames = new Set(await fs.promises.readdir(downloadsDir));
                  } catch {
                    existingNames = null;
                  }
                  const checkedNames = existingNames;
                  resolvedFinal = allocateUniqueFilePath(
                    downloadsDir,
                    path.basename(finalTargetPath),
                    checkedNames
                      ? (candidate) => checkedNames.has(path.basename(candidate))
                      : (candidate) => fs.existsSync(candidate),
                  );
                }
                try {
                  await fs.promises.rename(actualTempPath, resolvedFinal);
                } catch {
                  await fs.promises.copyFile(actualTempPath, resolvedFinal);
                  await fs.promises.rm(actualTempPath, { force: true });
                }
              }
            } catch (err) {
              console.warn('[TabManager] failed to finalize download file:', err);
              resolvedFinal = actualTempPath;
            }

            let finalBytes = item.getReceivedBytes();
            try {
              if (resolvedFinal) {
                finalBytes = (await fs.promises.stat(resolvedFinal)).size;
              }
            } catch { /* stat failure falls back to the received-byte count */ }

            emitItem('completed', {
              filename: path.basename(resolvedFinal),
              savePath: resolvedFinal,
              receivedBytes: finalBytes,
              totalBytes: Math.max(finalBytes, item.getTotalBytes()),
              paused: false,
              canResume: false,
              speedBps: 0,
            });
            return;
          }

          const actualTempPath = item.getSavePath() || tempPath;
          if (actualTempPath) {
            try {
              await fs.promises.rm(actualTempPath, { force: true });
            } catch { /* temp-file cleanup is best-effort */ }
          }
          emitItem(dlState === 'cancelled' ? 'cancelled' : 'interrupted', {
            savePath: '',
            paused: false,
            canResume: false,
            speedBps: 0,
          });
        })().catch((err) => {
          console.warn('[TabManager] failed to finalize download:', err);
        });
      });
    });
  }

  private wireTabEvents(tab: ManagedTab): () => void {
    if (!tab.view) return () => {};
    const wc = tab.view.webContents;
    if (wc.isDestroyed()) return () => {};

    wc.setWindowOpenHandler(({ url: popupUrl, disposition }) => {
      void this.createTab({
        url: popupUrl,
        inheritFromTabId: tab.state.id,
        insertAfterTabId: tab.state.id,
        background: disposition === 'background-tab',
      });
      return { action: 'deny' };
    });

    const onContextMenu = (_event: Electron.Event, params: Electron.ContextMenuParams) => {
      if (!this.isLive(tab) || this.win.isDestroyed()) return;
      const linkUrl =
        typeof params.linkURL === 'string' && /^https?:\/\//i.test(params.linkURL)
          ? params.linkURL
          : '';
      const selText = typeof params.selectionText === 'string' ? params.selectionText.trim() : '';
      const history = this.historyOf(tab);
      const template: Electron.MenuItemConstructorOptions[] = [];

      if (linkUrl) {
        template.push(
          {
            label: '在新标签页中打开链接（延续当前环境与 Cookie）',
            click: () => {
              void this.createTab({
                url: linkUrl,
                inheritFromTabId: tab.state.id,
                insertAfterTabId: tab.state.id,
              });
            },
          },
          {
            label: '在后台标签页打开链接',
            click: () => {
              void this.createTab({
                url: linkUrl,
                inheritFromTabId: tab.state.id,
                insertAfterTabId: tab.state.id,
                background: true,
              });
            },
          },
          {
            label: '用全新独立环境打开链接（不含 Cookie）',
            click: () => {
              void this.createTab({
                url: linkUrl,
                nodeId: tab.state.nodeId,
                insertAfterTabId: tab.state.id,
              });
            },
          },
          {
            label: '复制链接地址',
            click: () => clipboard.writeText(linkUrl),
          },
          { type: 'separator' },
        );
      }

      if (selText) {
        const shortSel = selText.length > 18 ? `${selText.slice(0, 18)}…` : selText;
        template.push(
          { label: '复制', role: 'copy' },
          {
            label: `在新标签页搜索 “${shortSel}”`,
            click: () => {
              const searchUrl = normalizeUrl(selText, this.callbacks.getBrowserSettings?.());
              void this.createTab({
                url: searchUrl,
                inheritFromTabId: tab.state.id,
                insertAfterTabId: tab.state.id,
              });
            },
          },
          { type: 'separator' },
        );
      }

      if (params.isEditable) {
        template.push(
          { label: '剪切', role: 'cut' },
          { label: '复制', role: 'copy' },
          { label: '粘贴', role: 'paste' },
          { label: '全选', role: 'selectAll' },
          { type: 'separator' },
        );
      }

      template.push(
        {
          label: '后退',
          enabled: Boolean(history?.canGoBack()),
          click: () => this.goBack(tab.state.id),
        },
        {
          label: '前进',
          enabled: Boolean(history?.canGoForward()),
          click: () => this.goForward(tab.state.id),
        },
        {
          label: '重新加载',
          click: () => this.reload(tab.state.id),
        },
        { type: 'separator' },
        {
          label: '检查元素',
          click: () => {
            if (!wc.isDestroyed()) {
              wc.inspectElement(params.x, params.y);
            }
          },
        },
      );

      Menu.buildFromTemplate(template).popup({ window: this.win });
    };

    const recordHistory = (visitUrl: string) => {
      if (
        visitUrl &&
        !visitUrl.startsWith('about:') &&
        !visitUrl.startsWith('chrome-extension://') &&
        !tab.state.incognito
      ) {
        this.callbacks.onHistoryVisit?.({
          url: visitUrl,
          title: tab.state.title || visitUrl,
          nodeId: tab.state.nodeId,
          partition: tab.state.partition,
          fingerprintProtection: Boolean(tab.state.fingerprintProtection),
          zoomFactor: tab.state.zoomFactor,
        });
      }
    };

    const onFindInPage = (_event: Electron.Event, result: Electron.Result) => {
      if (!this.isLive(tab)) return;
      this.callbacks.onFindResult?.({
        tabId: tab.state.id,
        activeMatchOrdinal: result.activeMatchOrdinal,
        matches: result.matches,
        finalUpdate: result.finalUpdate,
      });
    };

    const onTitleUpdated = (_event: Electron.Event, title: string) => {
      if (!this.isLive(tab) || tab.state.url === HOME_URL) return;
      const currentUrl = wc.getURL();
      if (isErrorPageUrl(currentUrl)) return;
      const nextTitle = (title ?? '').trim();
      if (nextTitle) {
        tab.state.title = nextTitle;
        if (
          !tab.hasLoadError &&
          !tab.state.incognito &&
          tab.state.url &&
          !tab.state.url.startsWith('about:') &&
          !tab.state.url.startsWith('chrome-extension://')
        ) {
          this.callbacks.onHistoryTitleUpdate?.({
            url: tab.state.url,
            partition: tab.state.partition,
            title: nextTitle,
          });
        }
      }
      this.scheduleEmitTabs();
    };

    const onStartLoading = () => {
      if (!this.isLive(tab) || tab.state.url === HOME_URL) return;
      tab.state.isLoading = true;
      this.scheduleEmitTabs();
    };

    const onStopLoading = () => {
      if (!this.isLive(tab) || tab.state.url === HOME_URL) return;
      const currentUrl = wc.getURL();
      if (currentUrl && !isErrorPageUrl(currentUrl)) {
        tab.state.url = currentUrl;
      }
      tab.state.isLoading = false;
      this.syncHistory(tab);
      this.emitTabs();
      this.syncViewAttachment();
    };

    const onDidNavigate = (_event: Electron.Event, url: string) => {
      if (!this.isLive(tab) || tab.state.url === HOME_URL) return;
      if (isErrorPageUrl(url)) {
        tab.state.isLoading = false;
        this.emitTabs();
        this.syncViewAttachment();
        return;
      }
      tab.hasLoadError = false;
      this.countryRetries.delete(tab.state.id);
      if (url) tab.state.url = url;
      tab.state.isLoading = false;
      this.applyStoredSiteZoom(tab);
      this.syncHistory(tab);
      this.emitTabs();
      this.syncViewAttachment();
      recordHistory(url);
    };

    const onDidNavigateInPage = (_event: Electron.Event, url: string) => {
      if (!this.isLive(tab) || tab.state.url === HOME_URL) return;
      if (isErrorPageUrl(url)) return;
      if (url) tab.state.url = url;
      this.syncHistory(tab);
      this.scheduleEmitTabs();
      recordHistory(url);
    };

    const onAudioStateChanged = () => {
      if (!this.isLive(tab)) return;
      try {
        tab.state.audible = wc.isCurrentlyAudible();
      } catch {
        tab.state.audible = false;
      }
      this.scheduleEmitTabs();
    };

    const onFaviconUpdated = (_event: Electron.Event, favicons: string[]) => {
      if (!this.isLive(tab) || tab.state.url === HOME_URL) return;
      const favicon = Array.isArray(favicons) ? favicons[0] : undefined;
      tab.state.favicon = favicon || undefined;
      this.scheduleEmitTabs();
    };

    const onDidFailLoad = (
      _event: Electron.Event,
      errorCode: number,
      errorDescription: string,
      validatedURL: string,
      isMainFrame: boolean
    ) => {
      if (!this.isLive(tab) || !isMainFrame || tab.state.url === HOME_URL) return;
      if (errorCode === -3 || isErrorPageUrl(validatedURL)) return;
      tab.hasLoadError = true;
      tab.state.isLoading = false;
      const targetUrl =
        validatedURL && !isErrorPageUrl(validatedURL) ? validatedURL : tab.state.url;
      tab.state.url = targetUrl;
      if (
        !tab.state.title ||
        tab.state.title === HOME_TITLE ||
        tab.state.title === '无痕新标签页' ||
        tab.state.title === targetUrl
      ) {
        tab.state.title = '无法访问此网站';
      }
      this.syncHistory(tab);
      this.emitTabs();
      if (!wc.isDestroyed()) {
        const errPageUrl = buildLoadErrorPageUrl(
          targetUrl,
          errorCode,
          errorDescription,
          this.backgroundColor !== '#ffffff',
        );
        void wc.loadURL(errPageUrl).catch(() => {});
      }
      this.scheduleCountryAutoRetry(tab, targetUrl);
    };

    const onConsoleMessage = (
      _event: Electron.Event,
      level: number,
      message: string,
      line: number,
      sourceId: string
    ) => {
      if (!this.isLive(tab)) return;
      tab.consoleLogs.push({
        level,
        message: message.slice(0, 1000),
        line,
        sourceId,
        timestamp: Date.now(),
      });
      if (tab.consoleLogs.length > 100) {
        tab.consoleLogs.shift();
      }
    };

    const onEnterHtmlFullscreen = () => {
      if (!this.isLive(tab)) return;
      this.htmlFullscreenTabId = tab.state.id;
      this.activeTabId = tab.state.id;
      this.callbacks.onFullscreenChanged?.(true);
      this.syncViewAttachment();
    };

    const onLeaveHtmlFullscreen = () => {
      if (this.htmlFullscreenTabId === tab.state.id) {
        this.htmlFullscreenTabId = null;
      }
      const stillWinFs = !this.win.isDestroyed() && this.win.isFullScreen();
      this.windowFullscreen = stillWinFs;
      this.callbacks.onFullscreenChanged?.(stillWinFs);
      this.syncViewAttachment();
    };

    const onBeforeInput = (event: Electron.Event, input: Electron.Input) => {
      const action = matchShortcutInput(input, process.platform);
      if (!action) return;
      event.preventDefault();
      this.callbacks.onShortcut?.(action);
    };

    wc.on('enter-html-full-screen', onEnterHtmlFullscreen);
    wc.on('leave-html-full-screen', onLeaveHtmlFullscreen);
    wc.on('before-input-event', onBeforeInput);
    wc.on('context-menu', onContextMenu);
    wc.on('found-in-page', onFindInPage);
    wc.on('page-title-updated', onTitleUpdated);
    wc.on('did-start-loading', onStartLoading);
    wc.on('did-stop-loading', onStopLoading);
    wc.on('did-navigate', onDidNavigate);
    wc.on('did-navigate-in-page', onDidNavigateInPage);
    wc.on('page-favicon-updated', onFaviconUpdated);
    wc.on('did-fail-load', onDidFailLoad);
    wc.on('media-started-playing', onAudioStateChanged);
    wc.on('media-paused', onAudioStateChanged);
    wc.on('console-message', onConsoleMessage);

    return () => {
      if (wc.isDestroyed()) return;
      wc.removeListener('enter-html-full-screen', onEnterHtmlFullscreen);
      wc.removeListener('leave-html-full-screen', onLeaveHtmlFullscreen);
      wc.removeListener('before-input-event', onBeforeInput);
      wc.removeListener('context-menu', onContextMenu);
      wc.removeListener('found-in-page', onFindInPage);
      wc.removeListener('page-title-updated', onTitleUpdated);
      wc.removeListener('did-start-loading', onStartLoading);
      wc.removeListener('did-stop-loading', onStopLoading);
      wc.removeListener('did-navigate', onDidNavigate);
      wc.removeListener('did-navigate-in-page', onDidNavigateInPage);
      wc.removeListener('page-favicon-updated', onFaviconUpdated);
      wc.removeListener('did-fail-load', onDidFailLoad);
      wc.removeListener('media-started-playing', onAudioStateChanged);
      wc.removeListener('media-paused', onAudioStateChanged);
      wc.removeListener('console-message', onConsoleMessage);
    };
  }
}
