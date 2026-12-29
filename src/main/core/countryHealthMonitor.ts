import {
  DEGRADED_COUNTRY_LATENCY_MS,
  computeNodeQualityScore,
  detectNodeCountry,
  extractCountryCode,
  pickBestNodeWithHysteresis,
  pickFastestNode,
} from '../../shared/countryGroups';
import * as countryGroupsModule from '../../shared/countryGroups';
import {
  computeBrowserAutoGroupsSignature,
  resolveTunTargetOutboundTag,
  resolveTunTargetSignaturePart,
  selectUrltestGroupMembers,
  URLTEST_GROUP_MAX_NODES,
  validateOutboundNodeForSingbox,
} from './configBuilder';
import type { AppRouteRule, ProxyNode } from '../../shared/types';

export type HealthCheckReason = 'scheduled' | 'startup' | 'stale-select' | 'tun-start' | 'failover';

export interface ActiveTargetsSnapshot {
  tabNodeIds: string[];
  appRules: AppRouteRule[];
  defaultOutbound: string;
}

export interface CountryHealthMonitorOptions {
  getNodes: () => ProxyNode[];
  mergeNodes: (updatedById: Map<string, ProxyNode>) => ProxyNode[];
  getActiveTargets: () => ActiveTargetsSnapshot;
  isBrowserCoreRunning: () => boolean;
  /**
   * Optional on-demand hook to start `browser-core` when a failover/startup
   * probe needs to test out-of-pool candidates while `browser-core` is asleep.
   */
  ensureProbeReady?: (reason: HealthCheckReason) => Promise<boolean>;
  isManualTestRunning: () => boolean;
  probeNode: (node: ProxyNode) => Promise<ProxyNode>;
  lookupExitIp?: (nodeId: string) => Promise<ProxyNode | null>;
  onNodesUpdated: (info: {
    tunTargetChanged: boolean;
    browserAutoChanged?: boolean;
    switchedCountries: string[];
  }) => Promise<void>;
  onLog?: (message: string) => void;
  startupRetryDelayMs?: number;
  tunMemberSwapCooldownMs?: number;
}

export interface HealthCheckResult {
  probed: number;
  tunTargetChanged: boolean;
  switchedCountries: string[];
}

const FAILOVER_LATENCY_THRESHOLD_MS = 1500;
const DEGRADED_LATENCY_THRESHOLD_MS = DEGRADED_COUNTRY_LATENCY_MS; // 350ms
const PROBE_CONCURRENCY = 4;
/** Minimum interval between non-critical background `auto-XX` member-refresh TUN reloads. */
const DEFAULT_TUN_MEMBER_SWAP_COOLDOWN_MS = 10 * 60_000;

/**
 * Persist the promoted winner in the shared country-group state so later
 * `pickBestNodeWithHysteresis` calls (including the ones made by the TUN
 * signature / target resolution) keep the incumbent instead of flapping back
 * to a merely similar node. The setter is optional so older shared builds that
 * do not export it keep working unchanged.
 */
const setCountryWinnerId = (
  countryGroupsModule as {
    setCountryWinnerId?: (code: string, nodeId: string | null) => void;
  }
).setCountryWinnerId;

/** Deduplicate active country:<CODE> groups and pinned node IDs across tabs, rules, and TUN default. */
export function collectActiveTargets(
  tabNodeIds: string[],
  appRules: AppRouteRule[],
  defaultOutbound: string,
): { countryCodes: string[]; pinnedNodeIds: string[] } {
  const countrySet = new Set<string>();
  const pinnedSet = new Set<string>();

  const consider = (targetId: string | undefined | null): void => {
    if (!targetId || targetId === 'direct' || targetId === 'block') return;
    const code = extractCountryCode(targetId);
    if (code) {
      countrySet.add(code);
    } else {
      pinnedSet.add(targetId);
    }
  };

  for (const id of tabNodeIds) {
    consider(id);
  }
  for (const rule of appRules) {
    if (rule && rule.enabled) {
      consider(rule.targetNodeId);
    }
  }
  consider(defaultOutbound);

  return {
    countryCodes: [...countrySet],
    pinnedNodeIds: [...pinnedSet],
  };
}

