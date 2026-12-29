import {
  DEGRADED_COUNTRY_LATENCY_MS,
  detectNodeCountry,
} from '../../shared/countryGroups';
import type {
  ClashApiEndpoint,
  ProxyNode,
  TunCountryGroupStatus,
} from '../../shared/types';
import {
  buildCountryGroupStatuses,
  type RawClashProxy,
} from './clashApiClient';
import { AUTO_GROUP_PREFIX } from './configBuilder';

/**
 * Real-time failover & latency guard for `auto-<COUNTRY>` groups across both
 * `tun-core` and `browser-core`.
 *
 * Solves two chronic blind spots of passive 1-minute `sing-box` `urltest`:
 * 1. **Timeouts / dead outbounds**: Watches live `sing-box` error logs (and
 *    browser tab load failures) so an active node that hits `i/o timeout` /
 *    `context deadline exceeded` / repeated `EOF` triggers an immediate Clash
 *    API group retest (`GET /group/:tag/delay`) and surgical stale-connection
 *    reset in seconds instead of waiting up to 60s.
 * 2. **Degraded high latency (>= 350ms, e.g. 400ms)**: Audits active `auto-XX`
 *    groups via a cheap local `GET /proxies` read (0 internet packets when
 *    healthy). When the active node degrades to >= 350ms, it retests the pool,
 *    closes stale connections still pinned to evicted slow nodes, syncs live
 *    delays back to `store.nodes`, and wakes out-of-pool discovery when the
 *    entire 10-node pool is slow or dead.
 */

export const GUARD_DEGRADED_LATENCY_MS = DEGRADED_COUNTRY_LATENCY_MS; // 350ms
export const GUARD_SWITCH_MIN_GAIN_MS = 50;
export const GUARD_SWITCH_MIN_GAIN_RATIO = 0.15;
export const GUARD_POLL_INTERVAL_MS = 30_000;
export const GUARD_FAILURE_WINDOW_MS = 15_000;
export const GUARD_TIMEOUT_COOLDOWN_MS = 15_000;
export const GUARD_DEGRADED_COOLDOWN_MS = 45_000;
export const GUARD_DEGRADED_BACKOFF_COOLDOWN_MS = 180_000;
export const GUARD_OUT_OF_POOL_COOLDOWN_MS = 180_000;
export const GUARD_RETEST_TIMEOUT_MS = 3500;

export type CoreKind = 'tun' | 'browser';
export type OutboundFailureSeverity = 'timeout' | 'transport';
export type GuardRetestTrigger = 'timeout-log' | 'tab-failure' | 'live-timeout' | 'live-degraded';

export interface ParsedProxyOutboundFailure {
  protocol: string;
  tag: string;
  nodeId: string;
  reason: string;
  severity: OutboundFailureSeverity;
}

const IGNORED_OUTBOUND_PROTOCOLS = new Set(['direct', 'block', 'reject', 'dns', 'dns-out']);
const TIMEOUT_REASON_RE = /\b(?:i\/o timeout|context deadline exceeded|timed out|deadline exceeded)\b/i;
const TRANSPORT_REASON_RE =
  /\b(?:EOF|connection reset|broken pipe|connection refused|network is unreachable|host is unreachable|no route to host|use of closed network connection|handshake|tls:|remote error)\b/i;

/**
 * Extracts a failing proxy outbound (`out-<nodeId>`) from a `sing-box` log line.
 * Explicitly ignores `direct` / `block` / `dns` outbounds so normal direct
 * traffic errors never trigger proxy failover.
 */
