import http from 'node:http';

import type {
  AppRouteRule,
  ClashApiEndpoint,
  CoreTrafficSummary,
  LiveConnectionItem,
  OutboundTrafficStats,
  ProxyNode,
  RuleTrafficStats,
  TrafficSnapshot,
  TunCountryGroupMemberStatus,
  TunCountryGroupStatus,
} from '../../shared/types';
import { AUTO_GROUP_PREFIX, AUTO_URLTEST_SUFFIX, matchRuleToProcess } from './configBuilder';

/**
 * Clash-compatible API client for the two sing-box cores.
 *
 * Both cores expose `experimental.clash_api` on 127.0.0.1:<random port> with a
 * per-process bearer token. This module turns their `/connections` payloads into
 * the aggregate traffic snapshot consumed by the renderer.
 */

const REQUEST_TIMEOUT_MS = 2500;
const MAX_LIVE_CONNECTIONS = 100;

export interface RawClashConnectionMetadata {
  network?: string;
  type?: string;
  sourceIP?: string;
  sourcePort?: number;
  destinationIP?: string;
  destinationPort?: number;
  host?: string;
  process?: string;
  processPath?: string;
  inbound?: string;
}

export interface RawClashConnection {
  id: string;
  metadata: RawClashConnectionMetadata;
  upload: number;
  download: number;
  start: string;
  chains?: string[];
  rule?: string;
  rulePayload?: string;
}

export interface RawClashConnectionsPayload {
  downloadTotal?: number;
  uploadTotal?: number;
  connections?: RawClashConnection[] | null;
}

export interface RawClashProxyHistoryEntry {
  time?: string;
  delay?: number;
}

export interface RawClashProxy {
  name?: string;
  type?: string;
  now?: string;
  all?: string[];
  history?: RawClashProxyHistoryEntry[];
}

export interface RawClashProxiesPayload {
  proxies?: Record<string, RawClashProxy>;
}

/** True when `ip` lies inside sing-box's FakeIP pools (`198.18.0.0/15` or `fc00::/18`). */
export function isFakeipAddress(ip: string): boolean {
  const clean = (ip ?? '').trim().toLowerCase();
  if (!clean) return false;
  if (clean.startsWith('198.18.') || clean.startsWith('198.19.')) return true;
  if (clean.startsWith('fc')) {
    // fc00::/18 spans fc00:: .. fc3f:ffff:...
    const firstHextet = clean.split(':')[0] ?? '';
    const value = Number.parseInt(firstHextet, 16);
    if (Number.isFinite(value) && value >= 0xfc00 && value <= 0xfc3f) return true;
  }
  return false;
}

/**
 * Returns the latest Clash API probe delay for `proxy`, or `null` when never
 * probed or when the latest probe explicitly recorded `delay === 0` (timeout/failure).
 * Never masks a fresh timeout with a stale historical delay.
 */
export function latestProxyDelayMs(proxy: RawClashProxy | undefined): number | null {
  if (!proxy || !Array.isArray(proxy.history) || proxy.history.length === 0) return null;
  const latest = proxy.history[proxy.history.length - 1];
  const delay = latest?.delay;
  if (typeof delay === 'number' && Number.isFinite(delay) && delay > 0) {
    return Math.round(delay);
  }
  return null;
}

/** True when `proxy.history` has a latest sample that explicitly timed out/failed (`delay <= 0`). */
export function isLatestProxyProbeFailed(proxy: RawClashProxy | undefined): boolean {
  if (!proxy || !Array.isArray(proxy.history) || proxy.history.length === 0) return false;
  const latest = proxy.history[proxy.history.length - 1];
  if (!latest || typeof latest !== 'object') return false;
  return typeof latest.delay === 'number' && Number.isFinite(latest.delay) && latest.delay <= 0;
}

/**
 * Pure transformer: turns Clash API `/proxies` payload into per-country
 * `auto-XX` live routing status for the AppRoutingView diagnostics panel.
 */
