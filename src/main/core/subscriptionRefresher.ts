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

export class SubscriptionAutoRefresher {
  private readonly options: SubscriptionAutoRefresherOptions;
  private timer?: ReturnType<typeof setInterval>;
  private started = false;
  private running = false;
  private intervalMinutes = 0;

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
   * Concurrent calls are ignored through the `running` lock.
   */
  async runDueRefreshes(forceAll = false): Promise<void> {
    if (this.running) return;

    const intervalMs = this.intervalMinutes * 60_000;
    if (!forceAll && intervalMs <= 0) return;

    this.running = true;
    try {
      const subscriptions = this.readSubscriptions();
      const now = Date.now();
      for (const subscription of subscriptions) {
        if (!subscription || typeof subscription.id !== 'string' || !subscription.id) continue;
        const lastUpdatedAt =
          typeof subscription.updatedAt === 'number' && Number.isFinite(subscription.updatedAt)
            ? subscription.updatedAt
            : 0;
        if (!forceAll && now - lastUpdatedAt < intervalMs) continue;

        try {
          await this.options.refreshOne(subscription.id, !forceAll);
        } catch (error) {
          this.reportError(error);
        }
      }
    } finally {
      this.running = false;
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