export function extractFailingProxyOutboundFromLogLine(
  line: string,
): ParsedProxyOutboundFailure | null {
  if (typeof line !== 'string' || !line) return null;
  // Require ERROR or WARN context (or explicit dial/connection failure text)
  if (!/\b(?:ERROR|WARN)\b/i.test(line)) return null;

  const match = line.match(
    /outbound\/([a-z0-9_-]+)\[(out-([a-zA-Z0-9_-]+))\]:\s*(.+)$/i,
  );
  if (!match) return null;

  const protocol = match[1].toLowerCase();
  if (IGNORED_OUTBOUND_PROTOCOLS.has(protocol)) return null;

  const tag = match[2];
  const nodeId = match[3];
  const reason = match[4].trim();
  if (!nodeId || !reason) return null;

  if (TIMEOUT_REASON_RE.test(reason)) {
    return { protocol, tag, nodeId, reason, severity: 'timeout' };
  }
  if (TRANSPORT_REASON_RE.test(reason)) {
    return { protocol, tag, nodeId, reason, severity: 'transport' };
  }
  return null;
}

/**
 * Sliding-window failure counter per outbound tag:
 * - An explicit proxy timeout (`i/o timeout` / `context deadline exceeded`)
 *   triggers immediately on hit 1.
 * - Generic transport errors (`EOF` / `connection reset` / TLS errors) require
 *   2 hits within `windowMs` so a single website reset does not cause churn.
 */
export class OutboundFailureTracker {
  private readonly windowMs: number;
  private readonly transportThreshold: number;
  private readonly hitsByTag = new Map<string, number[]>();

  constructor(windowMs = GUARD_FAILURE_WINDOW_MS, transportThreshold = 2) {
    this.windowMs = windowMs;
    this.transportThreshold = Math.max(1, transportThreshold);
  }

  recordFailure(tag: string, severity: OutboundFailureSeverity, nowMs = Date.now()): boolean {
    if (!tag) return false;
    if (severity === 'timeout') {
      this.hitsByTag.delete(tag);
      return true;
    }
    const cutoff = nowMs - this.windowMs;
    const prev = (this.hitsByTag.get(tag) ?? []).filter((ts) => ts >= cutoff);
    prev.push(nowMs);
    if (prev.length >= this.transportThreshold) {
      this.hitsByTag.delete(tag);
      return true;
    }
    this.hitsByTag.set(tag, prev);
    return false;
  }

  clear(): void {
    this.hitsByTag.clear();
  }
}

export interface GroupHealthEvaluation {
  /** True when the group switched active node since last observation and stale sockets should be cleared. */
  shouldDropStaleAfterNaturalSwitch: boolean;
  /** Non-null when the group needs an immediate Clash API delay retest. */
  retestTrigger: 'live-timeout' | 'live-degraded' | null;
  /** Fastest healthy non-active member inside the group (if any). */
  bestHealthyDelayMs: number | null;
}

/**
 * Pure health evaluator for one `auto-XX` country group snapshot.
 * Manual-pinned groups (`mode === 'manual'`) are always left untouched.
 */
export function evaluateCountryGroupHealth(
  group: TunCountryGroupStatus,
  prevObserved: { activeNodeTag: string | null; activeDelayMs: number | null } | undefined,
  degradedLatencyMs = GUARD_DEGRADED_LATENCY_MS,
): GroupHealthEvaluation {
  const bestHealthyDelayMs = group.members.reduce<number | null>((best, member) => {
    if (member.probeFailed || typeof member.delayMs !== 'number' || member.delayMs <= 0) {
      return best;
    }
    return best === null || member.delayMs < best ? member.delayMs : best;
  }, null);

  if (group.mode === 'manual') {
    return {
      shouldDropStaleAfterNaturalSwitch: false,
      retestTrigger: null,
      bestHealthyDelayMs,
    };
  }

  let shouldDropStaleAfterNaturalSwitch = false;
  if (
    prevObserved?.activeNodeTag &&
    group.activeNodeTag &&
    prevObserved.activeNodeTag !== group.activeNodeTag
  ) {
    const prevMember = group.members.find((m) => m.tag === prevObserved.activeNodeTag);
    const prevFailed = Boolean(prevMember?.probeFailed);
    const prevDelay = prevMember?.delayMs ?? prevObserved.activeDelayMs;
    const nextDelay = group.activeDelayMs;
    const meaningfulGain =
      typeof prevDelay === 'number' &&
      typeof nextDelay === 'number' &&
      prevDelay >= 300 &&
      prevDelay - nextDelay >= 80;
    if (
      prevFailed ||
      prevDelay === null ||
      (typeof prevDelay === 'number' && prevDelay >= degradedLatencyMs) ||
      meaningfulGain
    ) {
      shouldDropStaleAfterNaturalSwitch = true;
    }
  }

  let retestTrigger: 'live-timeout' | 'live-degraded' | null = null;
  if (group.activeProbeFailed) {
    retestTrigger = 'live-timeout';
  } else if (
    typeof group.activeDelayMs === 'number' &&
    group.activeDelayMs >= degradedLatencyMs
  ) {
    retestTrigger = 'live-degraded';
  }

  return {
    shouldDropStaleAfterNaturalSwitch,
    retestTrigger,
    bestHealthyDelayMs,
  };
}

