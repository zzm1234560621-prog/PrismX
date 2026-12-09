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
 *  - partitions that are still referenced by the persisted session, history, or an
 *    environment (profile) are kept;
 *  - unreferenced partitions get a grace period (default 7 days) for in-flight tabs;
 *  - referenced partitions older than the age limit are dropped beyond the keep cap.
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
  /** Reference timestamps per directory name, used for the LRU cap. */
  lastUsed?: Map<string, number>;
  now?: number;
  /** Unreferenced partitions younger than this are kept for in-flight tabs. */
  graceDays?: number;
  /** Referenced partitions older than this are removed beyond the keep cap. */
  maxAgeDays?: number;
  /** Hard cap on how many referenced partitions stay on disk. */
  maxKeep?: number;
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

/** Collects every partition name that must survive the sweep. */
export function collectKeepPartitions(input: {
  history?: HistoryItem[];
  profiles?: BrowserProfile[];
  sessionPartitions?: Array<string | undefined>;
}): Set<string> {
  const keep = new Set<string>();
  const add = (partition: string | undefined): void => {
    if (!partition) return;
    const name = partitionDirName(partition);
    if (PARTITION_NAME_RE.test(name)) keep.add(name);
  };
  for (const item of input.history ?? []) add(item.partition);
  for (const profile of input.profiles ?? []) add(profile.partition);
  for (const partition of input.sessionPartitions ?? []) add(partition);
  return keep;
}

/** Builds a deletion plan without touching the filesystem. */
export function planPartitionGc(options: PartitionGcOptions): PartitionGcPlan {
  const root = options.partitionRoot;
  const now = options.now ?? Date.now();
  const graceMs = Math.max(1, options.graceDays ?? 7) * 86_400_000;
  const maxAgeMs = Math.max(1, options.maxAgeDays ?? 120) * 86_400_000;
  const maxKeep = Math.max(10, options.maxKeep ?? 200);
  const keep = new Set<string>();
  for (const raw of options.keep) {
    const name = partitionDirName(raw);
    if (PARTITION_NAME_RE.test(name)) keep.add(name);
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
    let mtime = now;
    try {
      mtime = fs.statSync(path.join(root, name)).mtimeMs;
    } catch {
      continue;
    }
    const touched = options.lastUsed?.get(name);
    const usedAt = Math.max(mtime, typeof touched === 'number' ? touched : 0);
    if (keep.has(name)) referenced.push({ name, mtime: usedAt });
    else orphans.push({ name, mtime });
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
