import type { ProxyNode, Subscription } from '../../shared/types';

/**
 * Subscription auto-refresh scheduler and node-diff helper.
 *
 * The scheduler polls once per minute (unref'd, so it never keeps the process
 * alive) and refreshes every subscription whose `updatedAt` is older than the
 * configured interval. The interval is intentionally floored at 15 minutes.
 */

const MIN_INTERVAL_MINUTES = 15;
const MAX_INTERVAL_MINUTES = 7 * 24 * 60;
const POLL_INTERVAL_MS = 60_000;

export interface SubscriptionNodeDiff {
  added: number;
  removed: number;
  unchanged: number;
}

function nodeSignature(node: ProxyNode): string {
  return `${node.protocol}|${String(node.server ?? '').toLowerCase()}|${node.port}|${node.name}`;
}

function countSignatures(nodes: ProxyNode[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const node of Array.isArray(nodes) ? nodes : []) {
    if (!node || typeof node !== 'object') continue;
    const signature = nodeSignature(node);
    counts.set(signature, (counts.get(signature) ?? 0) + 1);
  }
  return counts;
}

/**
 * Multiset diff by node signature. Duplicate signatures are counted instead of
 * collapsed, so a subscription that shrinks from two identical names to one
 * correctly reports one removal.
 */
export function computeSubscriptionNodeDiff(
  prevNodes: ProxyNode[],
  nextNodes: ProxyNode[]
): SubscriptionNodeDiff {
  const prevCounts = countSignatures(prevNodes);
  const nextCounts = countSignatures(nextNodes);

  let added = 0;
  let removed = 0;
  let unchanged = 0;

  for (const [signature, nextCount] of nextCounts) {
    const prevCount = prevCounts.get(signature) ?? 0;
    if (nextCount > prevCount) added += nextCount - prevCount;
    unchanged += Math.min(nextCount, prevCount);
  }

  for (const [signature, prevCount] of prevCounts) {
    const nextCount = nextCounts.get(signature) ?? 0;
    if (prevCount > nextCount) removed += prevCount - nextCount;
  }

  return { added, removed, unchanged };
}

export interface SubscriptionAutoRefresherOptions {
  getIntervalMinutes: () => number;
  getSubscriptions: () => Subscription[];
  refreshOne: (subId: string, auto: boolean) => Promise<void>;
  onError?: (err: unknown) => void;
}

function normalizeIntervalMinutes(minutes: number): number {
  if (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes <= 0) return 0;
  return Math.min(Math.max(minutes, MIN_INTERVAL_MINUTES), MAX_INTERVAL_MINUTES);
}

const REFRESH_CONCURRENCY = 3;
const BACKOFF_BASE_MS = 2 * 60_000;

/** Run async workers with a bounded pool, preserving input order for side effects. */
async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let nextIndex = 0;
  const runners = Array.from(
    { length: Math.min(Math.max(1, Math.floor(concurrency)), items.length) },
    async () => {
      while (nextIndex < items.length) {
        const index = nextIndex;
        nextIndex += 1;
        await worker(items[index]);
      }
    },
  );
  await Promise.all(runners);
}

export class SubscriptionAutoRefresher {
  private readonly options: SubscriptionAutoRefresherOptions;
  private timer?: ReturnType<typeof setInterval>;
  private started = false;
  private running = false;
  private pendingForceAll = false;
  private intervalMinutes = 0;
  /** Per-subscription exponential backoff after a failed refresh. */
  private readonly failureState = new Map<string, { failures: number; nextRetryAt: number }>();

  constructor(options: SubscriptionAutoRefresherOptions) {
    this.options = options;
  }

  /** Start or restart the scheduler from the current setting. */
  start(): void {
    this.started = true;
    this.updateInterval(this.readInterval());
  }

  /** Apply a new interval immediately; `0` (or an invalid value) stops polling. */
  updateInterval(minutes: number): void {
    this.intervalMinutes = normalizeIntervalMinutes(minutes);
    this.reschedule();
  }

  /** Stop polling. A refresh that is already in flight is allowed to finish. */
  stop(): void {
    this.started = false;
    this.clearTimer();
  }

  /**
   * Refresh due subscriptions. `forceAll` ignores both the interval and each
   * subscription's `updatedAt`, which is used for manual "refresh all" actions.
   * Concurrent calls are coalesced: a manual force that arrives while a
   * scheduled pass is running is remembered and replayed afterwards instead of
   * being dropped.
   */
  async runDueRefreshes(forceAll = false): Promise<void> {
    if (this.running) {
      if (forceAll) this.pendingForceAll = true;
      return;
    }

    const intervalMs = this.intervalMinutes * 60_000;
    if (!forceAll && intervalMs <= 0) return;

    this.running = true;
    if (forceAll) this.failureState.clear();
    try {
      const subscriptions = this.readSubscriptions();
      const now = Date.now();
      const due = subscriptions.filter((subscription) => {
        if (!subscription || typeof subscription.id !== 'string' || !subscription.id) {
          return false;
        }
        if (forceAll) return true;
        const lastUpdatedAt =
          typeof subscription.updatedAt === 'number' && Number.isFinite(subscription.updatedAt)
            ? subscription.updatedAt
            : 0;
        if (now - lastUpdatedAt < intervalMs) return false;
        const failure = this.failureState.get(subscription.id);
        // Exponential backoff: retry at 2m, 4m, 8m ... capped at the configured
        // interval so a dead subscription cannot hammer its provider every tick.
        return !failure || now >= failure.nextRetryAt;
      });

      await runWithConcurrency(due, REFRESH_CONCURRENCY, async (subscription) => {
        const id = subscription.id;
        try {
          await this.options.refreshOne(id, !forceAll);
          this.failureState.delete(id);
        } catch (error) {
          const failures = (this.failureState.get(id)?.failures ?? 0) + 1;
          const backoffMs = Math.min(
            intervalMs > 0 ? intervalMs : BACKOFF_BASE_MS,
            BACKOFF_BASE_MS * 2 ** (failures - 1),
          );
          this.failureState.set(id, { failures, nextRetryAt: Date.now() + backoffMs });
          this.reportError(error);
        }
      });
    } finally {
      this.running = false;
      if (this.pendingForceAll) {
        this.pendingForceAll = false;
        void this.runDueRefreshes(true).catch((error) => this.reportError(error));
      }
    }
  }

  private reschedule(): void {
    this.clearTimer();
    if (!this.started || this.intervalMinutes <= 0) return;

    const timer = setInterval(() => {
      void this.runDueRefreshes(false);
    }, POLL_INTERVAL_MS);
    timer.unref?.();
    this.timer = timer;
  }

  private clearTimer(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  private readInterval(): number {
    try {
      return this.options.getIntervalMinutes();
    } catch (error) {
      this.reportError(error);
      return 0;
    }
  }

  private readSubscriptions(): Subscription[] {
    try {
      const subscriptions = this.options.getSubscriptions();
      return Array.isArray(subscriptions) ? subscriptions : [];
    } catch (error) {
      this.reportError(error);
      return [];
    }
  }

  private reportError(error: unknown): void {
    try {
      this.options.onError?.(error);
    } catch {
      // a broken error listener must never break the scheduler
    }
  }
}

export default SubscriptionAutoRefresher;