/**
 * Converts fresh Clash API member probe results into a partial node update map
 * so `store.nodes` (UI, ranking, and future pool selection) stays synchronized
 * with what `sing-box` actually measured live.
 */
export function buildLiveDelayNodeUpdates(
  group: TunCountryGroupStatus,
  nodes: ProxyNode[],
  delayMap: Record<string, number> | null,
  nowMs = Date.now(),
): Map<string, ProxyNode> {
  const updates = new Map<string, ProxyNode>();
  const nodeById = new Map<string, ProxyNode>();
  for (const node of nodes) {
    nodeById.set(node.id, node);
  }

  for (const member of group.members) {
    const orig = nodeById.get(member.nodeId);
    if (!orig) continue;

    const rawMapDelay = delayMap ? delayMap[member.tag] : undefined;
    const measuredDelay =
      typeof rawMapDelay === 'number' && Number.isFinite(rawMapDelay) && rawMapDelay > 0
        ? Math.round(rawMapDelay)
        : typeof member.delayMs === 'number' && member.delayMs > 0
          ? member.delayMs
          : null;
    const failed =
      measuredDelay === null &&
      (member.probeFailed === true || (delayMap !== null && !(member.tag in delayMap)));

    if (measuredDelay !== null) {
      const prevEwma =
        typeof orig.ewmaLatencyMs === 'number' && orig.ewmaLatencyMs > 0
          ? orig.ewmaLatencyMs
          : measuredDelay;
      // Fast-reacting EWMA (alpha = 0.5) so real-time latency spikes & recoveries
      // show up quickly without getting anchored to hours-old measurements.
      const ewmaLatencyMs = Math.round(prevEwma * 0.5 + measuredDelay * 0.5);
      updates.set(orig.id, {
        ...orig,
        latencyMs: measuredDelay,
        ewmaLatencyMs,
        lastTestedAt: nowMs,
        testError: undefined,
        probeTotalCount: (orig.probeTotalCount ?? 0) + 1,
        probeSuccessCount: (orig.probeSuccessCount ?? 0) + 1,
        consecutiveFailures: 0,
      });
    } else if (failed) {
      updates.set(orig.id, {
        ...orig,
        latencyMs: null,
        lastTestedAt: nowMs,
        testError: '实时测速超时',
        probeTotalCount: (orig.probeTotalCount ?? 0) + 1,
        probeSuccessCount: orig.probeSuccessCount ?? 0,
        consecutiveFailures: (orig.consecutiveFailures ?? 0) + 1,
      });
    }
  }

  return updates;
}

export interface CountryAutoGuardApi {
  fetchProxies: (endpoint: ClashApiEndpoint | null) => Promise<Record<string, RawClashProxy> | null>;
  testGroupDelay: (
    endpoint: ClashApiEndpoint | null,
    groupTag: string,
    url?: string,
    timeoutMs?: number,
  ) => Promise<Record<string, number> | null>;
  selectProxy: (
    endpoint: ClashApiEndpoint | null,
    groupTag: string,
    targetTag: string,
  ) => Promise<boolean>;
  closeStaleGroupConnections: (
    endpoint: ClashApiEndpoint | null,
    groupTag: string,
    activeNodeTag: string | null,
  ) => Promise<number>;
}

