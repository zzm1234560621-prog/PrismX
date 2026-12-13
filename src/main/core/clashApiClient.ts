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
} from '../../shared/types';
import { matchRuleToProcess } from './configBuilder';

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
    const processName = stringOr(metadata.process);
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
  method: 'GET' | 'DELETE',
  pathname: string
): Promise<ClashHttpResponse | null> {
  const port = Number(endpoint.port);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return Promise.resolve(null);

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
      request = http.request(
        {
          host: '127.0.0.1',
          port,
          path: pathname,
          method,
          timeout: REQUEST_TIMEOUT_MS,
          headers: {
            Authorization: `Bearer ${endpoint.secret ?? ''}`,
            Accept: 'application/json',
          },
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
    }, REQUEST_TIMEOUT_MS);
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
    request.end();
  });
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
