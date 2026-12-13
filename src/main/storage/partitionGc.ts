import fs from 'node:fs';
import path from 'node:path';

import type { BrowserProfile, HistoryItem } from '../../shared/types';

/**
 * Chromium partition garbage collector.
 *
 * Every tab created by PrismX lives in its own `persist:tab-<id>` partition, which
 * Chromium materializes as `<userData>/Partitions/<name>`. Those directories are
 * never deleted by Chromium itself, so without a sweeper the profile grows without
 * bound (a few hundred tabs is already ~2 GB).
 *
 * The collector is intentionally conservative:
 *  - it only ever touches directories whose name matches `tab-*` / `incognito-*`;
 *  - partitions referenced by a live tab / restored session / explicit
 *    `BrowserProfile` are *pinned* and never evicted -- they hold the user's logins;
 *  - partitions only referenced by history are soft-kept and still participate in
 *    the `maxKeep` / `maxAgeDays` LRU eviction;
 *  - unreferenced partitions get a grace period (default 7 days) for in-flight tabs.
 */

export const PARTITION_NAME_RE = /^(tab|incognito)-[A-Za-z0-9_-]+$/;

/** Strips the `persist:` scheme prefix so partition names match directory names. */
export function partitionDirName(partition: string): string {
  const raw = String(partition || '').trim();
  if (raw.toLowerCase().startsWith('persist:')) return raw.slice('persist:'.length);
  return raw;
}

export interface PartitionGcPlan {
  /** Directory names (not full paths) scheduled for deletion. */
  remove: string[];
  kept: number;
  total: number;
  /** Bytes currently used by the partitions scheduled for deletion. */
  reclaimBytes: number;
}

export interface PartitionGcOptions {
  /** Absolute path to `<userData>/Partitions`. */
  partitionRoot: string;
  /** Partition strings (`persist:tab-...`) or bare directory names to keep. */
  keep: Iterable<string>;
  /**
   * Partitions that are never evicted, even when `maxKeep` / `maxAgeDays` are
   * exceeded (live tabs, restored sessions, explicit `BrowserProfile`s). These
   * are always honored in addition to the `pinned` set exposed by
   * {@link collectKeepPartitions}.
   */
  pinnedKeep?: Iterable<string>;
  /** Reference timestamps per directory name, used for the LRU cap. */
  lastUsed?: Map<string, number>;
  now?: number;
  /** Unreferenced partitions younger than this are kept for in-flight tabs. */
  graceDays?: number;
  /** Soft-kept partitions older than this are removed beyond the keep cap. */
  maxAgeDays?: number;
  /** Hard cap on how many soft-kept partitions stay on disk. */
  maxKeep?: number;
}

export interface CollectKeepPartitionsInput {
  history?: HistoryItem[];
  profiles?: BrowserProfile[];
  sessionPartitions?: Array<string | undefined>;
}

export interface KeepPartitionSets {
  /** References that must never be evicted (live tabs, sessions, profiles). */
  pinned: Set<string>;
  /** References that only protect against the orphan grace sweep (history). */
  softKeep: Set<string>;
  /** Union of `pinned` and `softKeep`. */
  all: Set<string>;
}

/**
 * Backwards-compatible keep set: it iterates every referenced partition (so old
 * call sites keep working) while carrying the pinned / soft split for
 * {@link planPartitionGc}.
 */
export type KeepPartitionSet = Set<string> & {
  readonly pinned: ReadonlySet<string>;
  readonly softKeep: ReadonlySet<string>;
};

/** Files whose mtime is a better "last active" signal than the directory mtime. */
const PARTITION_ACTIVITY_FILES = [path.join('Network', 'Cookies'), 'Preferences'] as const;

function newestActivityMtime(dir: string, fallback: number): number {
  let newest = fallback;
  for (const relative of PARTITION_ACTIVITY_FILES) {
    try {
      const stat = fs.statSync(path.join(dir, relative));
      if (stat.mtimeMs > newest) newest = stat.mtimeMs;
    } catch {
      // File not created yet; the directory mtime is the best signal available.
    }
  }
  return newest;
}