export interface CountryAutoGuardOptions {
  api: CountryAutoGuardApi;
  getEndpoints: () => { browser: ClashApiEndpoint | null; tun: ClashApiEndpoint | null };
  getNodes: () => ProxyNode[];
  isManualTestRunning?: () => boolean;
  onLiveDelaysSynced?: (updates: Map<string, ProxyNode>) => void;
  onPoolDegraded?: (countryCode: string, bestPoolDelayMs: number | null) => Promise<void> | void;
  onLog?: (message: string) => void;
  degradedLatencyMs?: number;
  pollIntervalMs?: number;
  timeoutCooldownMs?: number;
  degradedCooldownMs?: number;
  degradedBackoffCooldownMs?: number;
  outOfPoolCooldownMs?: number;
  retestTimeoutMs?: number;
  now?: () => number;
}

export interface GroupRetestOutcome {
  groupTag: string;
  core: CoreKind;
  tested: boolean;
  switched: boolean;
  beforeNodeTag: string | null;
  afterNodeTag: string | null;
  afterDelayMs: number | null;
  closedConnections: number;
  triggeredOutOfPool: boolean;
}

export class CountryAutoGuard {
  private readonly options: CountryAutoGuardOptions;
  private readonly failureTracker = new OutboundFailureTracker();
  private timer?: NodeJS.Timeout;
  private polling = false;
  private readonly inFlightByKey = new Map<string, Promise<GroupRetestOutcome>>();
  private readonly lastRetestAtByKey = new Map<string, number>();
  private readonly degradedCooldownByKey = new Map<string, number>();
  private readonly lastOutOfPoolAtByCountry = new Map<string, number>();
  private readonly observedByKey = new Map<
    string,
    { activeNodeTag: string | null; activeDelayMs: number | null }
  >();
  /** Fast lookup from `core:out-<nodeId>` -> `auto-<COUNTRY>` built from latest `/proxies`. */
  private readonly groupByMemberKey = new Map<string, string>();

  constructor(options: CountryAutoGuardOptions) {
    this.options = options;
  }

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  private get degradedLatencyMs(): number {
    return this.options.degradedLatencyMs ?? GUARD_DEGRADED_LATENCY_MS;
  }

