import type { AppRouteRule, ProxyNode, TunSettings } from '../../shared/types';
import { resolveTargetNode } from '../../shared/countryGroups';

/**
 * sing-box v1.14 configuration builder.
 *
 * Schema notes (v1.14):
 *  - DNS servers are typed objects: `{ tag, type: "local" }` / `{ tag, type: "udp", server, detour }`.
 *    The legacy `address` field is gone and MUST NOT be emitted.
 *  - Inbound `sniff` fields are gone; sniffing is a `route.rules` action: `{ "action": "sniff" }`.
 *  - `route.default_domain_resolver` must point at a DNS server tag.
 *  - Legacy `block` / `dns` outbound types are gone; reject via `{ "action": "reject" }` rules.
 */

export const LOCAL_DNS_TAG = 'local-dns';
export const DIRECT_OUTBOUND_TAG = 'direct';
export const TUN_INBOUND_TAG = 'tun-in';
export const TUN_INTERFACE_NAME = 'PrismXTUN';
export const TUN_GATEWAY_ADDRESS = '172.19.0.1/30';
export const TUN_MTU = 1500;
export const DEFAULT_TUN_STACK = 'gvisor' as const;

export type SingboxLogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';

export interface SingboxLogConfig {
  level: SingboxLogLevel;
  timestamp: boolean;
  [key: string]: unknown;
}

export interface DnsServerConfig {
  tag: string;
  type: string;
  server?: string;
  server_port?: number;
  detour?: string;
  [key: string]: unknown;
}

export interface DnsRuleConfig {
  server: string;
  [key: string]: unknown;
}

export interface DnsConfig {
  servers: DnsServerConfig[];
  rules?: DnsRuleConfig[];
  final?: string;
  [key: string]: unknown;
}

export interface InboundConfig {
  type: string;
  tag: string;
  listen?: string;
  listen_port?: number;
  interface_name?: string;
  address?: string[];
  mtu?: number;
  auto_route?: boolean;
  strict_route?: boolean;
  stack?: string;
  [key: string]: unknown;
}

export interface OutboundConfig {
  type: string;
  tag: string;
  [key: string]: unknown;
}

export interface RouteRuleConfig {
  action?: string;
  outbound?: string;
  inbound?: string[];
  protocol?: string | string[];
  ip_is_private?: boolean;
  [key: string]: unknown;
}

export interface RouteConfig {
  auto_detect_interface?: boolean;
  default_domain_resolver?: string;
  final: string;
  rules: RouteRuleConfig[];
  [key: string]: unknown;
}

export interface SingboxConfig {
  log: SingboxLogConfig;
  dns: DnsConfig;
  inbounds: InboundConfig[];
  endpoints?: OutboundConfig[];
  outbounds: OutboundConfig[];
  route: RouteConfig;
  [key: string]: unknown;
}

function buildLogConfig(level: SingboxLogLevel = 'info'): SingboxLogConfig {
  return { level, timestamp: true };
}

/** Clone a parsed outbound/endpoint and force the deterministic per-node tag. */
function toOutbound(node: ProxyNode): OutboundConfig {
  const outbound = (node.singboxOutbound ?? {}) as Record<string, unknown>;
  return { ...outbound, tag: `out-${node.id}` } as OutboundConfig;
}

function isEndpointNode(node: ProxyNode): boolean {
  return String(node.singboxOutbound?.type || '').toLowerCase() === 'wireguard';
}

function splitEndpointsAndOutbounds(nodes: ProxyNode[]): {
  endpoints: OutboundConfig[];
  outbounds: OutboundConfig[];
} {
  const endpoints: OutboundConfig[] = [];
  const outbounds: OutboundConfig[] = [{ type: 'direct', tag: DIRECT_OUTBOUND_TAG }];
  for (const node of nodes) {
    if (isEndpointNode(node)) {
      endpoints.push(toOutbound(node));
    } else {
      outbounds.push(toOutbound(node));
    }
  }
  return { endpoints, outbounds };
}

function targetNodeIdOf(rule: AppRouteRule): string {
  return typeof rule.targetNodeId === 'string' ? rule.targetNodeId : '';
}