/**
 * Fingerprint of what the TUN core would actually route to.
 *
 * Uses the exact same resolution and `selectUrltestGroupMembers` membership as
 * `buildTunConfig`. For country groups (`auto-XX`), includes the sorted member
 * IDs (`auto-SG[id1,id2,...]`):
 *  - Intra-group latency swaps leave the sorted member ID set unchanged, so no
 *    needless TUN restart happens.
 *  - Newly discovered fast nodes entering the group or dead nodes dropping out
 *    change the member ID set, so TUN reloads and picks them up.
 */
export function computeResolvedTunSignature(
  nodes: ProxyNode[],
  appRules: AppRouteRule[],
  defaultOutbound: string,
): string {
  const parts = [`default=${resolveTunTargetSignaturePart(nodes, defaultOutbound)}`];
  for (const rule of appRules) {
    if (!rule || !rule.enabled) continue;
    parts.push(`${rule.id}=${resolveTunTargetSignaturePart(nodes, rule.targetNodeId ?? '')}`);
  }
  return parts.join('|');
}

/** Tag-only signature (ignores `auto-XX` member sets) to detect critical tag/failover transitions. */
function computeResolvedTunTagSignature(
  nodes: ProxyNode[],
  appRules: AppRouteRule[],
  defaultOutbound: string,
): string {
  const parts = [`default=${resolveTunTargetOutboundTag(nodes, defaultOutbound)}`];
  for (const rule of appRules) {
    if (!rule || !rule.enabled) continue;
    parts.push(`${rule.id}=${resolveTunTargetOutboundTag(nodes, rule.targetNodeId ?? '')}`);
  }
  return parts.join('|');
}

async function runWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (nextIndex < items.length) {
      const idx = nextIndex;
      nextIndex += 1;
      results[idx] = await worker(items[idx]);
    }
  });

  await Promise.all(runners);
  return results;
}

function selectBackupCandidates(
  matching: ProxyNode[],
  excludeIds: Set<string>,
  limit: number,
): ProxyNode[] {
  const remaining = matching.filter((n) => !excludeIds.has(n.id));
  if (remaining.length <= limit) return remaining;

  const picked: ProxyNode[] = [];
  const pickedIds = new Set<string>();

  // Exploitation: keep top-2 quality backups fresh alongside the incumbent winner.
  const topBudget = Math.min(2, limit);
  const topBackups = [...remaining]
    .filter((n) => Number.isFinite(computeNodeQualityScore(n)))
    .sort((a, b) => computeNodeQualityScore(a) - computeNodeQualityScore(b))
    .slice(0, topBudget);
  for (const node of topBackups) {
    picked.push(node);
    pickedIds.add(node.id);
  }

  // Exploration: probe untested or stalest candidates with the remaining budget.
  const explore = remaining
    .filter((n) => !pickedIds.has(n.id))
    .sort((a, b) => {
      const rank = (n: ProxyNode): number => {
        if (!n.lastTestedAt) return 0; // untested first
        if (!n.testError) return 1; // previously healthy next
        return 2; // previously failed last (stalest first)
      };
      const rDiff = rank(a) - rank(b);
      if (rDiff !== 0) return rDiff;
      const tDiff = (a.lastTestedAt ?? 0) - (b.lastTestedAt ?? 0);
      if (tDiff !== 0) return tDiff;
      return computeNodeQualityScore(a) - computeNodeQualityScore(b);
    });

  for (const node of explore) {
    if (picked.length >= limit) break;
    picked.push(node);
  }
  return picked;
}

function computeTunAutoMembersMap(
  nodeList: ProxyNode[],
  codes: string[],
): Map<string, string[]> {
  const map = new Map<string, string[]>();
  const safe = nodeList.filter((node) => validateOutboundNodeForSingbox(node) === null);
  for (const code of codes) {
    const healthy = safe.filter(
      (node) => !node.testError && detectNodeCountry(node).code === code,
    );
    const members = selectUrltestGroupMembers(healthy, URLTEST_GROUP_MAX_NODES);
    if (members.length >= 2) {
      map.set(code, members.map((m) => m.id));
    }
  }
  return map;
}