  start(): void {
    this.stop();
    const intervalMs = this.options.pollIntervalMs ?? GUARD_POLL_INTERVAL_MS;
    if (intervalMs <= 0) return;
    this.timer = setInterval(() => {
      void this.pollNow().catch(() => {});
    }, intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    this.failureTracker.clear();
    this.inFlightByKey.clear();
    this.observedByKey.clear();
    this.groupByMemberKey.clear();
  }

  /**
   * Feed a raw `sing-box` log line (`tun-core` or `browser-core`).
   * Triggers immediate failover retest when an active `auto-XX` proxy outbound
   * times out or hits repeated transport errors.
   */
  handleCoreLog(source: string, message: string): void {
    if (source !== 'tun-core' && source !== 'browser-core') return;
    const core: CoreKind = source === 'tun-core' ? 'tun' : 'browser';
    const parsed = extractFailingProxyOutboundFromLogLine(message);
    if (!parsed) return;

    const triggered = this.failureTracker.recordFailure(parsed.tag, parsed.severity, this.now());
    if (!triggered) return;

    // Resolve owning `auto-XX` group from cached Clash API topology or node country.
    const cachedGroup = this.groupByMemberKey.get(`${core}:${parsed.tag}`);
    let groupTag = cachedGroup;
    if (!groupTag) {
      const node = this.options.getNodes().find((n) => n.id === parsed.nodeId);
      if (node) {
        const code = detectNodeCountry(node).code;
        if (code) groupTag = `${AUTO_GROUP_PREFIX}${code}`;
      }
    }
    if (!groupTag) return;

    void this.retestAndFailoverGroup(core, groupTag, 'timeout-log', parsed.tag).catch(() => {});
  }

  /**
   * Called by `TabManager` when a built-in browser tab riding `country:<CODE>`
   * fails to load. Immediately retests `auto-<CODE>` on `browser-core` and
   * resets stale connections so the retry lands on a healthy node.
   */
  async handleCountryTabFailure(countryCode: string): Promise<GroupRetestOutcome> {
    const clean = (countryCode ?? '').trim().toUpperCase();
    const groupTag = `${AUTO_GROUP_PREFIX}${clean}`;
    return this.retestAndFailoverGroup('browser', groupTag, 'tab-failure');
  }

  /** Periodic lightweight audit of live `auto-XX` groups via local Clash API `/proxies`. */
  async pollNow(): Promise<void> {
    if (this.polling || this.options.isManualTestRunning?.()) return;
    const endpoints = this.options.getEndpoints();
    if (!endpoints.tun && !endpoints.browser) return;

    this.polling = true;
    try {
      const checks: Promise<void>[] = [];
      if (endpoints.tun) {
        checks.push(this.auditCore('tun', endpoints.tun));
      }
      if (endpoints.browser) {
        checks.push(this.auditCore('browser', endpoints.browser));
      }
      await Promise.all(checks);
    } finally {
      this.polling = false;
    }
  }

  private indexGroupMembers(core: CoreKind, groups: TunCountryGroupStatus[]): void {
    const prefix = `${core}:`;
    for (const key of [...this.groupByMemberKey.keys()]) {
      if (key.startsWith(prefix)) this.groupByMemberKey.delete(key);
    }
    for (const group of groups) {
      for (const member of group.members) {
        this.groupByMemberKey.set(`${core}:${member.tag}`, group.groupTag);
      }
    }
  }

  private async auditCore(core: CoreKind, endpoint: ClashApiEndpoint): Promise<void> {
    const proxies = await this.options.api.fetchProxies(endpoint);
    if (!proxies) return;

    const nodes = this.options.getNodes();
    const groups = buildCountryGroupStatuses(proxies, nodes);
    this.indexGroupMembers(core, groups);

    for (const group of groups) {
      const key = `${core}:${group.groupTag}`;
      const prev = this.observedByKey.get(key);
      const evalResult = evaluateCountryGroupHealth(group, prev, this.degradedLatencyMs);

      this.observedByKey.set(key, {
        activeNodeTag: group.activeNodeTag,
        activeDelayMs: group.activeDelayMs,
      });

      if (evalResult.shouldDropStaleAfterNaturalSwitch && group.activeNodeTag) {
        const closed = await this.options.api.closeStaleGroupConnections(
          endpoint,
          group.groupTag,
          group.activeNodeTag,
        );
        if (closed > 0) {
          this.options.onLog?.(
            `[${core === 'tun' ? 'TUN' : '浏览器'}] 国家组 ${group.groupTag} 已切换至 ${group.activeNodeName ?? group.activeNodeTag}` +
              (group.activeDelayMs ? ` (${group.activeDelayMs} ms)` : '') +
              `，自动清理 ${closed} 条旧慢/超时连接`,
          );
        }
      }

      if (evalResult.retestTrigger) {
        await this.retestAndFailoverGroup(core, group.groupTag, evalResult.retestTrigger);
      }
    }
  }

  /**
   * Immediately retests `groupTag`'s `urltest` group via Clash API, updates
   * node latency state, switches & cleans up stale slow/dead connections, and
   * triggers out-of-pool exploration if every member in the group is dead/slow.
   */
  async retestAndFailoverGroup(
    core: CoreKind,
    groupTag: string,
    trigger: GuardRetestTrigger,
    failingOutboundTag?: string,
  ): Promise<GroupRetestOutcome> {
    const empty: GroupRetestOutcome = {
      groupTag,
      core,
      tested: false,
      switched: false,
      beforeNodeTag: null,
      afterNodeTag: null,
      afterDelayMs: null,
      closedConnections: 0,
      triggeredOutOfPool: false,
    };

    if (this.options.isManualTestRunning?.()) return empty;
    const key = `${core}:${groupTag}`;
    const existing = this.inFlightByKey.get(key);
    if (existing) return existing;

    const nowMs = this.now();
    const lastRetest = this.lastRetestAtByKey.get(key) ?? 0;
    const isUrgent =
      trigger === 'timeout-log' || trigger === 'tab-failure' || trigger === 'live-timeout';
    const cooldownMs = isUrgent
      ? (this.options.timeoutCooldownMs ?? GUARD_TIMEOUT_COOLDOWN_MS)
      : (this.degradedCooldownByKey.get(key) ??
          this.options.degradedCooldownMs ??
          GUARD_DEGRADED_COOLDOWN_MS);
    if (nowMs - lastRetest < cooldownMs) {
      return empty;
    }

    const run = this.executeRetest(core, groupTag, trigger, failingOutboundTag).finally(() => {
      if (this.inFlightByKey.get(key) === run) {
        this.inFlightByKey.delete(key);
      }
    });
    this.inFlightByKey.set(key, run);
    return run;
  }

  private async executeRetest(
    core: CoreKind,
    groupTag: string,
    trigger: GuardRetestTrigger,
    failingOutboundTag?: string,
  ): Promise<GroupRetestOutcome> {
    const empty: GroupRetestOutcome = {
      groupTag,
      core,
      tested: false,
      switched: false,
      beforeNodeTag: null,
      afterNodeTag: null,
      afterDelayMs: null,
      closedConnections: 0,
      triggeredOutOfPool: false,
    };

    const endpoints = this.options.getEndpoints();
    const endpoint = core === 'tun' ? endpoints.tun : endpoints.browser;
    if (!endpoint) return empty;

    const beforeProxies = await this.options.api.fetchProxies(endpoint);
    if (!beforeProxies) return empty;

    const nodes = this.options.getNodes();
    const beforeGroups = buildCountryGroupStatuses(beforeProxies, nodes);
    this.indexGroupMembers(core, beforeGroups);
    const beforeGroup = beforeGroups.find((g) => g.groupTag === groupTag);
    if (!beforeGroup) {
      // Country currently routes via a single `out-<id>` (no `auto-XX` group in core):
      // on a real timeout, still ask CountryHealthMonitor to re-probe backups for that country.
      if (
        (trigger === 'timeout-log' || trigger === 'tab-failure') &&
        this.options.onPoolDegraded &&
        groupTag.startsWith(AUTO_GROUP_PREFIX)
      ) {
        const code = groupTag.slice(AUTO_GROUP_PREFIX.length).toUpperCase();
        const countryNodes = nodes.filter((n) => detectNodeCountry(n).code === code);
        const lastRescue = this.lastOutOfPoolAtByCountry.get(code) ?? 0;
        const outOfPoolCooldown =
          this.options.outOfPoolCooldownMs ?? GUARD_OUT_OF_POOL_COOLDOWN_MS;
        if (countryNodes.length >= 2 && this.now() - lastRescue >= outOfPoolCooldown) {
          this.lastOutOfPoolAtByCountry.set(code, this.now());
          this.options.onLog?.(
            `国家 ${code} 单节点连接超时，后台探测该地区其余 ${countryNodes.length - 1} 个备选节点`,
          );
          void Promise.resolve(this.options.onPoolDegraded(code, null)).catch(() => {});
          return { ...empty, triggeredOutOfPool: true };
        }
      }
      return empty;
    }
    if (beforeGroup.mode === 'manual') {
      return empty;
    }

    // If triggered by a log line for a specific `out-<id>`, ignore errors from
    // non-active members (e.g. a background probe or already-evicted connection).
    if (
      failingOutboundTag &&
      beforeGroup.activeNodeTag &&
      failingOutboundTag !== beforeGroup.activeNodeTag
    ) {
      // Still clean up stale sockets stuck on the old failing node!
      const closed = await this.options.api.closeStaleGroupConnections(
        endpoint,
        groupTag,
        beforeGroup.activeNodeTag,
      );
      return {
        ...empty,
        beforeNodeTag: beforeGroup.activeNodeTag,
        afterNodeTag: beforeGroup.activeNodeTag,
        afterDelayMs: beforeGroup.activeDelayMs,
        closedConnections: closed,
      };
    }

    const key = `${core}:${groupTag}`;
    this.lastRetestAtByKey.set(key, this.now());

    const testTarget = beforeProxies[beforeGroup.urltestTag]
      ? beforeGroup.urltestTag
      : groupTag;
    const timeoutMs = this.options.retestTimeoutMs ?? GUARD_RETEST_TIMEOUT_MS;
    const delayMap = await this.options.api.testGroupDelay(
      endpoint,
      testTarget,
      undefined,
      timeoutMs,
    );

    const afterProxies = await this.options.api.fetchProxies(endpoint);
    if (!afterProxies) {
      return { ...empty, tested: true, beforeNodeTag: beforeGroup.activeNodeTag };
    }

    const afterGroups = buildCountryGroupStatuses(afterProxies, nodes);
    this.indexGroupMembers(core, afterGroups);
    const afterGroup = afterGroups.find((g) => g.groupTag === groupTag);
    if (!afterGroup) {
      return { ...empty, tested: true, beforeNodeTag: beforeGroup.activeNodeTag };
    }

    // Sync real-time delays back into store.nodes so UI and future selection stay accurate.
    const updates = buildLiveDelayNodeUpdates(afterGroup, nodes, delayMap, this.now());
    if (updates.size > 0 && this.options.onLiveDelaysSynced) {
      this.options.onLiveDelaysSynced(updates);
    }

    // If sing-box's urltest kept an active node that is failed or degraded (>= 350ms)
    // while another member in the same group is clearly faster (>= 50ms & >= 15%),
    // re-select the urltest target (or ensure selector stays on auto) and check best member.
    const finalActiveTag = afterGroup.activeNodeTag;
    const finalActiveName = afterGroup.activeNodeName;
    const finalActiveDelay = afterGroup.activeDelayMs;
    const afterActiveFailed = Boolean(afterGroup.activeProbeFailed) || finalActiveDelay === null;

    const bestMember = afterGroup.members
      .filter((m) => !m.probeFailed && typeof m.delayMs === 'number' && m.delayMs > 0)
      .sort((a, b) => (a.delayMs as number) - (b.delayMs as number))[0];

    // If sing-box urltest did not move away from a timed-out or >= 350ms active
    // node despite a materially faster healthy sibling inside the same group,
    // note that `testGroupDelay` already refreshed urltest. If `selector` wraps
    // `urltest` (TUN), ensure it rides `urltestTag`.
    if (
      bestMember &&
      bestMember.tag !== finalActiveTag &&
      afterProxies[afterGroup.urltestTag] &&
      afterGroup.urltestTag !== groupTag &&
      (afterActiveFailed ||
        (typeof finalActiveDelay === 'number' &&
          finalActiveDelay >= this.degradedLatencyMs &&
          finalActiveDelay - (bestMember.delayMs as number) >= GUARD_SWITCH_MIN_GAIN_MS &&
          (bestMember.delayMs as number) <= finalActiveDelay * (1 - GUARD_SWITCH_MIN_GAIN_RATIO)))
    ) {
      // Re-trigger urltest selection once more if selector drifted; otherwise if
      // urltest itself didn't switch (e.g. exact tolerance edge), keep auto mode
      // clean and drop stale connections.
      if (afterGroup.selectedTag !== afterGroup.urltestTag) {
        await this.options.api.selectProxy(endpoint, groupTag, afterGroup.urltestTag);
      }
    }

    const switched = Boolean(
      beforeGroup.activeNodeTag &&
        finalActiveTag &&
        beforeGroup.activeNodeTag !== finalActiveTag,
    );

    this.observedByKey.set(key, {
      activeNodeTag: finalActiveTag,
      activeDelayMs: finalActiveDelay,
    });

    // Surgically close ONLY stale connections still stuck on the evicted/slow/dead node.
    // Never touch direct traffic or healthy connections already on `finalActiveTag`.
    let closedConnections = 0;
    const shouldDropStale =
      finalActiveTag !== null &&
      (switched ||
        trigger === 'timeout-log' ||
        trigger === 'tab-failure' ||
        trigger === 'live-timeout');
    if (shouldDropStale && finalActiveTag) {
      closedConnections = await this.options.api.closeStaleGroupConnections(
        endpoint,
        groupTag,
        finalActiveTag,
      );
    }

    // Adaptive backoff when an entire region is naturally >= 350ms (e.g. US/EU)
    // so we don't spam retests every 45s when no faster member exists in the pool.
    if (
      !switched &&
      finalActiveDelay !== null &&
      finalActiveDelay >= this.degradedLatencyMs
    ) {
      this.degradedCooldownByKey.set(
        key,
        this.options.degradedBackoffCooldownMs ?? GUARD_DEGRADED_BACKOFF_COOLDOWN_MS,
      );
    } else if (finalActiveDelay !== null && finalActiveDelay < this.degradedLatencyMs) {
      this.degradedCooldownByKey.delete(key);
    }

    const triggerLabel =
      trigger === 'timeout-log'
        ? '连接超时'
        : trigger === 'tab-failure'
          ? '页面加载超时'
          : trigger === 'live-timeout'
            ? '节点探测超时'
            : `延迟过高 (${beforeGroup.activeDelayMs ?? '?'} ms)`;

    if (switched || closedConnections > 0) {
      this.options.onLog?.(
        `[${core === 'tun' ? 'TUN' : '浏览器'}] 国家最优 ${groupTag} 因${triggerLabel}自动重测` +
          (switched
            ? `并切换 -> ${finalActiveName ?? finalActiveTag}`
            : `，保持 ${finalActiveName ?? finalActiveTag ?? '当前节点'}`) +
          (finalActiveDelay ? ` (${finalActiveDelay} ms)` : '') +
          (closedConnections > 0 ? `，已清理 ${closedConnections} 条旧连接` : ''),
      );
    }

    // Out-of-pool rescue: if even the best member inside this 10-node pool is
    // dead or >= 350ms AND more nodes for this country exist outside the pool,
    // ask CountryHealthMonitor to discover faster backups.
    const bestPoolDelay = bestMember?.delayMs ?? null;
    const poolStillBad =
      bestPoolDelay === null || bestPoolDelay >= this.degradedLatencyMs;
    let triggeredOutOfPool = false;

    if (poolStillBad && this.options.onPoolDegraded) {
      const code = afterGroup.code.toUpperCase();
      const memberIds = new Set(afterGroup.members.map((m) => m.nodeId));
      const externalCandidates = nodes.filter(
        (n) => !memberIds.has(n.id) && detectNodeCountry(n).code === code,
      );
      const lastPoolRescue = this.lastOutOfPoolAtByCountry.get(code) ?? 0;
      const outOfPoolCooldown =
        this.options.outOfPoolCooldownMs ?? GUARD_OUT_OF_POOL_COOLDOWN_MS;
      if (
        externalCandidates.length > 0 &&
        this.now() - lastPoolRescue >= outOfPoolCooldown
      ) {
        this.lastOutOfPoolAtByCountry.set(code, this.now());
        triggeredOutOfPool = true;
        this.options.onLog?.(
          `国家最优 ${groupTag} 当前候选池${bestPoolDelay === null ? '全部超时' : `最优延迟 ${bestPoolDelay} ms ≥ ${this.degradedLatencyMs} ms`}，后台探测池外 ${externalCandidates.length} 个备选节点`,
        );
        void Promise.resolve(this.options.onPoolDegraded(code, bestPoolDelay)).catch(() => {});
      }
    }

    return {
      groupTag,
      core,
      tested: true,
      switched,
      beforeNodeTag: beforeGroup.activeNodeTag,
      afterNodeTag: finalActiveTag,
      afterDelayMs: finalActiveDelay,
      closedConnections,
      triggeredOutOfPool,
    };
  }
}

export default CountryAutoGuard;
