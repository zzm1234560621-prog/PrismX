import { useCallback, useSyncExternalStore } from 'react';

import type { AgentActionLogEntry, LogEntry } from '../../shared/types';

/**
 * External, component-independent log stores.
 *
 * The sing-box core can emit log lines many times per second. Keeping those
 * lines in `App` state (and therefore re-rendering the whole shell on every
 * line) made browsing stutter badly. Instead the IPC listeners push into these
 * module-level ring buffers and interested views subscribe through
 * `useSyncExternalStore`. Notifications are coalesced into a 200 ms batch so a
 * burst of core output costs at most five React renders per second, and views
 * that do not display logs never subscribe at all.
 */

/** Same caps the previous in-component state used. */
export const MAX_LOG_ENTRIES = 2000;
export const MAX_AGENT_LOG_ENTRIES = 200;

/** Batch window for store listeners (ms). */
const NOTIFY_INTERVAL_MS = 200;

type Listener = () => void;

export interface RingLogStore<T> {
  /** Append a newer entry, evicting the oldest once the ring is full. */
  append(entry: T): void;
  /**
   * Replace the buffer. Entries are supplied in *display* order: newest-first
   * for the agent log store, oldest-first for the sing-box log store.
   */
  replaceAll(entries: readonly T[]): void;
  clear(): void;
  subscribe(listener: Listener): () => void;
  getSnapshot(): T[];
}

function createRingLogStore<T>(capacity: number, newestFirst: boolean): RingLogStore<T> {
  let ring: Array<T | undefined> = new Array(capacity);
  // Index of the oldest live entry; `(head + i) % capacity` walks oldest→newest.
  let head = 0;
  let size = 0;
  let snapshot: T[] = [];
  let dirty = false;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  const listeners = new Set<Listener>();

  const rebuild = () => {
    const ordered = new Array<T>(size);
    for (let i = 0; i < size; i += 1) {
      ordered[i] = ring[(head + i) % capacity] as T;
    }
    snapshot = newestFirst ? ordered.reverse() : ordered;
    dirty = false;
  };

  const flush = () => {
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (listeners.size === 0) return;
    if (dirty) rebuild();
    for (const listener of listeners) listener();
  };

  const scheduleFlush = () => {
    if (listeners.size === 0) return;
    if (flushTimer !== null) return;
    flushTimer = setTimeout(flush, NOTIFY_INTERVAL_MS);
  };

  const append = (entry: T) => {
    if (size < capacity) {
      ring[(head + size) % capacity] = entry;
      size += 1;
    } else {
      ring[head] = entry;
      head = (head + 1) % capacity;
    }
    dirty = true;
    scheduleFlush();
  };

  const replaceAll = (entries: readonly T[]) => {
    const chronological = newestFirst ? [...entries].reverse() : entries;
    const kept = chronological.slice(-capacity);
    ring = new Array(capacity);
    head = 0;
    size = kept.length;
    for (let i = 0; i < kept.length; i += 1) {
      ring[i] = kept[i];
    }
    dirty = true;
    scheduleFlush();
  };

  const clear = () => {
    ring = new Array(capacity);
    head = 0;
    size = 0;
    snapshot = [];
    dirty = false;
    // Clearing is a deliberate user action: refresh instantly instead of
    // leaving stale rows on screen for another batch window.
    flush();
  };

  const subscribe = (listener: Listener): (() => void) => {
    if (dirty) rebuild();
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0 && flushTimer !== null) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
    };
  };

  return {
    append,
    replaceAll,
    clear,
    subscribe,
    getSnapshot: () => {
      if (dirty) rebuild();
      return snapshot;
    },
  };
}

/** sing-box / runtime logs, oldest first. */
export const logStore = createRingLogStore<LogEntry>(MAX_LOG_ENTRIES, false);

/** AI agent action logs, newest first. */
export const agentLogStore = createRingLogStore<AgentActionLogEntry>(
  MAX_AGENT_LOG_ENTRIES,
  true,
);

const EMPTY_LOGS: LogEntry[] = [];
const EMPTY_AGENT_LOGS: AgentActionLogEntry[] = [];

function noopSubscribe(): () => void {
  return () => {};
}

/**
 * Subscribe only while the active view actually renders logs. When `enabled`
 * flips to false React drops the store subscription, so background sing-box
 * output no longer re-renders the shell.
 */
export function useLogEntries(enabled = true): LogEntry[] {
  const subscribe = useCallback(
    (onStoreChange: () => void) =>
      enabled ? logStore.subscribe(onStoreChange) : noopSubscribe(),
    [enabled],
  );
  const getSnapshot = useCallback(
    () => (enabled ? logStore.getSnapshot() : EMPTY_LOGS),
    [enabled],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** Newest-first variant of {@link useLogEntries} for the AI agent log panel. */
export function useAgentLogEntries(enabled = true): AgentActionLogEntry[] {
  const subscribe = useCallback(
    (onStoreChange: () => void) =>
      enabled ? agentLogStore.subscribe(onStoreChange) : noopSubscribe(),
    [enabled],
  );
  const getSnapshot = useCallback(
    () => (enabled ? agentLogStore.getSnapshot() : EMPTY_AGENT_LOGS),
    [enabled],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