/**
 * Background monitor that re-probes active country-fastest winners & pinned nodes,
 * automatically fails over to healthy backups if a cached winner goes dead/slow,
 * and signals tab/TUN reloads only when resolved endpoints actually change.
 */
export class CountryHealthMonitor {
  private readonly options: CountryHealthMonitorOptions;
  private timer?: NodeJS.Timeout;
  private intervalMinutes = 5;
  private inFlight: Promise<HealthCheckResult> | null = null;
  private readonly pendingSpecificCountries = new Set<string>();
  private startupRetryTimer?: NodeJS.Timeout;
  private startupRetryCount = 0;
  private lastBackgroundTunReloadAt = 0;
  /**
   * Snapshot of the `auto-XX` member IDs currently loaded in the running TUN
   * kernel process, so scheduled patrols can detect when an `auto-XX` group is
   * genuinely starved (`< 2` healthy running members left) without restarting
   * TUN every time a single node fails inside a healthy multi-node pool.
   */
  private readonly lastSyncedTunAutoMembers = new Map<string, string[]>();

  constructor(options: CountryHealthMonitorOptions) {
    this.options = options;
  }

  /**
   * Synchronizes the monitor's snapshot of currently loaded `auto-XX` TUN group
   * members whenever TUN starts or reloads outside a scheduled patrol (e.g. user
   * rule edits, manual start/reload), so later patrols never treat an already-
   * synced pool as drifted.
   */
  syncTunState(nodes: ProxyNode[], appRules: AppRouteRule[], defaultOutbound: string): void {
    const tunCountries = collectActiveTargets([], appRules, defaultOutbound).countryCodes;
    const membersMap = computeTunAutoMembersMap(nodes, tunCountries);
    this.lastSyncedTunAutoMembers.clear();
    for (const [code, members] of membersMap) {
      this.lastSyncedTunAutoMembers.set(code, members);
    }
  }

  start(intervalMinutes: number): void {
    this.updateInterval(intervalMinutes);
  }

  updateInterval(intervalMinutes: number): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    const clean = Number.isFinite(intervalMinutes) ? Math.max(0, Math.round(intervalMinutes)) : 5;
    this.intervalMinutes = clean;
    if (clean <= 0) return;