function normalizePartitionNames(source: Iterable<string> | undefined): Set<string> {
  const names = new Set<string>();
  if (!source) return names;
  for (const raw of source) {
    const name = partitionDirName(raw);
    if (PARTITION_NAME_RE.test(name)) names.add(name);
  }
  return names;
}

function directorySize(dir: string): number {
  let total = 0;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    try {
      if (entry.isDirectory()) total += directorySize(full);
      else if (entry.isFile()) total += fs.statSync(full).size;
    } catch {
      // Raced with Chromium writing to a partition; ignore.
    }
  }
  return total;
}

/**
 * Splits the keep references into `pinned` (never evicted) and `softKeep`
 * (history-only; still exposed to the `maxKeep` / `maxAgeDays` cap).
 *
 * A partition referenced by history *and* a profile/live session lands in
 * `pinned`: losing the history entry must never delete the user's login state.
 */
export function collectKeepPartitionSets(
  input: CollectKeepPartitionsInput,
): KeepPartitionSets {
  const pinned = new Set<string>();
  const softKeep = new Set<string>();
  const add = (target: Set<string>, partition: string | undefined): void => {
    if (!partition) return;
    const name = partitionDirName(partition);
    if (PARTITION_NAME_RE.test(name)) target.add(name);
  };
  for (const item of input.history ?? []) add(softKeep, item.partition);
  for (const profile of input.profiles ?? []) add(pinned, profile.partition);
  for (const partition of input.sessionPartitions ?? []) add(pinned, partition);

  // A pinned reference always wins over a history-only reference.
  for (const name of pinned) softKeep.delete(name);

  const all = new Set<string>(pinned);
  for (const name of softKeep) all.add(name);
  return { pinned, softKeep, all };
}

/**
 * Collects every partition name that must survive the orphan sweep.
 *
 * The returned set iterates all references (history + profiles + session) for
 * backwards compatibility, and additionally exposes the `pinned` / `softKeep`
 * split consumed by {@link planPartitionGc}.
 */
export function collectKeepPartitions(
  input: CollectKeepPartitionsInput,
): KeepPartitionSet {
  const { pinned, softKeep, all } = collectKeepPartitionSets(input);
  return Object.assign(all, { pinned, softKeep });
}