export function buildCountryGroupStatuses(
  proxies: Record<string, RawClashProxy> | null | undefined,
  nodes: ProxyNode[]
): TunCountryGroupStatus[] {
  if (!proxies || typeof proxies !== 'object') return [];
  const nodeById = new Map<string, ProxyNode>();
  for (const node of Array.isArray(nodes) ? nodes : []) {
    if (node && typeof node.id === 'string') nodeById.set(node.id, node);
  }

  const results: TunCountryGroupStatus[] = [];
  const groupTags = Object.keys(proxies)
    .filter((tag) => tag.startsWith(AUTO_GROUP_PREFIX) && !tag.endsWith(AUTO_URLTEST_SUFFIX))
    .sort();

  for (const groupTag of groupTags) {
    const entry = proxies[groupTag];
    if (!entry || typeof entry !== 'object') continue;
    const code = groupTag.slice(AUTO_GROUP_PREFIX.length);
    const urltestTag = `${groupTag}${AUTO_URLTEST_SUFFIX}`;
    const urltestEntry = proxies[urltestTag];

    const selectedTag = typeof entry.now === 'string' && entry.now ? entry.now : null;
    const isSelectorWrappingUrltest =
      Boolean(urltestEntry) &&
      Array.isArray(entry.all) &&
      entry.all.includes(urltestTag);
    const mode: 'auto' | 'manual' =
      !isSelectorWrappingUrltest || selectedTag === urltestTag || !selectedTag ? 'auto' : 'manual';

    const rawActiveTag =
      selectedTag === urltestTag
        ? typeof urltestEntry?.now === 'string' && urltestEntry.now
          ? urltestEntry.now
          : null
        : selectedTag;

    const memberTags = (
      Array.isArray(urltestEntry?.all) && urltestEntry.all.length > 0
        ? urltestEntry.all
        : Array.isArray(entry.all)
          ? entry.all
          : []
    ).filter((tag) => tag !== urltestTag && tag.startsWith('out-'));

    const members: TunCountryGroupMemberStatus[] = memberTags.map((tag) => {
      const nodeId = tag.slice('out-'.length);
      const node = nodeById.get(nodeId);
      const liveProxy = proxies[tag];
      const liveDelay = latestProxyDelayMs(liveProxy);
      const probeFailed = isLatestProxyProbeFailed(liveProxy);
      const testedLatency =
        typeof node?.latencyMs === 'number' && Number.isFinite(node.latencyMs) && node.latencyMs > 0
          ? Math.round(node.latencyMs)
          : null;
      return {
        tag,
        nodeId,
        name: node?.name ?? tag,
        protocol: node?.protocol ?? String(liveProxy?.type ?? '').toLowerCase(),
        delayMs: liveDelay,
        ...(probeFailed ? { probeFailed: true } : {}),
        testedLatencyMs: testedLatency,
        selected: tag === rawActiveTag,
      };
    });

    const activeMember = members.find((m) => m.tag === rawActiveTag) ?? null;
    const activeProxy = rawActiveTag ? proxies[rawActiveTag] : undefined;
    const activeProbeFailed = activeMember?.probeFailed ?? isLatestProxyProbeFailed(activeProxy);
    const activeNodeId = rawActiveTag?.startsWith('out-') ? rawActiveTag.slice('out-'.length) : null;
    const activeDelayMs = activeProbeFailed
      ? null
      : (activeMember?.delayMs ?? latestProxyDelayMs(activeProxy) ?? activeMember?.testedLatencyMs ?? null);
    results.push({
      code,
      groupTag,
      urltestTag: urltestEntry ? urltestTag : groupTag,
      mode,
      selectedTag,
      activeNodeTag: rawActiveTag,
      activeNodeId,
      activeNodeName: activeMember?.name ?? (activeNodeId ? nodeById.get(activeNodeId)?.name ?? rawActiveTag : rawActiveTag),
      activeDelayMs,
      ...(activeProbeFailed ? { activeProbeFailed: true } : {}),
      members,
    });
  }

  return results;
}

export interface TrafficTotals {
  upload: number;
  download: number;
}

export interface TrafficRateState {
  prevAt: number;
  browserTotals: TrafficTotals;
  tunTotals: TrafficTotals;
  connBytes: Map<string, { up: number; down: number }>;
  /** Last time each core actually returned a usable payload (optional for old persisted state). */
  browserSampledAt?: number;
  tunSampledAt?: number;
}