    const ms = clean * 60_000;
    this.timer = setInterval(() => {
      void this.checkNow('scheduled').catch(() => {});
    }, ms);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    if (this.startupRetryTimer) {
      clearTimeout(this.startupRetryTimer);
      this.startupRetryTimer = undefined;
    }
    this.pendingSpecificCountries.clear();
    this.startupRetryCount = 0;
    this.lastSyncedTunAutoMembers.clear();
  }

  async checkNow(
    reason: HealthCheckReason,
    specificCountryCode?: string,
  ): Promise<HealthCheckResult> {
    if (this.inFlight) {
      // A scheduled full check may already be probing this country, but a
      // caller that asked for one specific country must not be silently
      // swallowed by the in-flight coalescing: remember it and re-run once the
      // current pass finishes.
      if (specificCountryCode) this.pendingSpecificCountries.add(specificCountryCode);
      return this.inFlight;
    }

    const run = this.executeCheck(reason, specificCountryCode).finally(() => {
      if (this.inFlight === run) {
        this.inFlight = null;
      }
      this.flushPendingSpecificCountries(reason);
    });
    this.inFlight = run;
    return run;
  }

  /** Re-run checks for countries that arrived while one was already in flight. */
  private flushPendingSpecificCountries(reason: HealthCheckReason): void {
    if (this.pendingSpecificCountries.size === 0) return;
    const pending = [...this.pendingSpecificCountries];
    this.pendingSpecificCountries.clear();
    for (const code of pending) {
      void this.checkNow(reason, code).catch(() => {});
    }
  }

  private async executeCheck(
    reason: HealthCheckReason,
    specificCountryCode?: string,
  ): Promise<HealthCheckResult> {
    const empty: HealthCheckResult = { probed: 0, tunTargetChanged: false, switchedCountries: [] };
    if (this.options.isManualTestRunning()) {
      return empty;
    }

    const initialNodes = this.options.getNodes();
    if (initialNodes.length === 0) return empty;

    const targets = this.options.getActiveTargets();
    const active = collectActiveTargets(
      targets.tabNodeIds,
      targets.appRules,
      targets.defaultOutbound,
    );

    const countryCodes = specificCountryCode
      ? [specificCountryCode]
      : active.countryCodes;
    const pinnedIds = specificCountryCode ? [] : active.pinnedNodeIds;

    if (countryCodes.length === 0 && pinnedIds.length === 0) {
      return empty;
    }

    if (!this.options.isBrowserCoreRunning()) {
      const canWake =
        typeof this.options.ensureProbeReady === 'function' &&
        (reason === 'failover' || reason === 'stale-select' || reason === 'tun-start');
      if (!canWake) {
        return empty;
      }
      const ready = await this.options.ensureProbeReady!(reason).catch(() => false);
      if (!ready || !this.options.isBrowserCoreRunning() || this.options.isManualTestRunning()) {
        return empty;
      }
    }

    const beforeTunSig = computeResolvedTunSignature(
      initialNodes,
      targets.appRules,
      targets.defaultOutbound,
    );
    const beforeTunTagSig = computeResolvedTunTagSignature(
      initialNodes,
      targets.appRules,
      targets.defaultOutbound,
    );
    const beforeBrowserAutoSig = computeBrowserAutoGroupsSignature(initialNodes);
    const beforeTunCountries = collectActiveTargets(
      [],
      targets.appRules,
      targets.defaultOutbound,
    ).countryCodes;
    const beforeTunAutoMembers = computeTunAutoMembersMap(initialNodes, beforeTunCountries);
    if (reason === 'tun-start' || reason === 'startup') {
      this.lastSyncedTunAutoMembers.clear();
    }
    for (const [code, members] of beforeTunAutoMembers) {
      if (!this.lastSyncedTunAutoMembers.has(code)) {
        this.lastSyncedTunAutoMembers.set(code, members);
      }
    }

    const updatedById = new Map<string, ProxyNode>();
    const beforeWinnerByCountry = new Map<string, string | undefined>();
    const phase1Nodes: ProxyNode[] = [];
    const seenPhase1 = new Set<string>();

    const queuePhase1 = (node: ProxyNode | undefined): void => {
      if (node && !seenPhase1.has(node.id)) {
        seenPhase1.add(node.id);
        phase1Nodes.push(node);
      }
    };

    for (const code of countryCodes) {
      const matching = initialNodes.filter((n) => detectNodeCountry(n).code === code);
      const winner = pickFastestNode(matching);
      beforeWinnerByCountry.set(code, winner?.id);
      queuePhase1(winner ?? undefined);
    }

    for (const nodeId of pinnedIds) {
      queuePhase1(initialNodes.find((n) => n.id === nodeId));
    }

    const probeSafely = async (node: ProxyNode): Promise<void> => {
      if (this.options.isManualTestRunning()) return;
      try {
        const result = await this.options.probeNode(node);
        updatedById.set(node.id, result);
      } catch {
        // ignore transient probe errors
      }
    };

    // Phase 1: probe current winners + pinned nodes
    await runWithConcurrency(phase1Nodes, PROBE_CONCURRENCY, probeSafely);

    // Phase 2: failover dead/slow winners & periodically refresh a few stalest backups
    const phase2Nodes: ProxyNode[] = [];
    const seenPhase2 = new Set<string>(seenPhase1);

    for (const code of countryCodes) {
      const matching = initialNodes.filter((n) => detectNodeCountry(n).code === code);
      const prevWinnerId = beforeWinnerByCountry.get(code);
      const testedWinner = prevWinnerId ? updatedById.get(prevWinnerId) : undefined;
      const needsFailover =
        !testedWinner ||
        Boolean(testedWinner.testError) ||
        typeof testedWinner.latencyMs !== 'number' ||
        testedWinner.latencyMs >= DEGRADED_LATENCY_THRESHOLD_MS;

      const backupLimit =
        reason === 'failover'
          ? 10
          : needsFailover
            ? 6
            : reason === 'scheduled'
              ? 3
              : 0;
      if (backupLimit <= 0) continue;

      let backups: ProxyNode[];
      if (reason === 'failover') {
        const runningIds = new Set(this.lastSyncedTunAutoMembers.get(code) ?? []);
        const externalPool = matching.filter((n) => !runningIds.has(n.id));
        const externalPicked = selectBackupCandidates(externalPool, seenPhase2, backupLimit);
        for (const b of externalPicked) seenPhase2.add(b.id);
        const remainingBudget = backupLimit - externalPicked.length;
        const internalPicked =
          remainingBudget > 0
            ? selectBackupCandidates(matching, seenPhase2, remainingBudget)
            : [];
        for (const b of internalPicked) seenPhase2.add(b.id);
        backups = [...externalPicked, ...internalPicked];
      } else {
        backups = selectBackupCandidates(matching, seenPhase2, backupLimit);
        for (const b of backups) seenPhase2.add(b.id);
      }
      for (const b of backups) {
        phase2Nodes.push(b);
      }
    }

    if (phase2Nodes.length > 0 && !this.options.isManualTestRunning()) {
      await runWithConcurrency(phase2Nodes, PROBE_CONCURRENCY, probeSafely);
    }

    if (updatedById.size === 0) {
      return empty;
    }

    const succeeded = [...updatedById.values()].filter(
      (n) => !n.testError && typeof n.latencyMs === 'number' && n.latencyMs > 0,
    ).length;

    if (succeeded > 0) {
      this.startupRetryCount = 0;
      if (this.startupRetryTimer) {
        clearTimeout(this.startupRetryTimer);
        this.startupRetryTimer = undefined;
      }
    }

    const previouslyHealthy = [...updatedById.keys()].some((id) => {
      const orig = initialNodes.find((n) => n.id === id);
      return Boolean(orig && !orig.testError && typeof orig.latencyMs === 'number' && orig.latencyMs > 0);
    });

    if (reason === 'startup' && succeeded === 0 && updatedById.size >= 2 && previouslyHealthy) {
      this.options.onLog?.('开机节点巡检全部超时（可能网络尚未就绪），已保留上次节点状态并稍后重试');
      if (this.startupRetryCount < 2) {
        this.startupRetryCount += 1;
        if (this.startupRetryTimer) {
          clearTimeout(this.startupRetryTimer);
        }
        const delayMs = this.options.startupRetryDelayMs ?? 15_000;
        this.startupRetryTimer = setTimeout(() => {
          this.startupRetryTimer = undefined;
          void this.checkNow('startup').catch(() => {});
        }, delayMs);
        this.startupRetryTimer.unref?.();
      }
      return empty;
    }

    let mergedNodes = this.options.mergeNodes(updatedById);

    const switchedCountries: string[] = [];
    const exitIpLookups: ProxyNode[] = [];
    for (const code of countryCodes) {
      const matching = mergedNodes.filter((n) => detectNodeCountry(n).code === code);
      const oldWinnerId = beforeWinnerByCountry.get(code);
      const newWinner = pickBestNodeWithHysteresis(
        matching,
        oldWinnerId,
        FAILOVER_LATENCY_THRESHOLD_MS,
      );
      // Publish the hysteresis result so later selections do not immediately
      // fall back to a marginally faster (but not meaningfully better) node.
      if (typeof setCountryWinnerId === 'function') {
        setCountryWinnerId(code, newWinner ? newWinner.id : null);
      }
      if (newWinner && newWinner.id !== oldWinnerId) {
        switchedCountries.push(code);
        this.options.onLog?.(
          `国家组 ${code} 最快节点自动切换 -> ${newWinner.name}` +
            (newWinner.latencyMs ? ` (${Math.round(newWinner.latencyMs)} ms)` : ''),
        );
      }
      if (newWinner && !newWinner.testError && !newWinner.exitIp && this.options.lookupExitIp) {
        exitIpLookups.push(newWinner);
      }
    }

    if (exitIpLookups.length > 0 && this.options.lookupExitIp) {
      const lookupExitIp = this.options.lookupExitIp;
      // Probe the winners of all switched/active countries concurrently instead
      // of serially awaiting every lookup inside the selection loop.
      await runWithConcurrency(exitIpLookups, PROBE_CONCURRENCY, (node) =>
        lookupExitIp(node.id).catch(() => null),
      );
      // Pick up all enrichment results in one refresh after every lookup landed.
      mergedNodes = this.options.getNodes();
    }

    const latestTargets = this.options.getActiveTargets();
    const afterTunSig = computeResolvedTunSignature(
      mergedNodes,
      latestTargets.appRules,
      latestTargets.defaultOutbound,
    );
    const afterTunTagSig = computeResolvedTunTagSignature(
      mergedNodes,
      latestTargets.appRules,
      latestTargets.defaultOutbound,
    );
    const afterBrowserAutoSig = computeBrowserAutoGroupsSignature(mergedNodes);
    const browserAutoChanged = afterBrowserAutoSig !== beforeBrowserAutoSig;

    const afterTunCountries = collectActiveTargets(
      [],
      latestTargets.appRules,
      latestTargets.defaultOutbound,
    ).countryCodes;
    const afterTunAutoMembers = computeTunAutoMembersMap(mergedNodes, afterTunCountries);
    const mergedById = new Map(mergedNodes.map((n) => [n.id, n]));
    const isHealthyForTun = (id: string): boolean => {
      const node = mergedById.get(id);
      return Boolean(
        node &&
          !node.testError &&
          (typeof node.latencyMs !== 'number' || node.latencyMs <= FAILOVER_LATENCY_THRESHOLD_MS),
      );
    };
    let tunAutoGroupStarved = false;
    let tunAutoGroupDegraded = false;
    const bestLatencyOfIds = (ids: string[]): number => {
      let best = Number.POSITIVE_INFINITY;
      for (const id of ids) {
        const node = mergedById.get(id);
        if (!node || node.testError) continue;
        if (typeof node.latencyMs === 'number' && node.latencyMs > 0 && node.latencyMs < best) {
          best = node.latencyMs;
        }
      }
      return best;
    };
    for (const code of afterTunCountries) {
      const runningMembers =
        this.lastSyncedTunAutoMembers.get(code) ?? beforeTunAutoMembers.get(code);
      if (!runningMembers || runningMembers.length < 2) continue;
      const stillHealthy = runningMembers.filter(isHealthyForTun).length;
      const nextMembers = afterTunAutoMembers.get(code) ?? [];
      if (stillHealthy < 2) {
        const nextHealthy = nextMembers.filter(isHealthyForTun).length;
        if (nextHealthy > stillHealthy) {
          tunAutoGroupStarved = true;
          break;
        }
      }
      // Also upgrade the TUN pool when every currently running member has
      // degraded to >= 350ms (or failed) while a significantly faster backup
      // (>= 20% and >= 80ms better) was discovered outside the running pool.
      const bestRunningMs = bestLatencyOfIds(runningMembers);
      const bestNextMs = bestLatencyOfIds(nextMembers);
      const runningSet = new Set(runningMembers);
      const hasNewFastMember = nextMembers.some(
        (id) => !runningSet.has(id) && bestLatencyOfIds([id]) === bestNextMs,
      );
      if (
        hasNewFastMember &&
        Number.isFinite(bestNextMs) &&
        bestRunningMs >= DEGRADED_LATENCY_THRESHOLD_MS &&
        (!Number.isFinite(bestRunningMs) ||
          (bestNextMs <= bestRunningMs * 0.8 && bestRunningMs - bestNextMs >= 80))
      ) {
        tunAutoGroupDegraded = true;
      }
    }

    const allProbesFailedWhilePreviouslyHealthy = succeeded === 0 && previouslyHealthy;
    const rawTunChanged = afterTunSig !== beforeTunSig;
    const rawTagChanged = afterTunTagSig !== beforeTunTagSig;

    // A small country group (e.g. 2-node `auto-MY`) collapsing from `auto-MY`
    // to `out-<id>` where `<id>` is ALREADY a healthy member of the running
    // `auto-MY` urltest group does NOT require tearing down the TUN adapter:
    // sing-box's 1m kernel urltest already routes through `<id>` with zero
    // socket drops. Only treat a tag change as critical when the new single
    // target is NOT already inside the running group (or a pinned target moved).
    let criticalTagChanged = false;
    if (rawTagChanged) {
      const targetIds = new Set<string>([latestTargets.defaultOutbound]);
      for (const rule of latestTargets.appRules) {
        if (rule && rule.enabled && rule.targetNodeId) {
          targetIds.add(rule.targetNodeId);
        }
      }
      for (const targetId of targetIds) {
        const prevTag = resolveTunTargetOutboundTag(initialNodes, targetId);
        const nextTag = resolveTunTargetOutboundTag(mergedNodes, targetId);
        if (prevTag === nextTag) continue;

        if (prevTag.startsWith('auto-') && nextTag.startsWith('out-')) {
          const code = prevTag.slice('auto-'.length);
          const nextNodeId = nextTag.slice('out-'.length);
          const runningMembers =
            this.lastSyncedTunAutoMembers.get(code) ?? beforeTunAutoMembers.get(code) ?? [];
          if (runningMembers.includes(nextNodeId) && isHealthyForTun(nextNodeId)) {
            // The surviving node is already inside the running kernel urltest group.
            continue;
          }
        }
        if (prevTag.startsWith('out-') && nextTag.startsWith('auto-') && reason === 'scheduled') {
          const prevNodeId = prevTag.slice('out-'.length);
          if (isHealthyForTun(prevNodeId)) {
            // Incumbent single node is still healthy; do not drop active sockets
            // mid-session just because a second node came back online.
            continue;
          }
        }
        criticalTagChanged = true;
        break;
      }
    }

    let tunTargetChanged = false;
    if (!allProbesFailedWhilePreviouslyHealthy && (rawTunChanged || tunAutoGroupStarved || tunAutoGroupDegraded)) {
      const now = Date.now();
      const cooldownMs = this.options.tunMemberSwapCooldownMs ?? DEFAULT_TUN_MEMBER_SWAP_COOLDOWN_MS;
      // Never tear down the live Windows/macOS TUN adapter during a routine
      // `scheduled` patrol merely because a backup exploration probe reshuffled
      // a tail member or a single member failed inside an `auto-XX` urltest
      // group that still has healthy running members — `sing-box`'s kernel
      // urltest probes every 1m and fails over internally with zero socket
      // drops, whereas restarting TUN kills every direct & proxied connection
      // on the PC (including WeChat uploads) and re-opens the Windows startup
      // process-lookup window.
      // Only allow a `scheduled` patrol to restart TUN on a genuinely critical
      // transition, when a running `auto-XX` group is starved (`< 2` healthy
      // members left), or when the entire running pool degraded to >= 350ms
      // while a significantly faster backup exists outside the pool.
      // Explicit triggers (`startup`, `tun-start`, `stale-select`, `failover`)
      // and manual `nodes:testAll` sync `auto-XX` member sets immediately.
      const allowReload =
        criticalTagChanged ||
        (reason === 'failover'
          ? tunAutoGroupStarved || tunAutoGroupDegraded
          : reason !== 'scheduled' ||
            ((tunAutoGroupStarved || tunAutoGroupDegraded) &&
              now - this.lastBackgroundTunReloadAt >= cooldownMs));
      if (allowReload) {
        tunTargetChanged = true;
        this.lastBackgroundTunReloadAt = now;
        this.lastSyncedTunAutoMembers.clear();
        for (const [code, members] of afterTunAutoMembers) {
          this.lastSyncedTunAutoMembers.set(code, members);
        }
      }
    }

    await this.options.onNodesUpdated({
      tunTargetChanged,
      browserAutoChanged,
      switchedCountries,
    });

    return {
      probed: updatedById.size,
      tunTargetChanged,
      switchedCountries,
    };
  }
}

export default CountryHealthMonitor;