/** Builds a deletion plan without touching the filesystem. */
export function planPartitionGc(options: PartitionGcOptions): PartitionGcPlan {
  const root = options.partitionRoot;
  const now = options.now ?? Date.now();
  const graceMs = Math.max(1, options.graceDays ?? 7) * 86_400_000;
  const maxAgeMs = Math.max(1, options.maxAgeDays ?? 120) * 86_400_000;
  const maxKeep = Math.max(10, options.maxKeep ?? 200);

  const keep = normalizePartitionNames(options.keep);
  const pinned = normalizePartitionNames(options.pinnedKeep);
  const embeddedPinned = (options.keep as { pinned?: unknown } | null | undefined)?.pinned;
  if (embeddedPinned instanceof Set) {
    for (const name of normalizePartitionNames(embeddedPinned as Iterable<string>)) {
      pinned.add(name);
    }
  }

  // Everything that is not pinned is soft-kept: it is protected from the orphan
  // sweep but still subject to the LRU cap. A plain `keep` iterable (legacy
  // callers) therefore keeps its historical eviction behaviour.
  const softKeep = new Set<string>();
  for (const name of keep) {
    if (!pinned.has(name)) softKeep.add(name);
  }

  let names: string[] = [];
  try {
    names = fs
      .readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .filter((name) => PARTITION_NAME_RE.test(name));
  } catch {
    return { remove: [], kept: 0, total: 0, reclaimBytes: 0 };
  }

  const referenced: Array<{ name: string; mtime: number }> = [];
  const orphans: Array<{ name: string; mtime: number }> = [];

  for (const name of names) {
    const dir = path.join(root, name);
    let dirMtime: number;
    try {
      dirMtime = fs.statSync(dir).mtimeMs;
    } catch {
      continue;
    }
    // Chromium keeps touching `Network/Cookies` / `Preferences` long after the
    // directory's own mtime was last bumped, so use the newest of those plus the
    // in-memory `lastUsed` bookkeeping to decide how active a partition is.
    const touched = options.lastUsed?.get(name);
    const usedAt = Math.max(
      dirMtime,
      newestActivityMtime(dir, dirMtime),
      typeof touched === 'number' ? touched : 0,
    );
    if (pinned.has(name)) continue;
    if (softKeep.has(name)) referenced.push({ name, mtime: usedAt });
    else orphans.push({ name, mtime: usedAt });
  }

  const remove: string[] = [];
  for (const entry of orphans) {
    if (now - entry.mtime > graceMs) remove.push(entry.name);
  }

  referenced.sort((a, b) => b.mtime - a.mtime);
  for (let index = 0; index < referenced.length; index += 1) {
    const entry = referenced[index];
    const tooMany = index >= maxKeep;
    const tooOld = now - entry.mtime > maxAgeMs;
    if (tooMany || (tooOld && index >= Math.floor(maxKeep / 4))) remove.push(entry.name);
  }

  let reclaimBytes = 0;
  for (const name of remove) {
    reclaimBytes += directorySize(path.join(root, name));
  }

  return {
    remove,
    kept: names.length - remove.length,
    total: names.length,
    reclaimBytes,
  };
}

export interface PartitionGcResult extends PartitionGcPlan {
  removed: number;
  errors: number;
}

/** Deletes the directories from a plan (best effort; never throws). */
export function applyPartitionGc(options: PartitionGcOptions): PartitionGcResult {
  const plan = planPartitionGc(options);
  let removed = 0;
  let errors = 0;
  for (const name of plan.remove) {
    try {
      fs.rmSync(path.join(options.partitionRoot, name), { recursive: true, force: true });
      removed += 1;
    } catch {
      errors += 1;
    }
  }
  return { ...plan, removed, errors };
}

/** A pre-built plan may carry its root so {@link applyPartitionGcAsync} can run standalone. */
export interface PartitionGcPlanWithRoot extends PartitionGcPlan {
  partitionRoot?: string;
}

/**
 * Async twin of {@link applyPartitionGc}.
 *
 * Chromium partitions contain thousands of cache files, so deleting them
 * synchronously blocks the Electron main process. This version uses
 * `fs.promises.rm` and yields between removals, keeping the UI responsive.
 *
 * Accepts either GC options (the plan is built internally) or a pre-built plan
 * plus the partition root as the second argument.
 */
export async function applyPartitionGcAsync(
  input: PartitionGcOptions | PartitionGcPlanWithRoot,
  partitionRoot?: string,
): Promise<PartitionGcResult> {
  const isPlan =
    Array.isArray((input as PartitionGcPlan).remove) &&
    typeof (input as PartitionGcPlan).total === 'number';
  const plan = isPlan ? (input as PartitionGcPlan) : planPartitionGc(input as PartitionGcOptions);
  const root = isPlan
    ? ((input as PartitionGcPlanWithRoot).partitionRoot ?? partitionRoot)
    : (input as PartitionGcOptions).partitionRoot;
  if (!root) {
    throw new Error(
      'applyPartitionGcAsync requires a partitionRoot (pass GC options or the root as the second argument).',
    );
  }

  let removed = 0;
  let errors = 0;
  for (const raw of plan.remove) {
    const name = partitionDirName(raw);
    if (!PARTITION_NAME_RE.test(name)) {
      errors += 1;
      continue;
    }
    try {
      await fs.promises.rm(path.join(root, name), { recursive: true, force: true });
      removed += 1;
    } catch {
      errors += 1;
    }
  }
  return { ...plan, removed, errors };
}