/**
 * sing-box evaluates `route.rules` (and `dns.rules`) in order and stops at the
 * first match. A broad `process_name` rule therefore has to come *after* the
 * precise `process_path` rules, otherwise one "Antigravity.exe"-style rule
 * swallows every instance of an executable that exists in several install
 * locations (e.g. one copy per Windows user profile).
 */
function matchSpecificity(rule: AppRouteRule): number {
  return rule.matchType === 'process_path' ? 0 : 1;
}

function ruleMatch(rule: AppRouteRule): RouteRuleConfig {
  const raw = (rule.matchValue ?? '').trim();
  if (rule.matchType === 'process_name') {
    const lower = raw.toLowerCase();
    const values = lower && lower !== raw ? [raw, lower] : [raw];
    return { process_name: values };
  }
  // Windows paths are case-insensitive for the OS, but sing-box compares the
  // resolved image path literally (verified on 1.14.7: an upper-cased path never
  // matches). Emit a lower-cased alias so hand-typed paths keep working.
  const lowerPath = raw.toLowerCase();
  const pathValues = process.platform === 'win32' && lowerPath && lowerPath !== raw
    ? [raw, lowerPath]
    : [raw];
  return { [rule.matchType]: pathValues };
}

/**
 * Browser-core config: one `mixed` inbound per node, each pinned to its own outbound.
 * Browsers point their per-profile proxy at 127.0.0.1:<localPort> to get a stable per-tab IP.
 */
export function buildBrowserConfig(nodes: ProxyNode[]): SingboxConfig {
  const safeNodes = Array.isArray(nodes) ? nodes : [];

  const inbounds: InboundConfig[] = safeNodes.map((node) => ({
    type: 'mixed',
    tag: `in-${node.id}`,
    listen: '127.0.0.1',
    listen_port: node.localPort,
  }));

  const { endpoints, outbounds } = splitEndpointsAndOutbounds(safeNodes);

  const routeRules: RouteRuleConfig[] = [
    { action: 'sniff' },
    ...safeNodes.map((node) => ({
      inbound: [`in-${node.id}`],
      outbound: `out-${node.id}`,
    })),
  ];

  return {
    log: buildLogConfig(),
    dns: {
      servers: [{ tag: LOCAL_DNS_TAG, type: 'local' }],
      final: LOCAL_DNS_TAG,
    },
    inbounds,
    ...(endpoints.length > 0 ? { endpoints } : {}),
    outbounds,
    route: {
      default_domain_resolver: LOCAL_DNS_TAG,
      final: DIRECT_OUTBOUND_TAG,
      rules: routeRules,
    },
  };
}

/**
 * TUN config: transparent system-wide routing driven by per-application rules.
 * Only nodes that are actually referenced by an enabled rule (or by the default
 * outbound) are emitted, so the config stays small and `sing-box check` fast.
 */