export function createInitialTrafficRateState(): TrafficRateState {
  return {
    prevAt: 0,
    browserTotals: { upload: 0, download: 0 },
    tunTotals: { upload: 0, download: 0 },
    connBytes: new Map(),
    browserSampledAt: 0,
    tunSampledAt: 0,
  };
}

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function nonNegative(value: unknown): number {
  return Math.max(0, finiteOr(value, 0));
}

function stringOr(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

/**
 * Match one live connection against the enabled app rules with the exact same
 * 3-tier precedence sing-box uses for the emitted `route.rules`:
 *   0. exact `process_path`
 *   1. dedicated install-dir prefix (longest prefix first)
 *   2. `process_name` plus companion helper names (case-insensitive)
 */
export function matchConnectionToRule(
  processPath: string,
  processName: string,
  rules: AppRouteRule[]
): AppRouteRule | null {
  if (!Array.isArray(rules) || rules.length === 0) return null;

  let best: AppRouteRule | null = null;
  let bestTier = 0;
  let bestPrefixLen = 0;

  for (const rule of rules) {
    const match = matchRuleToProcess(rule, processPath, processName);
    if (!match) continue;

    const better =
      best === null ||
      match.tier < bestTier ||
      (match.tier === bestTier && match.tier === 1 && match.prefixLen > bestPrefixLen);
    if (!better) continue;

    best = rule;
    bestTier = match.tier;
    bestPrefixLen = match.prefixLen;
  }

  return best;
}

interface ParsedCorePayload {
  available: boolean;
  uploadTotal: number;
  downloadTotal: number;
  connections: RawClashConnection[];
}

function parseCorePayload(raw: RawClashConnectionsPayload | null): ParsedCorePayload {
  const rawConnections = raw && Array.isArray(raw.connections) ? raw.connections : [];
  const connections = rawConnections.filter(
    (item): item is RawClashConnection => Boolean(item && typeof item === 'object')
  );

  let uploadSum = 0;
  let downloadSum = 0;
  for (const connection of connections) {
    uploadSum += nonNegative(connection.upload);
    downloadSum += nonNegative(connection.download);
  }

  return {
    available: raw !== null && raw !== undefined,
    uploadTotal: nonNegative(finiteOr(raw?.uploadTotal, uploadSum)),
    downloadTotal: nonNegative(finiteOr(raw?.downloadTotal, downloadSum)),
    connections,
  };
}

function formatDestination(metadata: RawClashConnectionMetadata): { host: string; destination: string } {
  const destinationIp = stringOr(metadata.destinationIP);
  const destinationPort =
    typeof metadata.destinationPort === 'number' && Number.isFinite(metadata.destinationPort)
      ? String(metadata.destinationPort)
      : stringOr(metadata.destinationPort as unknown);

  const destination = destinationIp
    ? destinationPort
      ? `${destinationIp}:${destinationPort}`
      : destinationIp
    : '';
  const host = stringOr(metadata.host) || destination || 'unknown';
  return { host, destination: destination || host };
}

function resolveOutboundLabel(outbound: string, nodeNames: Map<string, string>): string {
  if (outbound === 'direct') return '直连';
  if (outbound === 'block' || outbound === 'reject') return '拦截';
  if (outbound.startsWith('out-')) {
    const nodeId = outbound.slice('out-'.length);
    return nodeNames.get(nodeId) ?? outbound;
  }
  return outbound;
}

function createOutboundStats(): OutboundTrafficStats {
  return { upSpeedBps: 0, downSpeedBps: 0, uploadTotal: 0, downloadTotal: 0, activeCount: 0 };
}

function createRuleStats(): RuleTrafficStats {
  return { ...createOutboundStats(), actualOutbounds: [] };
}

function summarizeCore(
  core: ParsedCorePayload,
  previous: TrafficTotals | undefined,
  dtSec: number
): CoreTrafficSummary {
  const prevUpload = finiteOr(previous?.upload, 0);
  const prevDownload = finiteOr(previous?.download, 0);
  return {
    available: core.available,
    uploadTotal: core.uploadTotal,
    downloadTotal: core.downloadTotal,
    upSpeedBps: dtSec > 0 ? Math.max(0, core.uploadTotal - prevUpload) / dtSec : 0,
    downSpeedBps: dtSec > 0 ? Math.max(0, core.downloadTotal - prevDownload) / dtSec : 0,
    activeCount: core.connections.length,
  };
}

/**
 * Pure aggregator: combines the two cores' `/connections` payloads into one
 * renderer-friendly snapshot and the rate state that the next poll needs.
 */
export function aggregateTrafficSnapshot(
  browserRaw: RawClashConnectionsPayload | null,
  tunRaw: RawClashConnectionsPayload | null,
  prevState: TrafficRateState,
  now: number,
  rules: AppRouteRule[],
  nodes: ProxyNode[]
): { snapshot: TrafficSnapshot; nextState: TrafficRateState } {
  const browserCore = parseCorePayload(browserRaw);
  const tunCore = parseCorePayload(tunRaw);

  const prevBrowserTotals = prevState.browserTotals ?? { upload: 0, download: 0 };
  const prevTunTotals = prevState.tunTotals ?? { upload: 0, download: 0 };

  /**
   * Seconds since the last *successful* sample of one core. When a core is
   * briefly unreachable we keep its previous totals, so using the global poll
   * interval here would turn the whole outage's byte delta into a single-poll
   * spike once it comes back; measuring from the last good sample spreads it
   * over the real elapsed time instead.
   */
  const rateWindow = (available: boolean, sampledAt: number | undefined): number => {
    if (!available) return 0;
    const previousAt =
      typeof sampledAt === 'number' && sampledAt > 0 ? sampledAt : prevState.prevAt;
    return previousAt > 0 && now > previousAt ? (now - previousAt) / 1000 : 0;
  };
  const browserDtSec = rateWindow(browserCore.available, prevState.browserSampledAt);
  const tunDtSec = rateWindow(tunCore.available, prevState.tunSampledAt);

  const browser = browserCore.available
    ? summarizeCore(browserCore, prevBrowserTotals, browserDtSec)
    : {
        available: false,
        uploadTotal: prevBrowserTotals.upload,
        downloadTotal: prevBrowserTotals.download,
        upSpeedBps: 0,
        downSpeedBps: 0,
        activeCount: 0,
      };
  const tun = tunCore.available
    ? summarizeCore(tunCore, prevTunTotals, tunDtSec)
    : {
        available: false,
        uploadTotal: prevTunTotals.upload,
        downloadTotal: prevTunTotals.download,
        upSpeedBps: 0,
        downSpeedBps: 0,
        activeCount: 0,
      };

  const nodeNames = new Map<string, string>();
  for (const node of Array.isArray(nodes) ? nodes : []) {
    if (node && typeof node.id === 'string') nodeNames.set(node.id, node.name);
  }

  const safeRules = Array.isArray(rules) ? rules : [];
  const prevConnBytes = prevState.connBytes instanceof Map ? prevState.connBytes : new Map();
  const nextConnBytes = new Map<string, { up: number; down: number }>();
  // Hundreds of connections usually belong to a handful of processes; matching
  // each one against every enabled rule is O(connections * rules) work per poll.
  const ruleMatchCache = new Map<string, AppRouteRule | null>();

  const byOutbound: Record<string, OutboundTrafficStats> = {};
  const byRuleId: Record<string, RuleTrafficStats> = {};
  const connections: LiveConnectionItem[] = [];

  const aggregateConnection = (
    source: 'browser' | 'tun',
    raw: RawClashConnection,
    core: 'browser' | 'tun',
    coreDtSec: number,
  ): void => {
    const metadata: RawClashConnectionMetadata =
      raw.metadata && typeof raw.metadata === 'object' ? raw.metadata : {};

    const connId = stringOr(raw.id);
    const connKey = `${core}:${connId}`;
    const upload = nonNegative(raw.upload);
    const download = nonNegative(raw.download);

    const prev = prevConnBytes.get(connKey);
    const prevUp = finiteOr(prev?.up, 0);
    const prevDown = finiteOr(prev?.down, 0);
    const upSpeedBps = coreDtSec > 0 ? Math.max(0, upload - prevUp) / coreDtSec : 0;
    const downSpeedBps = coreDtSec > 0 ? Math.max(0, download - prevDown) / coreDtSec : 0;

    const processPath = stringOr(metadata.processPath);
    const processName =
      stringOr(metadata.process) ||
      (processPath ? processPath.replace(/\\/g, '/').split('/').pop() ?? '' : '');
    let matchedRule: AppRouteRule | null = null;
    if (source === 'tun') {
      const cacheKey = `${processPath}\0${processName}`;
      if (ruleMatchCache.has(cacheKey)) {
        matchedRule = ruleMatchCache.get(cacheKey) ?? null;
      } else {
        matchedRule = matchConnectionToRule(processPath, processName, safeRules);
        ruleMatchCache.set(cacheKey, matchedRule);
      }
    }

    const chains = Array.isArray(raw.chains) ? raw.chains : [];
    const outbound = stringOr(chains[0]) || 'direct';
    const outboundLabel = resolveOutboundLabel(outbound, nodeNames);
    const { host, destination } = formatDestination(metadata);
    const destinationIp = stringOr(metadata.destinationIP);
    const unknownProcessFakeip =
      source === 'tun' &&
      !processName &&
      !processPath &&
      (isFakeipAddress(destinationIp) || (!destinationIp && Boolean(stringOr(metadata.host))));

    const outboundStats = byOutbound[outbound] ?? createOutboundStats();
    outboundStats.upSpeedBps += upSpeedBps;
    outboundStats.downSpeedBps += downSpeedBps;
    outboundStats.uploadTotal += upload;
    outboundStats.downloadTotal += download;
    outboundStats.activeCount += 1;
    byOutbound[outbound] = outboundStats;

    if (matchedRule) {
      const ruleStats = byRuleId[matchedRule.id] ?? createRuleStats();
      ruleStats.upSpeedBps += upSpeedBps;
      ruleStats.downSpeedBps += downSpeedBps;
      ruleStats.uploadTotal += upload;
      ruleStats.downloadTotal += download;
      ruleStats.activeCount += 1;
      if (!ruleStats.actualOutbounds.includes(outbound)) {
        ruleStats.actualOutbounds.push(outbound);
      }
      byRuleId[matchedRule.id] = ruleStats;
    }

    connections.push({
      id: connId,
      source,
      host,
      destination,
      network: stringOr(metadata.network) || stringOr(metadata.type),
      processName,
      processPath,
      inbound: stringOr(metadata.inbound),
      outbound,
      outboundLabel,
      ...(chains.length > 0 ? { chains } : {}),
      ...(unknownProcessFakeip ? { unknownProcessFakeip: true } : {}),
      rule: stringOr(raw.rule) || matchedRule?.label || '',
      upload,
      download,
      upSpeedBps,
      downSpeedBps,
      start: stringOr(raw.start),
      ...(matchedRule ? { matchedRuleId: matchedRule.id } : {}),
    });

    nextConnBytes.set(connKey, { up: upload, down: download });
  };

  for (const raw of browserCore.connections) {
    aggregateConnection('browser', raw, 'browser', browserDtSec);
  }
  for (const raw of tunCore.connections) aggregateConnection('tun', raw, 'tun', tunDtSec);

  // A core that is temporarily unreachable must keep its last byte counters and
  // per-connection deltas. Zeroing them made the next successful poll report the
  // entire outage as one second of traffic (a fake multi-MB/s spike).
  if (!browserCore.available) {
    for (const [key, value] of prevConnBytes) {
      if (key.startsWith('browser:')) nextConnBytes.set(key, value);
    }
  }
  if (!tunCore.available) {
    for (const [key, value] of prevConnBytes) {
      if (key.startsWith('tun:')) nextConnBytes.set(key, value);
    }
  }

  connections.sort((a, b) => {
    const speedDelta = b.upSpeedBps + b.downSpeedBps - (a.upSpeedBps + a.downSpeedBps);
    if (speedDelta !== 0) return speedDelta;
    return b.upload + b.download - (a.upload + a.download);
  });

  const snapshot: TrafficSnapshot = {
    updatedAt: now,
    browser,
    tun,
    byOutbound,
    byRuleId,
    connections: connections.slice(0, MAX_LIVE_CONNECTIONS),
  };

  const prevBrowserSampledAt =
    typeof prevState.browserSampledAt === 'number' && prevState.browserSampledAt > 0
      ? prevState.browserSampledAt
      : prevState.prevAt;
  const prevTunSampledAt =
    typeof prevState.tunSampledAt === 'number' && prevState.tunSampledAt > 0
      ? prevState.tunSampledAt
      : prevState.prevAt;

  return {
    snapshot,
    nextState: {
      prevAt: now,
      browserTotals: browserCore.available
        ? { upload: browserCore.uploadTotal, download: browserCore.downloadTotal }
        : prevBrowserTotals,
      tunTotals: tunCore.available
        ? { upload: tunCore.uploadTotal, download: tunCore.downloadTotal }
        : prevTunTotals,
      connBytes: nextConnBytes,
      browserSampledAt: browserCore.available ? now : prevBrowserSampledAt,
      tunSampledAt: tunCore.available ? now : prevTunSampledAt,
    },
  };
}

interface ClashHttpResponse {
  statusCode: number;
  body: string;
}

function requestClashApi(
  endpoint: ClashApiEndpoint,
  method: 'GET' | 'PUT' | 'DELETE',
  pathname: string,
  options?: { body?: unknown; timeoutMs?: number }
): Promise<ClashHttpResponse | null> {
  const port = Number(endpoint.port);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return Promise.resolve(null);
  const timeoutMs =
    typeof options?.timeoutMs === 'number' && options.timeoutMs > 0
      ? options.timeoutMs
      : REQUEST_TIMEOUT_MS;
  const payload =
    options?.body !== undefined ? Buffer.from(JSON.stringify(options.body), 'utf8') : null;

  return new Promise((resolve) => {
    let settled = false;
    // `finish(null)` runs from the catch block below *before* the single timer
    // assignment when http.request throws, so hoisting the timer to `const`
    // would create a temporal-dead-zone ReferenceError on that path.
    // eslint-disable-next-line prefer-const
    let timer: NodeJS.Timeout | undefined;
    let request: http.ClientRequest | undefined;

    const finish = (value: ClashHttpResponse | null): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(value);
    };

    try {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${endpoint.secret ?? ''}`,
        Accept: 'application/json',
      };
      if (payload) {
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = String(payload.length);
      }
      request = http.request(
        {
          host: '127.0.0.1',
          port,
          path: pathname,
          method,
          timeout: timeoutMs,
          headers,
        },
        (response) => {
          const chunks: Buffer[] = [];
          response.on('data', (chunk: Buffer | string) => {
            chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
          });
          response.on('end', () => {
            finish({
              statusCode: response.statusCode ?? 0,
              body: Buffer.concat(chunks).toString('utf8'),
            });
          });
          response.on('error', () => finish(null));
        }
      );
    } catch {
      finish(null);
      return;
    }

    timer = setTimeout(() => {
      try {
        request?.destroy();
      } catch {
        // ignore
      }
      finish(null);
    }, timeoutMs);
    timer.unref?.();

    request.on('error', () => finish(null));
    request.on('timeout', () => {
      try {
        request?.destroy();
      } catch {
        // ignore
      }
      finish(null);
    });
    if (payload) request.write(payload);
    request.end();
  });
}

export interface BlindWindowSweepInspection {
  /** True once at least one non-loopback (TUN) connection carries a resolved process path/name. */
  processLookupReady: boolean;
  /** Active connection IDs opened during the startup blind window with empty process metadata. */
  emptyProcessConnectionIds: string[];
}

function isLoopbackSourceIp(ip: string): boolean {
  const clean = ip.trim().toLowerCase();
  return clean === '127.0.0.1' || clean === '::1' || clean.startsWith('127.');
}

function isMixedLoopbackConnection(metadata: RawClashConnectionMetadata): boolean {
  const src = stringOr(metadata.sourceIP);
  if (src && isLoopbackSourceIp(src)) return true;
  const inbound = stringOr(metadata.inbound);
  if (inbound && inbound.startsWith('in-adopt-')) return true;
  const connType = stringOr(metadata.type).toLowerCase();
  if (connType && (connType.startsWith('mixed') || connType.startsWith('http') || connType.startsWith('socks'))) {
    return true;
  }
  return false;
}

/**
 * Inspects live TUN `/connections` right after sing-box starts or reloads to
 * detect recovery from sing-box's Windows startup `isLocalSource` cache race
 * (where connections opened before `InterfaceFinder` refreshes with `172.19.0.1`
 * skip process lookup and stick to `route.final`).
 */
export function inspectTunBlindWindowConnections(
  connections: readonly RawClashConnection[] | null | undefined,
  options?: { startedAtMs?: number; maxWindowMs?: number }
): BlindWindowSweepInspection {
  if (!Array.isArray(connections) || connections.length === 0) {
    return { processLookupReady: false, emptyProcessConnectionIds: [] };
  }

  const startedAtMs = options?.startedAtMs;
  const maxWindowMs = options?.maxWindowMs ?? 35_000;
  let processLookupReady = false;
  const emptyProcessConnectionIds: string[] = [];

  for (const conn of connections) {
    if (!conn || typeof conn !== 'object') continue;
    const metadata = conn.metadata ?? {};
    if (isMixedLoopbackConnection(metadata)) continue;

    const processPath = stringOr(metadata.processPath);
    const processName = stringOr(metadata.process);
    if (processPath || processName) {
      processLookupReady = true;
      continue;
    }

    const id = stringOr(conn.id);
    if (!id) continue;

    if (typeof startedAtMs === 'number' && Number.isFinite(startedAtMs)) {
      const startStr = stringOr(conn.start);
      if (startStr) {
        const parsedStart = Date.parse(startStr);
        if (Number.isFinite(parsedStart)) {
          if (parsedStart < startedAtMs - 5_000 || parsedStart > startedAtMs + maxWindowMs) {
            continue;
          }
        }
      }
    }
    emptyProcessConnectionIds.push(id);
  }

  return { processLookupReady, emptyProcessConnectionIds };
}

export class ClashApiClient {
  rateState: TrafficRateState;

  constructor(rateState: TrafficRateState = createInitialTrafficRateState()) {
    this.rateState = rateState;
  }

  /**
   * Poll both cores concurrently and aggregate their connections. A missing or
   * unreachable core yields a snapshot with `available: false` instead of throwing.
   */
  async fetchSnapshot(
    endpoints: { browser: ClashApiEndpoint | null; tun: ClashApiEndpoint | null },
    rules: AppRouteRule[],
    nodes: ProxyNode[]
  ): Promise<TrafficSnapshot> {
    const [browserRaw, tunRaw] = await Promise.all([
      this.fetchConnections(endpoints.browser),
      this.fetchConnections(endpoints.tun),
    ]);

    const now = Date.now();
    const { snapshot, nextState } = aggregateTrafficSnapshot(
      browserRaw,
      tunRaw,
      this.rateState,
      now,
      rules,
      nodes
    );
    this.rateState = nextState;
    return snapshot;
  }

  /** `DELETE /connections` closes all connections; a connection id closes just one. */
  async closeConnection(endpoint: ClashApiEndpoint | null, connId?: string): Promise<void> {
    if (!endpoint) return;
    const pathname =
      typeof connId === 'string' && connId.length > 0
        ? `/connections/${encodeURIComponent(connId)}`
        : '/connections';
    await requestClashApi(endpoint, 'DELETE', pathname);
  }

  /** Reads `GET /proxies` to inspect live `auto-XX` active node and Clash API delays. */
  async fetchProxies(endpoint: ClashApiEndpoint | null): Promise<Record<string, RawClashProxy> | null> {
    if (!endpoint) return null;
    const response = await requestClashApi(endpoint, 'GET', '/proxies');
    if (!response || response.statusCode < 200 || response.statusCode >= 300) return null;
    try {
      const parsed = JSON.parse(response.body.trim()) as RawClashProxiesPayload;
      if (parsed && typeof parsed === 'object' && parsed.proxies && typeof parsed.proxies === 'object') {
        return parsed.proxies;
      }
      return null;
    } catch {
      return null;
    }
  }

  /** Switches a selector outbound (`PUT /proxies/:groupTag`) without restarting the core. */
  async selectProxy(
    endpoint: ClashApiEndpoint | null,
    groupTag: string,
    targetTag: string
  ): Promise<boolean> {
    if (!endpoint || !groupTag || !targetTag) return false;
    const response = await requestClashApi(
      endpoint,
      'PUT',
      `/proxies/${encodeURIComponent(groupTag)}`,
      { body: { name: targetTag } }
    );
    return Boolean(response && response.statusCode >= 200 && response.statusCode < 300);
  }

  /** Triggers an immediate urltest across all members of `groupTag` via Clash API. */
  async testGroupDelay(
    endpoint: ClashApiEndpoint | null,
    groupTag: string,
    url = 'http://cp.cloudflare.com/generate_204',
    timeoutMs = 5000
  ): Promise<Record<string, number> | null> {
    if (!endpoint || !groupTag) return null;
    const query = `url=${encodeURIComponent(url)}&timeout=${encodeURIComponent(String(timeoutMs))}`;
    const response = await requestClashApi(
      endpoint,
      'GET',
      `/group/${encodeURIComponent(groupTag)}/delay?${query}`,
      { timeoutMs: timeoutMs + 2500 }
    );
    if (!response || response.statusCode < 200 || response.statusCode >= 300) return null;
    try {
      const parsed = JSON.parse(response.body.trim()) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      return parsed as Record<string, number>;
    } catch {
      return null;
    }
  }

  /**
   * Selectively closes ONLY stale connections belonging to `groupTag` whose leaf
   * outbound is no longer `activeNodeTag` (e.g. long-lived HTTP/2 connections
   * still pinned to a 400ms+ evicted node). Direct connections, other groups,
   * and connections already on `activeNodeTag` are never touched.
   */
  async closeStaleGroupConnections(
    endpoint: ClashApiEndpoint | null,
    groupTag: string,
    activeNodeTag: string | null
  ): Promise<number> {
    if (!endpoint || !groupTag || !activeNodeTag) return 0;
    const payload = await this.fetchConnections(endpoint);
    if (!payload || !Array.isArray(payload.connections)) return 0;

    const staleIds: string[] = [];
    for (const conn of payload.connections) {
      if (!conn || typeof conn.id !== 'string' || !conn.id) continue;
      const chains = Array.isArray(conn.chains) ? conn.chains : [];
      if (!chains.includes(groupTag)) continue;
      const leafOutbound = stringOr(chains[0]);
      if (!leafOutbound || leafOutbound === 'direct' || leafOutbound === 'block' || leafOutbound === 'reject') {
        continue;
      }
      if (leafOutbound !== activeNodeTag) {
        staleIds.push(conn.id);
      }
    }

    if (staleIds.length === 0) return 0;
    await Promise.all(
      staleIds.map((id) => this.closeConnection(endpoint, id).catch(() => {}))
    );
    return staleIds.length;
  }

  /** Reads raw `/connections` entries for targeted lifecycle checks (e.g. startup blind-window sweep). */
  async fetchRawConnections(endpoint: ClashApiEndpoint | null): Promise<RawClashConnection[] | null> {
    const payload = await this.fetchConnections(endpoint);
    if (!payload || !Array.isArray(payload.connections)) return null;
    return payload.connections;
  }

  private async fetchConnections(
    endpoint: ClashApiEndpoint | null
  ): Promise<RawClashConnectionsPayload | null> {
    if (!endpoint) return null;

    const response = await requestClashApi(endpoint, 'GET', '/connections');
    if (!response) return null;
    if (response.statusCode < 200 || response.statusCode >= 300) return null;

    const text = response.body.trim();
    if (!text) return null;

    try {
      const parsed = JSON.parse(text) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      return parsed as RawClashConnectionsPayload;
    } catch {
      return null;
    }
  }
}

export default ClashApiClient;
