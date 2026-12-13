import type { ProxyAsset, ProxyNode, SingboxOutbound } from '../../shared/types';
import {
  applyAssetSession,
  assetRuntimeNodeId,
  isAssetUsable,
} from '../../shared/proxyAsset';
import { allocateLocalPort, parseProxyInput } from '../parsers/proxyParser';

/**
 * Materializes user-owned proxy assets into disposable `ProxyNode`s.
 *
 * Assets keep a stable id (`asset_<id>`) and a stable loopback inbound port, so
 * tabs, environments, app rules and TUN rules can reference them exactly like any
 * other node — while the underlying asset survives subscription refreshes.
 */

export const ASSET_NODE_ID_PREFIX = 'asset_';

/** Cache of parsed raw URIs (ss/vmess/...): the full parser runs once per URI+session. */
const outboundCache = new Map<string, SingboxOutbound | null>();

function buildDirectOutbound(asset: ProxyAsset): SingboxOutbound {
  const credentials = applyAssetSession({
    username: asset.username,
    password: asset.password,
    sessionTemplate: asset.sessionTemplate,
    sessionId: asset.sessionId,
  });
  const common = {
    server: asset.server,
    server_port: asset.port,
    ...(credentials.username ? { username: credentials.username } : {}),
    ...(credentials.password ? { password: credentials.password } : {}),
  };
  if (asset.protocol === 'http') {
    return { type: 'http', ...common };
  }
  return { type: 'socks', version: '5', ...common };
}

function buildOutbound(asset: ProxyAsset): SingboxOutbound | null {
  if (asset.protocol === 'socks' || asset.protocol === 'http') {
    return buildDirectOutbound(asset);
  }
  if (!asset.rawUri) return null;
  const cacheKey = `${asset.rawUri}|${asset.sessionId ?? ''}`;
  if (outboundCache.has(cacheKey)) {
    return outboundCache.get(cacheKey) ?? null;
  }
  let outbound: SingboxOutbound | null = null;
  try {
    const parsed = parseProxyInput(asset.rawUri);
    outbound = parsed.nodes[0]?.singboxOutbound ?? null;
  } catch {
    outbound = null;
  }
  if (outboundCache.size > 2000) outboundCache.clear();
  outboundCache.set(cacheKey, outbound);
  return outbound;
}

/** Builds the runtime node for one asset; `null` when it is paused / expired / broken. */
export function materializeAssetNode(asset: ProxyAsset, localPort: number): ProxyNode | null {
  if (!isAssetUsable(asset)) return null;
  const outbound = buildOutbound(asset);
  if (!outbound) return null;
  const health = asset.health ?? {};
  const geoHealth = health as typeof health & {
    exitTimezone?: string;
    exitLat?: number;
    exitLon?: number;
  };
  return {
    id: assetRuntimeNodeId(asset.id),
    name: asset.name,
    protocol:
      asset.protocol === 'socks'
        ? 'socks'
        : asset.protocol === 'http'
          ? 'http'
          : asset.protocol,
    server: asset.server,
    port: asset.port,
    ...(asset.rawUri ? { rawUri: asset.rawUri } : {}),
    singboxOutbound: outbound,
    localPort,
    ...(typeof health.latencyMs === 'number' ? { latencyMs: health.latencyMs } : {}),
    ...(health.exitIp ? { exitIp: health.exitIp } : {}),
    ...(health.exitLocation ? { exitLocation: health.exitLocation } : {}),
    ...(typeof geoHealth.exitTimezone === 'string' && geoHealth.exitTimezone
      ? { exitTimezone: geoHealth.exitTimezone }
      : {}),
    ...(typeof geoHealth.exitLat === 'number' && Number.isFinite(geoHealth.exitLat)
      ? { exitLat: geoHealth.exitLat }
      : {}),
    ...(typeof geoHealth.exitLon === 'number' && Number.isFinite(geoHealth.exitLon)
      ? { exitLon: geoHealth.exitLon }
      : {}),
    ...(typeof health.lastCheckedAt === 'number' ? { lastTestedAt: health.lastCheckedAt } : {}),
    ...(health.lastError ? { testError: health.lastError } : {}),
    createdAt: asset.createdAt,
  };
}

export interface AssetNodeBuildResult {
  nodes: ProxyNode[];
  /** Ports (re)assigned to assets; persist these on the asset records. */
  portAssignments: Array<{ id: string; localPort: number }>;
}

/**
 * Builds runtime nodes for every usable asset, allocating a loopback port per
 * asset (kept stable across restarts by persisting it on the asset).
 */
export function buildAssetNodes(
  assets: ProxyAsset[],
  existingNodes: ProxyNode[],
): AssetNodeBuildResult {
  // Ports already owned by real nodes must win over an asset's remembered
  // port: keeping both would make sing-box fail to bind one of the inbounds.
  const existingPortSet = new Set<number>();
  for (const node of existingNodes) {
    if (Number.isInteger(node.localPort) && node.localPort > 0) {
      existingPortSet.add(node.localPort);
    }
  }

  const usedPorts = new Set<number>(existingPortSet);
  for (const asset of assets) {
    if (typeof asset.localPort === 'number' && asset.localPort > 0) {
      usedPorts.add(asset.localPort);
    }
  }
  const claimedPorts = new Set<number>(existingPortSet);

  const nodes: ProxyNode[] = [];
  const portAssignments: Array<{ id: string; localPort: number }> = [];

  for (const asset of assets) {
    if (!isAssetUsable(asset)) continue;
    const declaredPort =
      typeof asset.localPort === 'number' && asset.localPort > 0 ? asset.localPort : 0;
    let port = declaredPort && !claimedPorts.has(declaredPort) ? declaredPort : 0;
    if (!port) {
      try {
        port = allocateLocalPort(usedPorts);
      } catch {
        continue;
      }
      portAssignments.push({ id: asset.id, localPort: port });
    }
    claimedPorts.add(port);
    const node = materializeAssetNode(asset, port);
    if (node) nodes.push(node);
  }

  return { nodes, portAssignments };
}

/** True when a runtime node id belongs to a proxy asset. */
export function isAssetNodeId(nodeId: string | undefined | null): boolean {
  return typeof nodeId === 'string' && nodeId.startsWith(ASSET_NODE_ID_PREFIX);
}

/** Keeps only real (store-persisted) nodes — asset nodes must never be persisted as nodes. */
export function stripAssetNodes(nodes: ProxyNode[]): ProxyNode[] {
  return (Array.isArray(nodes) ? nodes : []).filter((node) => !isAssetNodeId(node.id));
}