export function buildTunConfig(
  nodes: ProxyNode[],
  rules: AppRouteRule[],
  tunSettings: TunSettings
): SingboxConfig {
  const safeNodes = Array.isArray(nodes) ? nodes : [];
  const safeRules = Array.isArray(rules) ? rules : [];
  // Precise per-install rules first (see `matchSpecificity`); Array#sort is stable,
  // so rules of the same kind keep the order the user configured them in.
  const enabledRules = safeRules
    .filter((rule) => rule && rule.enabled)
    .sort((a, b) => matchSpecificity(a) - matchSpecificity(b));

  const referenced: ProxyNode[] = [];
  const referencedIds = new Set<string>();
  const resolvedTargetIdMap = new Map<string, string>();
  const addReference = (targetId: string): void => {
    if (!targetId || targetId === DIRECT_OUTBOUND_TAG || targetId === 'block') return;
    if (resolvedTargetIdMap.has(targetId)) return;
    const node = resolveTargetNode(safeNodes, targetId);
    if (!node) return;
    resolvedTargetIdMap.set(targetId, node.id);
    if (!referencedIds.has(node.id)) {
      referencedIds.add(node.id);
      referenced.push(node);
    }
  };

  for (const rule of enabledRules) {
    addReference(targetNodeIdOf(rule));
  }

  const defaultOutbound = typeof tunSettings?.defaultOutbound === 'string'
    ? tunSettings.defaultOutbound
    : DIRECT_OUTBOUND_TAG;
  addReference(defaultOutbound);

  const defaultResolvedId = resolvedTargetIdMap.get(defaultOutbound);
  const defaultNode = defaultResolvedId
    ? referenced.find((node) => node.id === defaultResolvedId) ?? null
    : null;
  const strictRoute = Boolean(tunSettings?.strictRoute);
  const stack =
    tunSettings?.stack === 'system' || tunSettings?.stack === 'mixed' || tunSettings?.stack === 'gvisor'
      ? tunSettings.stack
      : DEFAULT_TUN_STACK;

  // --- inbounds --------------------------------------------------------------
  const inbounds: InboundConfig[] = [
    {
      type: 'tun',
      tag: TUN_INBOUND_TAG,
      interface_name: TUN_INTERFACE_NAME,
      address: [TUN_GATEWAY_ADDRESS],
      mtu: TUN_MTU,
      auto_route: true,
      strict_route: strictRoute,
      stack,
    },
  ];

  // --- endpoints & outbounds -------------------------------------------------
  const { endpoints, outbounds } = splitEndpointsAndOutbounds(referenced);

  // --- dns -------------------------------------------------------------------
  const dnsServers: DnsServerConfig[] = [{ tag: LOCAL_DNS_TAG, type: 'local' }];
  for (const node of referenced) {
    dnsServers.push({
      tag: `dns-${node.id}`,
      type: 'udp',
      server: '1.1.1.1',
      detour: `out-${node.id}`,
    });
  }

  const dnsRules: DnsRuleConfig[] = [
    // Prevent browser-core sing-box.exe DNS queries from looping back through a proxy outbound
    { process_name: ['sing-box.exe'], server: LOCAL_DNS_TAG },
  ];
  for (const rule of enabledRules) {
    const targetId = targetNodeIdOf(rule);
    if (targetId === DIRECT_OUTBOUND_TAG) {
      dnsRules.push({ ...ruleMatch(rule), server: LOCAL_DNS_TAG });
      continue;
    }
    const resolvedId = resolvedTargetIdMap.get(targetId);
    if (!resolvedId) continue;
    dnsRules.push({ ...ruleMatch(rule), server: `dns-${resolvedId}` });
  }

  const dns: DnsConfig = {
    servers: dnsServers,
    rules: dnsRules,
    final: defaultNode ? `dns-${defaultNode.id}` : LOCAL_DNS_TAG,
  };

  // --- route -----------------------------------------------------------------
  const routeRules: RouteRuleConfig[] = [
    { action: 'sniff' },
    { protocol: 'dns', action: 'hijack-dns' },
    { ip_is_private: true, outbound: DIRECT_OUTBOUND_TAG },
    // Prevent TUN from capturing the separate browser-core sing-box.exe process
    { process_name: ['sing-box.exe'], outbound: DIRECT_OUTBOUND_TAG },
  ];

  for (const rule of enabledRules) {
    const targetId = targetNodeIdOf(rule);
    const match = ruleMatch(rule);
    if (targetId === 'block') {
      routeRules.push({ ...match, action: 'reject' });
    } else if (targetId === DIRECT_OUTBOUND_TAG) {
      routeRules.push({ ...match, outbound: DIRECT_OUTBOUND_TAG });
    } else {
      const resolvedId = resolvedTargetIdMap.get(targetId);
      if (resolvedId) {
        routeRules.push({ ...match, outbound: `out-${resolvedId}` });
      }
    }
  }

  return {
    // The TUN log is written to disk by the elevated helper and every re-captured
    // connection used to emit several lines at `info` (a busy browser core can
    // produce tens of MB per hour), so keep the file at `warn`.
    log: buildLogConfig('warn'),
    dns,
    inbounds,
    ...(endpoints.length > 0 ? { endpoints } : {}),
    outbounds,
    route: {
      auto_detect_interface: true,
      default_domain_resolver: LOCAL_DNS_TAG,
      final: defaultNode ? `out-${defaultNode.id}` : DIRECT_OUTBOUND_TAG,
      rules: routeRules,
    },
  };
}

/** Pretty JSON for the TUN config preview panel. */
export function stringifySingboxConfig(config: SingboxConfig): string {
  return JSON.stringify(config, null, 2);
}
