import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { dialog, ipcMain, net } from 'electron';
import { resolveTargetNode } from '../../shared/countryGroups';
import { assetRuntimeNodeId, buildExtractedAssetPatch, isAssetUsable, makeAssetSessionId, parseAssetImport, selectAssetsDueForRotation, shouldExpireAsset, shouldRotateAfterFailures } from '../../shared/proxyAsset';
import {
  extractSubscriptionHeaders,
  extractUserInfoFromNodeRemarks,
  extractUserInfoFromRawBody,
  mergeSubscriptionUserInfo,
  parseCurlResponseWithHeaders,
  type SubscriptionResponseMetadata,
} from '../../shared/subscriptionInfo';
import { decideTunRestoreOnLaunch } from '../../shared/tunRestore';
import type { AssetAuditAction, ProxyAsset, ProxyNode, Subscription, SubscriptionRefreshNotice, SystemProxyStatus, TunDiagnostics, TunSettings } from '../../shared/types';
import type { MainCtx } from './context';
import { buildAssetNodes, isAssetNodeId } from '../core/assetNodes';
import { ClashApiClient, buildCountryGroupStatuses } from '../core/clashApiClient';
import { AUTO_URLTEST_SUFFIX, computeBrowserAutoGroupsSignature } from '../core/configBuilder';
import { CountryAutoGuard } from '../core/countryAutoGuard';
import { CountryHealthMonitor, computeResolvedTunSignature } from '../core/countryHealthMonitor';
import { lookupNodeExitIp, measureNodeDownloadSpeed, testProxyNode, testProxyNodes } from '../core/nodeTester';
import { detectRivalProxyClients, detectVirtualAdapters, type SingboxManager } from '../core/singboxManager';
import { SubscriptionAutoRefresher, computeSubscriptionNodeDiff } from '../core/subscriptionRefresher';
import { clearProxyEnvVars, disableSystemProxy, extractLoopbackProxyPorts, getSystemProxyStatus, restoreSystemProxy } from '../core/systemProxy';
import { parseProxyInput } from '../parsers/proxyParser';
import { waitForPhysicalNetwork } from '../system/netProbe';

let mainCtx: MainCtx;

const pendingExitLookups = new Map<string, Promise<ProxyNode | null>>();
let lastStoreNodes: ProxyNode[] | null = null;
let lastAssets: ProxyAsset[] | null = null;
let lastAssetNodes: ProxyNode[] = [];
let lastResult: ProxyNode[] | null = null;
let activeTestAbort: AbortController | null = null;
let clashApiClient: ClashApiClient | null = null;
let countryAutoGuard: CountryAutoGuard | null = null;
let assetRotationTimer: NodeJS.Timeout | null = null;
let autoRotationInFlight = false;
let startupHealthTimer: NodeJS.Timeout | null = null;
let pendingBrowserCoreStart: Promise<void> | null = null;
let browserCoreIdleTimer: NodeJS.Timeout | null = null;
let browserCoreQuickIdleTimer: NodeJS.Timeout | null = null;
let lastBrowserCoreActivityAt = 0;

export async function lookupNodeExitIpDeduped(mainCtx: MainCtx, nodeId: string): Promise<ProxyNode | null> {
  const existingTask = pendingExitLookups.get(nodeId);
  if (existingTask) return existingTask;

  const task = (async () => {
    const nodes = getRuntimeNodes(mainCtx);
    const target = nodes.find((n) => n.id === nodeId);
    if (!target) return null;
    if (nodes.length > 0) {
      await ensureBrowserCoreRunning(mainCtx).catch(() => {});
    }
    const updated = await lookupNodeExitIp(target, 3500);
    if (updated.exitIp) {
      const prevTimezone = target.exitTimezone;
      const asset = findAssetByRuntimeId(mainCtx, nodeId);
      if (asset) {
        touchAsset(mainCtx, asset.id, { health: applyNodeHealthToAsset(asset, updated).health });
      } else {
        const merged = mainCtx.store.getNodes().map((n) => (n.id === nodeId ? { ...n, ...updated } : n));
        mainCtx.store.setNodes(merged, true);
      }
      mainCtx.broadcastState();
      if (updated.exitTimezone && updated.exitTimezone !== prevTimezone) {
        for (const ctx of mainCtx.windows.values()) {
          if (!ctx.win.isDestroyed()) {
            void ctx.tabManager.refreshLocaleAlignment().catch(() => {});
          }
        }
      }
    }
    return updated;
  })().finally(() => {
    pendingExitLookups.delete(nodeId);
  });

  pendingExitLookups.set(nodeId, task);
  return task;
}

export function handleSingboxLogForAutoGuard(source: string, message: string): void {
  countryAutoGuard?.handleCoreLog(source, message);
}

export async function triggerBrowserCountryFailover(countryCode: string): Promise<boolean> {
  if (!countryAutoGuard) return false;
  const outcome = await countryAutoGuard.handleCountryTabFailure(countryCode).catch(() => null);
  return Boolean(outcome?.tested && (outcome.switched || outcome.closedConnections > 0));
}

export function stopCountryAutoGuard(): void {
  countryAutoGuard?.stop();
  countryAutoGuard = null;
}

export function initHealthMonitor(mainCtx: MainCtx): void {
  mainCtx.healthMonitor?.stop();
  countryAutoGuard?.stop();
  if (startupHealthTimer) {
    clearTimeout(startupHealthTimer);
    startupHealthTimer = null;
  }

  if (!clashApiClient) {
    clashApiClient = new ClashApiClient();
  }

  mainCtx.healthMonitor = new CountryHealthMonitor({
    getNodes: () => getRuntimeNodes(mainCtx),
    mergeNodes: (updatedById) => {
      updateAssetsFromNodeMap(mainCtx, updatedById);
      const merged = mainCtx.store.getNodes().map((n) => updatedById.get(n.id) ?? n);
      mainCtx.store.setNodes(merged, true);
      return getRuntimeNodes(mainCtx);
    },
    getActiveTargets: () => {
      const tabNodeIds: string[] = [];
      for (const ctx of mainCtx.windows.values()) {
        for (const tab of ctx.tabManager.getTabsState().tabs) {
          tabNodeIds.push(tab.nodeId);
        }
      }
      return {
        tabNodeIds,
        appRules: mainCtx.store.getAppRules(),
        defaultOutbound: mainCtx.store.getTunSettings().defaultOutbound,
      };
    },
    isBrowserCoreRunning: () => mainCtx.singbox.getStatus().browserCoreRunning,
    ensureProbeReady: async () => {
      if (getRuntimeNodes(mainCtx).length === 0) return false;
      try {
        await ensureBrowserCoreRunning(mainCtx);
        // Let the existing idle monitor stop browser-core again once probing finishes.
        scheduleBrowserCoreIdleCheck(mainCtx);
        return mainCtx.singbox.getStatus().browserCoreRunning;
      } catch {
        return false;
      }
    },
    isManualTestRunning: () => activeTestAbort !== null,
    probeNode: (node) => testProxyNode(node, { timeoutMs: 4500, lookupExitIp: false }),
    lookupExitIp: (nodeId) => lookupNodeExitIpDeduped(mainCtx, nodeId),
    onNodesUpdated: async ({ tunTargetChanged, browserAutoChanged }) => {
      if (browserAutoChanged && mainCtx.singbox.getStatus().browserCoreRunning) {
        await startBrowserCoreSafely(mainCtx).catch(() => {});
      }
      for (const ctx of mainCtx.windows.values()) {
        await ctx.tabManager.refreshProxiesForNodes();
      }
      if (tunTargetChanged && mainCtx.singbox.getStatus().tunRunning) {
        await mainCtx.singbox
          .reloadTun(getRuntimeNodes(mainCtx), mainCtx.store.getAppRules(), mainCtx.store.getTunSettings())
          .catch(() => {});
      }
      mainCtx.broadcastState();
    },
    onLog: (message) => mainCtx.appendAppLog('info', message),
  });

  countryAutoGuard = new CountryAutoGuard({
    api: clashApiClient,
    getEndpoints: () => mainCtx.singbox.getClashApiEndpoints(),
    getNodes: () => getRuntimeNodes(mainCtx),
    isManualTestRunning: () => activeTestAbort !== null,
    onLiveDelaysSynced: (updatedById) => {
      if (updatedById.size === 0) return;
      updateAssetsFromNodeMap(mainCtx, updatedById);
      const merged = mainCtx.store.getNodes().map((n) => updatedById.get(n.id) ?? n);
      mainCtx.store.setNodes(merged, true);
      mainCtx.broadcastState();
    },
    onPoolDegraded: async (countryCode) => {
      await mainCtx.healthMonitor?.checkNow('failover', countryCode).catch(() => {});
    },
    onLog: (message) => mainCtx.appendAppLog('info', message),
  });
  countryAutoGuard.start();

  const intervalMinutes = mainCtx.store.getTunSettings().autoHealthCheckMinutes ?? 5;
  mainCtx.healthMonitor.start(intervalMinutes);
  startupHealthTimer = setTimeout(() => {
    startupHealthTimer = null;
    void mainCtx.healthMonitor?.checkNow('startup').catch(() => {});
  }, 3000);
  startupHealthTimer.unref?.();
}

/** Stable identity used to match a refreshed subscription node with its previous copy. */
function subscriptionNodeKey(node: ProxyNode): string {
  return `${node.protocol}|${node.server}|${node.port}|${node.name}`;
}

/**
 * Keeps the identity (`id`/`localPort`) and probe history of a previously
 * imported node, so a subscription refresh never breaks the tabs, profiles and
 * app rules that are bound to a node id, and never wipes speed-test records.
 */
function mergeRefreshedNode(next: ProxyNode, prev: ProxyNode): ProxyNode {
  const merged: ProxyNode = { ...next, id: prev.id, localPort: prev.localPort };
  if (prev.latencyMs !== undefined) merged.latencyMs = prev.latencyMs;
  if (prev.ewmaLatencyMs !== undefined) merged.ewmaLatencyMs = prev.ewmaLatencyMs;
  if (prev.speedMbps !== undefined) merged.speedMbps = prev.speedMbps;
  if (prev.exitIp !== undefined) merged.exitIp = prev.exitIp;
  if (prev.exitLocation !== undefined) merged.exitLocation = prev.exitLocation;
  if (prev.exitTimezone !== undefined) merged.exitTimezone = prev.exitTimezone;
  if (prev.exitLat !== undefined) merged.exitLat = prev.exitLat;
  if (prev.exitLon !== undefined) merged.exitLon = prev.exitLon;
  if (prev.lastTestedAt !== undefined) merged.lastTestedAt = prev.lastTestedAt;
  if (prev.testError !== undefined) merged.testError = prev.testError;
  if (prev.probeSuccessCount !== undefined) merged.probeSuccessCount = prev.probeSuccessCount;
  if (prev.probeTotalCount !== undefined) merged.probeTotalCount = prev.probeTotalCount;
  if (prev.consecutiveFailures !== undefined) merged.consecutiveFailures = prev.consecutiveFailures;
  return merged;
}

async function refreshSingleSubscription(mainCtx: MainCtx,
  subId: string,
  auto: boolean
): Promise<{
  subscription: Subscription;
  added: number;
  errors: string[];
  notice: SubscriptionRefreshNotice;
}> {
  const subs = mainCtx.store.getSubscriptions();
  const sub = subs.find((s) => s.id === subId);
  if (!sub) {
    throw new Error('订阅不存在');
  }

  const allNodes = mainCtx.store.getNodes();
  const prevSubNodes = allNodes.filter((n) => n.subscriptionId === subId);
  const keptNodes = allNodes.filter((n) => n.subscriptionId !== subId);

  try {
    const fetched = await fetchSubscription(sub.url);
    // Reserve the ports already taken by the other subscriptions' nodes and by
    // the materialized proxy assets, so a refresh can never hand a subscription
    // node a loopback port that an asset inbound is already listening on.
    const usedPorts = new Set<number>();
    for (const node of keptNodes) usedPorts.add(node.localPort);
    for (const asset of mainCtx.store.getProxyAssets()) {
      if (typeof asset.localPort === 'number') usedPorts.add(asset.localPort);
    }
    const parsed = parseProxyInput(fetched.body, usedPorts, subId);
    const now = Date.now();
    const diff = computeSubscriptionNodeDiff(prevSubNodes, parsed.nodes);
    const remarkInfo = mergeSubscriptionUserInfo(
      extractUserInfoFromNodeRemarks(parsed.nodes.map((n) => n.name)),
      extractUserInfoFromRawBody(fetched.body),
    );
    const mergedUserInfo = mergeSubscriptionUserInfo(fetched.userInfo, remarkInfo);

    // Align the refreshed nodes with their previous copies by stable key, using
    // a per-key queue so duplicate keys still pair up one-to-one in order.
    const prevByKey = new Map<string, ProxyNode[]>();
    for (const node of prevSubNodes) {
      const key = subscriptionNodeKey(node);
      const queue = prevByKey.get(key);
      if (queue) queue.push(node);
      else prevByKey.set(key, [node]);
    }
    let routingChanged = false;
    const mergedSubNodes = parsed.nodes.map((node) => {
      const prev = prevByKey.get(subscriptionNodeKey(node))?.shift();
      if (!prev) {
        // No previous copy to inherit identity from: this node is new to the
        // runtime config even if the multiset diff called it unchanged.
        routingChanged = true;
        return node;
      }
      const merged = mergeRefreshedNode(node, prev);
      if (
        merged.localPort !== prev.localPort ||
        JSON.stringify(merged.singboxOutbound ?? null) !==
          JSON.stringify(prev.singboxOutbound ?? null)
      ) {
        routingChanged = true;
      }
      return merged;
    });

    const updatedSub: Subscription = {
      ...sub,
      updatedAt: now,
      nodeCount: parsed.nodes.length,
      lastError: parsed.nodes.length === 0 && parsed.errors.length > 0 ? parsed.errors[0] : undefined,
      lastDiff: { ...diff, at: now },
      userInfo: mergedUserInfo,
      webPageUrl: fetched.webPageUrl ?? sub.webPageUrl,
      updateIntervalHours: fetched.updateIntervalHours ?? sub.updateIntervalHours,
    };

    mainCtx.store.setSubscriptions(mainCtx.store.getSubscriptions().map((s) => (s.id === subId ? updatedSub : s)));
    mainCtx.store.setNodes([...keptNodes, ...mergedSubNodes]);

    // A refresh that yields the same node set with the same outbound config and
    // loopback ports is metadata-only: restarting the browser core (and reloading
    // TUN) would only kill every live connection for nothing.
    const noRoutingChange = diff.added === 0 && diff.removed === 0 && !routingChanged;
    if (noRoutingChange) {
      mainCtx.broadcastState();
    } else {
      await syncBrowserCoreAndTabs(mainCtx);
    }

    const notice: SubscriptionRefreshNotice = {
      subId: updatedSub.id,
      subName: updatedSub.name,
      total: parsed.nodes.length,
      added: diff.added,
      removed: diff.removed,
      unchanged: diff.unchanged,
      error: updatedSub.lastError,
      auto,
      timestamp: now,
    };
    mainCtx.appendAppLog(
      'info',
      `${auto ? '[自动刷新]' : '[订阅刷新]'} ${updatedSub.name}：共 ${parsed.nodes.length} 个节点（新增 +${diff.added}，移除 -${diff.removed}）`
    );
    mainCtx.sendToAllWindows('events:subscriptionRefreshed', notice);

    return { subscription: updatedSub, added: parsed.nodes.length, errors: parsed.errors, notice };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const now = Date.now();
    const updatedSub: Subscription = { ...sub, lastError: msg };
    mainCtx.store.setSubscriptions(mainCtx.store.getSubscriptions().map((s) => (s.id === subId ? updatedSub : s)));
    mainCtx.broadcastState();

    const notice: SubscriptionRefreshNotice = {
      subId: updatedSub.id,
      subName: updatedSub.name,
      total: prevSubNodes.length,
      added: 0,
      removed: 0,
      unchanged: prevSubNodes.length,
      error: msg,
      auto,
      timestamp: now,
    };
    mainCtx.appendAppLog('warn', `${auto ? '[自动刷新失败]' : '[订阅刷新失败]'} ${updatedSub.name}: ${msg}`);
    mainCtx.sendToAllWindows('events:subscriptionRefreshed', notice);

    return { subscription: updatedSub, added: 0, errors: [msg], notice };
  }
}

export function initSubscriptionAutoRefresher(mainCtx: MainCtx): void {
  mainCtx.subAutoRefresher?.stop();
  mainCtx.subAutoRefresher = new SubscriptionAutoRefresher({
    getIntervalMinutes: () => mainCtx.store.getBrowserSettings().subscriptionAutoRefreshMinutes ?? 0,
    getSubscriptions: () => mainCtx.store.getSubscriptions(),
    refreshOne: async (subId, auto) => {
      await refreshSingleSubscription(mainCtx, subId, auto);
    },
    onError: (err) => {
      mainCtx.appendAppLog('warn', `订阅定时刷新异常: ${err instanceof Error ? err.message : String(err)}`);
    },
  });
  mainCtx.subAutoRefresher.start();
}

interface FetchedSubscription extends SubscriptionResponseMetadata {
  body: string;
}

function fetchViaCurl(url: string): Promise<FetchedSubscription> {
  const curlBin = process.platform === 'win32' ? 'curl.exe' : 'curl';
  return new Promise((resolve, reject) => {
    execFile(
      curlBin,
      ['-fsSLi', '--max-time', '20', '-A', 'clash-verge/v1.7.7', url],
      { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(stderr?.trim() || err.message));
          return;
        }
        const parsed = parseCurlResponseWithHeaders(stdout);
        const meta = extractSubscriptionHeaders((name) => parsed.headers[name.toLowerCase()]);
        resolve({ body: parsed.body, ...meta });
      }
    );
  });
}

async function probeClashHeaders(url: string): Promise<SubscriptionResponseMetadata> {
  try {
    const res = await net.fetch(url, {
      method: 'GET',
      headers: {
        'User-Agent': 'clash-verge/v2.2.3',
        Accept: '*/*',
      },
      signal: AbortSignal.timeout(5000),
    });
    const meta = res.ok ? extractSubscriptionHeaders((name) => res.headers.get(name)) : {};
    await res.body?.cancel().catch(() => {});
    return meta;
  } catch {
    return {};
  }
}

async function fetchSubscription(url: string): Promise<FetchedSubscription> {
  try {
    const res = await net.fetch(url, {
      headers: {
        'User-Agent': 'clash-verge/v1.7.7 sing-box PrismX/1.0',
        Accept: '*/*',
      },
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} ${res.statusText}`);
    }
    let meta = extractSubscriptionHeaders((name) => res.headers.get(name));
    const body = await res.text();
    // Some panels only attach Clash `Subscription-Userinfo` when the User-Agent
    // does not contain `sing-box`, and many reject `HEAD` with 405. Probe once
    // with a pure Clash Verge UA and cancel the body immediately after headers.
    if (!meta.userInfo) {
      const clashMeta = await probeClashHeaders(url);
      meta = {
        userInfo: clashMeta.userInfo ?? meta.userInfo,
        suggestedName: meta.suggestedName ?? clashMeta.suggestedName,
        webPageUrl: meta.webPageUrl ?? clashMeta.webPageUrl,
        updateIntervalHours: meta.updateIntervalHours ?? clashMeta.updateIntervalHours,
      };
    }
    return { body, ...meta };
  } catch (netErr) {
    try {
      return await fetchViaCurl(url);
    } catch {
      throw netErr;
    }
  }
}

async function fetchSubscriptionPayload(url: string): Promise<string> {
  const fetched = await fetchSubscription(url);
  return fetched.body;
}

function isLikelySubscriptionUrl(line: string): boolean {
  if (!/^https?:\/\//i.test(line)) return false;
  try {
    const u = new URL(line);
    if (u.username || u.password) return false;
    if (u.port && u.pathname === '/' && !u.search) return false;
    if (u.search.length > 1) return true;
    if (u.pathname.length > 1) return true;
    return /sub|subscribe|subscription|clash|v2ray|api/i.test(line);
  } catch {
    return false;
  }
}

async function syncBrowserCoreAndTabs(mainCtx: MainCtx): Promise<void> {
  const nodes = getRuntimeNodes(mainCtx);
  const needsBrowserCore =
    mainCtx.singbox.getStatus().browserCoreRunning || hasAnyAwakeProxyTab(mainCtx);
  if (needsBrowserCore) {
    await startBrowserCoreSafely(mainCtx);
  }
  for (const ctx of mainCtx.windows.values()) {
    await ctx.tabManager.refreshProxiesForNodes();
  }
  if (mainCtx.singbox.getStatus().tunRunning) {
    await mainCtx.singbox.reloadTun(nodes, mainCtx.store.getAppRules(), mainCtx.store.getTunSettings());
  }
  mainCtx.broadcastState();
}

/**
 * Nodes visible to the routing layer: subscription nodes plus every *usable*
 * proxy asset, materialized as `asset_<id>` runtime nodes.
 */
export function getRuntimeNodes(mainCtx: MainCtx): ProxyNode[] {
  if (!mainCtx.store) return [];
  const storeNodes = mainCtx.store.getNodes();
  const assets = mainCtx.store.getProxyAssets();
  if (assets.length === 0) {
    invalidateRuntimeNodes();
    return storeNodes;
  }
  // The store replaces these arrays on every mutation, so identity comparison is
  // an O(1) "nothing changed" check (a signature string grew with node count and
  // was rebuilt on every single call).
  if (storeNodes === lastStoreNodes && assets === lastAssets && lastResult) {
    return lastResult;
  }

  const { nodes, portAssignments } = buildAssetNodes(assets, storeNodes);
  let currentAssets = assets;
  if (portAssignments.length > 0) {
    const ports = new Map(portAssignments.map((item) => [item.id, item.localPort]));
    currentAssets = mainCtx.store.setProxyAssets(
      assets.map((asset) =>
        ports.has(asset.id) ? { ...asset, localPort: ports.get(asset.id)! } : asset,
      ),
      false,
    );
    mainCtx.store.schedulePersist(800);
  }
  lastStoreNodes = storeNodes;
  lastAssets = currentAssets;
  lastAssetNodes = nodes;
  lastResult = [...storeNodes, ...lastAssetNodes];
  return lastResult;
}

/** Looks up an asset by its runtime node id (`asset_<id>`). */
export function findAssetByRuntimeId(mainCtx: MainCtx, nodeId: string | undefined | null): ProxyAsset | undefined {
  if (!nodeId || !isAssetNodeId(nodeId)) return undefined;
  const assetId = nodeId.slice('asset_'.length);
  return mainCtx.store.getProxyAssets().find((asset) => asset.id === assetId);
}

function invalidateRuntimeNodes(): void {
  lastStoreNodes = null;
  lastAssets = null;
  lastAssetNodes = [];
  lastResult = null;
}

/** Counts open tabs (across windows) bound to a given node/asset id. */
function countTabsForNodeId(mainCtx: MainCtx, nodeId: string): number {
  let count = 0;
  for (const ctx of mainCtx.windows.values()) {
    if (ctx.win.isDestroyed()) continue;
    for (const tab of ctx.tabManager.getTabsState().tabs) {
      if (tab.nodeId === nodeId) count += 1;
    }
  }
  return count;
}

/** Throws when an asset has reached its configured concurrency limit. */
export function assertAssetConcurrency(mainCtx: MainCtx, nodeId: string | undefined): void {
  const asset = findAssetByRuntimeId(mainCtx, nodeId);
  if (!asset || !asset.maxConcurrency) return;
  const used = countTabsForNodeId(mainCtx, nodeId!);
  if (used >= asset.maxConcurrency) {
    throw new Error(
      `代理资产「${asset.name}」已达到并发上限 ${asset.maxConcurrency}（当前 ${used} 个标签页），请先关闭部分标签页或调高上限`,
    );
  }
}

export function touchAsset(mainCtx: MainCtx, assetId: string, patch: Partial<ProxyAsset>): ProxyAsset | undefined {
  const assets = mainCtx.store.getProxyAssets();
  let updated: ProxyAsset | undefined;
  const next = assets.map((asset) => {
    if (asset.id !== assetId) return asset;
    updated = { ...asset, ...patch, updatedAt: Date.now() };
    return updated;
  });
  if (updated) {
    mainCtx.store.setProxyAssets(next, true);
    invalidateRuntimeNodes();
    mainCtx.broadcastState();
  }
  return updated;
}

/** Folds probe results from a materialized node back into its asset health record. */
function applyNodeHealthToAsset(asset: ProxyAsset, node: ProxyNode): ProxyAsset {
  const failed = Boolean(node.testError);
  const failures = failed ? (asset.health?.consecutiveFailures ?? 0) + 1 : 0;
  const health = {
    ...(asset.health ?? {}),
    ...(typeof node.latencyMs === 'number' ? { latencyMs: node.latencyMs } : {}),
    ...(node.exitIp ? { exitIp: node.exitIp } : {}),
    ...(node.exitLocation ? { exitLocation: node.exitLocation } : {}),
    ...(typeof node.lastTestedAt === 'number' ? { lastCheckedAt: node.lastTestedAt } : {}),
    ...(failed && node.testError ? { lastError: node.testError } : { lastError: undefined }),
    consecutiveFailures: failures,
  } as ProxyAsset['health'];
  if (health && !failed) delete (health as { lastError?: string }).lastError;

  const nextStatus: ProxyAsset['status'] =
    failures >= 3 && asset.status === 'active'
      ? 'dead'
      : !failed && asset.status === 'dead'
        ? 'active'
        : asset.status;

  return {
    ...asset,
    ...(health ? { health } : {}),
    status: nextStatus,
    updatedAt: Date.now(),
  };
}

/** Applies materialized-node results (test-all / health monitor) back onto assets. */
function updateAssetsFromNodeMap(mainCtx: MainCtx, nodeMap: Map<string, ProxyNode>): void {
  const assets = mainCtx.store.getProxyAssets();
  if (assets.length === 0) return;
  let changed = false;
  const next = assets.map((asset) => {
    const node = nodeMap.get(assetRuntimeNodeId(asset.id));
    if (!node) return asset;
    changed = true;
    return applyNodeHealthToAsset(asset, node);
  });
  if (changed) {
    mainCtx.store.setProxyAssets(next, false);
    invalidateRuntimeNodes();
  }
}

/** Appends a proxy-asset audit entry (also broadcasts so the UI updates live). */
export function recordAssetAudit(mainCtx: MainCtx,
  asset: Pick<ProxyAsset, 'id' | 'name'>,
  action: AssetAuditAction,
  extra: {
    ok?: boolean;
    profileId?: string;
    profileName?: string;
    tabId?: string;
    detail?: string;
    /** Skip the state broadcast (batch callers broadcast once themselves). */
    silent?: boolean;
  } = {},
): void {
  try {
    mainCtx.store.appendAssetAudit({
      at: Date.now(),
      assetId: asset.id,
      assetName: asset.name,
      action,
      ok: extra.ok !== false,
      ...(extra.profileId ? { profileId: extra.profileId } : {}),
      ...(extra.profileName ? { profileName: extra.profileName } : {}),
      ...(extra.tabId ? { tabId: extra.tabId } : {}),
      ...(extra.detail ? { detail: extra.detail.slice(0, 300) } : {}),
    });
    if (!extra.silent) mainCtx.broadcastState();
  } catch {
    // Audit must never break the operation it describes.
  }
}

/**
 * Rotates one asset (manual / scheduled / failure-driven) and records an audit
 * entry. Does NOT restart the core — callers batch that via
 * {@link rotateAssetsAndRestart}.
 */
async function rotateAssetInternal(mainCtx: MainCtx,
  assetId: string,
  reason: 'manual' | 'auto' | 'failure',
): Promise<ProxyAsset> {
  const asset = mainCtx.store.getProxyAssets().find((item) => item.id === assetId);
  if (!asset) throw new Error('未找到该代理资产');
  const auditAction: AssetAuditAction =
    reason === 'manual' ? 'rotate' : reason === 'auto' ? 'auto-rotate' : 'failure-rotate';

  try {
    if (asset.extractUrl) {
      const payload = await fetchSubscriptionPayload(asset.extractUrl);
      const parsed = parseAssetImport(payload, { defaultProtocol: 'socks' });
      const fresh = parsed.assets[0];
      if (!fresh) {
        throw new Error(`提取链接未返回可用代理：${parsed.errors[0] ?? '格式无法识别'}`);
      }
      const updated = touchAsset(mainCtx, asset.id, {
        // Credentials are replaced wholesale: an extract URL may switch the same asset
        // between credential auth and IP-whitelist mode, and stale user:pass would then
        // be sent to a proxy that no longer accepts it.
        ...buildExtractedAssetPatch(fresh),
        sessionSeq: (asset.sessionSeq ?? 0) + 1,
        sessionId: makeAssetSessionId((asset.sessionSeq ?? 0) + 1),
        status: 'active',
        lastRotatedAt: Date.now(),
      });
      recordAssetAudit(mainCtx, updated ?? asset, auditAction, {
        ok: true,
        detail: `提取链接换新 IP → ${fresh.server}:${fresh.port}`,
      });
      mainCtx.appendAppLog('info', `代理资产「${asset.name}」已从提取链接换新 IP (${fresh.server}:${fresh.port})`);
      return updated ?? asset;
    }

    if (!asset.sessionTemplate) {
      throw new Error(
        '该资产没有配置粘性会话模板或供应商提取链接，无法自动换 IP；请先在资产设置里填写',
      );
    }
    const seq = (asset.sessionSeq ?? 0) + 1;
    const sid = makeAssetSessionId(seq);
    const updated = touchAsset(mainCtx, asset.id, {
      sessionId: sid,
      sessionSeq: seq,
      lastRotatedAt: Date.now(),
    });
    recordAssetAudit(mainCtx, updated ?? asset, auditAction, { ok: true, detail: `粘性会话 → sid=${sid}` });
    mainCtx.appendAppLog('info', `代理资产「${asset.name}」已切换粘性会话 (sid=${sid})`);
    return updated ?? asset;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    recordAssetAudit(mainCtx, asset, 'rotate-failed', { ok: false, detail: message });
    throw error;
  }
}

/** Rotates a batch of assets, then restarts the browser core once. */
async function rotateAssetsAndRestart(mainCtx: MainCtx,
  assetIds: string[],
  reason: 'manual' | 'auto' | 'failure',
): Promise<ProxyAsset[]> {
  const rotated: ProxyAsset[] = [];
  for (const assetId of assetIds) {
    try {
      rotated.push(await rotateAssetInternal(mainCtx, assetId, reason));
    } catch {
      // Individual failures are already audited; keep the batch going.
    }
  }
  if (rotated.length > 0) {
    invalidateRuntimeNodes();
    await syncBrowserCoreAndTabs(mainCtx);
  }
  return rotated;
}

/**
 * Marks expired assets so they disappear from the routing layer and raise an
 * audit entry. Runs at startup and once a minute alongside the rotation sweep.
 */
export function expireAssets(mainCtx: MainCtx, now = Date.now()): number {
  const assets = mainCtx.store.getProxyAssets();
  let changed = 0;
  const next = assets.map((asset) => {
    if (!shouldExpireAsset(asset, now)) return asset;
    changed += 1;
    recordAssetAudit(mainCtx, asset, 'expire', {
      silent: true,
      detail: typeof asset.expiresAt === 'number'
        ? `到期时间 ${new Date(asset.expiresAt).toISOString().slice(0, 10)}`
        : undefined,
    });
    return { ...asset, status: 'expired' as const, updatedAt: now };
  });
  if (changed > 0) {
    mainCtx.store.setProxyAssets(next, false);
    invalidateRuntimeNodes();
    mainCtx.store.schedulePersist(500);
    mainCtx.broadcastState();
    mainCtx.appendAppLog('warn', `有 ${changed} 个代理资产已到期，已自动停用（续费后请手动启用）`);
  }
  return changed;
}

/** Failure-driven rotation, throttled by the cooldown in `shouldRotateAfterFailures`. */
function maybeRotateAfterFailure(mainCtx: MainCtx, asset: ProxyAsset): void {
  if (!shouldRotateAfterFailures(asset)) return;
  void rotateAssetsAndRestart(mainCtx, [asset.id], 'failure').catch(() => {});
}

async function runAssetAutoRotation(mainCtx: MainCtx): Promise<void> {
  if (autoRotationInFlight || mainCtx.isShuttingDown || !mainCtx.store) return;
  expireAssets(mainCtx);
  const due = selectAssetsDueForRotation(mainCtx.store.getProxyAssets());
  if (due.length === 0) return;
  autoRotationInFlight = true;
  try {
    const rotated = await rotateAssetsAndRestart(mainCtx, 
      due.slice(0, 5).map((asset) => asset.id),
      'auto',
    );
    if (rotated.length > 0) {
      mainCtx.appendAppLog('info', `已自动轮换 ${rotated.length} 个代理资产的粘性会话`);
    }
  } catch (error) {
    mainCtx.appendAppLog(
      'warn',
      `自动轮换代理资产失败: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    autoRotationInFlight = false;
  }
}

export function startAssetAutoRotation(mainCtx: MainCtx): void {
  stopAssetAutoRotation();
  assetRotationTimer = setInterval(() => {
    void runAssetAutoRotation(mainCtx);
  }, 60_000);
  assetRotationTimer.unref?.();
}

export function stopAssetAutoRotation(): void {
  if (assetRotationTimer) {
    clearInterval(assetRotationTimer);
    assetRotationTimer = null;
  }
}

function hasAnyAwakeProxyTab(mainCtx: MainCtx): boolean {
  for (const ctx of mainCtx.windows.values()) {
    if (!ctx.win.isDestroyed() && ctx.tabManager.hasAwakeProxyTabs()) {
      return true;
    }
  }
  return false;
}

export function stopBrowserCoreIdleMonitor(): void {
  if (browserCoreIdleTimer) {
    clearInterval(browserCoreIdleTimer);
    browserCoreIdleTimer = null;
  }
  if (browserCoreQuickIdleTimer) {
    clearTimeout(browserCoreQuickIdleTimer);
    browserCoreQuickIdleTimer = null;
  }
}

async function evaluateBrowserCoreIdleStop(mainCtx: MainCtx): Promise<void> {
  if (mainCtx.isShuttingDown || mainCtx.isSmokeTest || Boolean(mainCtx.capturePreviewDir)) return;
  if (!mainCtx.singbox?.getStatus().browserCoreRunning) return;

  const recentAgentCutoff = Date.now() - 120_000;
  const hasRecentAgent = Boolean(
    mainCtx.agentServer
      ?.getConnectedAgents()
      .some((agent) => agent.lastSeenAt >= recentAgentCutoff),
  );
  if (
    pendingBrowserCoreStart !== null ||
    activeTestAbort !== null ||
    pendingExitLookups.size > 0 ||
    hasRecentAgent ||
    hasAnyAwakeProxyTab(mainCtx)
  ) {
    lastBrowserCoreActivityAt = Date.now();
    return;
  }

  // When zero UI windows remain open (tray-only TUN mode), release browser-core
  // quickly (~30s) so only the main tray process + tun-core remain in memory.
  const idleLimitMs =
    mainCtx.windows.size === 0
      ? 30_000
      : mainCtx.getPerformanceProfile().browserCoreIdleStopMs;
  if (Date.now() - lastBrowserCoreActivityAt < idleLimitMs) return;

  try {
    await mainCtx.singbox.stopBrowserCore();
    mainCtx.appendAppLog(
      'info',
      '浏览器代理内核闲置已自动休眠释放内存（打开代理标签或测速时将按需秒级唤醒）',
    );
    mainCtx.broadcastState();
  } catch {
    // Non-fatal: next sweep will retry if still idle.
  }
}

function ensureBrowserCoreIdleMonitor(mainCtx: MainCtx): void {
  if (browserCoreIdleTimer || mainCtx.isSmokeTest || Boolean(mainCtx.capturePreviewDir)) return;
  browserCoreIdleTimer = setInterval(() => {
    void evaluateBrowserCoreIdleStop(mainCtx);
  }, 60_000);
  browserCoreIdleTimer.unref?.();
}

export function scheduleBrowserCoreIdleCheck(mainCtx: MainCtx, delayMs = 35_000): void {
  if (mainCtx.isShuttingDown || mainCtx.isSmokeTest || Boolean(mainCtx.capturePreviewDir)) return;
  if (!mainCtx.singbox?.getStatus().browserCoreRunning) return;
  if (browserCoreQuickIdleTimer) {
    clearTimeout(browserCoreQuickIdleTimer);
  }
  browserCoreQuickIdleTimer = setTimeout(() => {
    browserCoreQuickIdleTimer = null;
    void evaluateBrowserCoreIdleStop(mainCtx);
  }, Math.max(5_000, delayMs));
  browserCoreQuickIdleTimer.unref?.();
}

/**
 * Lazily starts `browser-core` only when a browser proxy tab, exit-IP lookup,
 * or node speed test actually needs it; deduplicates concurrent callers.
 */
export async function ensureBrowserCoreRunning(mainCtx: MainCtx): Promise<void> {
  lastBrowserCoreActivityAt = Date.now();
  ensureBrowserCoreIdleMonitor(mainCtx);
  if (mainCtx.singbox.getStatus().browserCoreRunning) return;
  if (getRuntimeNodes(mainCtx).length === 0) return;
  if (pendingBrowserCoreStart) {
    await pendingBrowserCoreStart;
    lastBrowserCoreActivityAt = Date.now();
    return;
  }
  const task = startBrowserCoreSafely(mainCtx).finally(() => {
    if (pendingBrowserCoreStart === task) {
      pendingBrowserCoreStart = null;
    }
    lastBrowserCoreActivityAt = Date.now();
  });
  pendingBrowserCoreStart = task;
  await task;
}

/** Starts the browser core with a free-port pre-flight check. */
export async function startBrowserCoreSafely(mainCtx: MainCtx): Promise<void> {
  lastBrowserCoreActivityAt = Date.now();
  ensureBrowserCoreIdleMonitor(mainCtx);
  const prepared = await mainCtx.singbox.ensureBindableNodePorts(getRuntimeNodes(mainCtx));
  if (prepared.changed > 0) {
    const byId = new Map(prepared.nodes.map((node) => [node.id, node]));
    mainCtx.store.setNodes(
      mainCtx.store.getNodes().map((node) => {
        const fixed = byId.get(node.id);
        return fixed && fixed.localPort !== node.localPort
          ? { ...node, localPort: fixed.localPort }
          : node;
      }),
      false,
    );
    mainCtx.store.setProxyAssets(
      mainCtx.store.getProxyAssets().map((asset) => {
        const fixed = byId.get(assetRuntimeNodeId(asset.id));
        return fixed && fixed.localPort !== asset.localPort
          ? { ...asset, localPort: fixed.localPort, updatedAt: Date.now() }
          : asset;
      }),
      false,
    );
    mainCtx.store.schedulePersist(500);
    invalidateRuntimeNodes();
  }
  await mainCtx.singbox.startBrowserCore(prepared.nodes);
  mainCtx.broadcastState();
}

async function collectAdoptableProxyPorts(mainCtx: MainCtx,
  sysProxyBefore?: SystemProxyStatus | null,
): Promise<number[]> {
  const sysProxy = sysProxyBefore ?? (await getSystemProxyStatus().catch(() => null));
  const ai = mainCtx.store.getAiSettings();
  return extractLoopbackProxyPorts(
    [sysProxy?.server, ...(sysProxy?.envProxies ?? []).map((entry) => entry.value)],
    [ai.apiPort, ai.cdpPort],
  );
}

export async function startTunRouting(mainCtx: MainCtx): Promise<ReturnType<SingboxManager['getStatus']>> {
  const sysProxyBefore = await getSystemProxyStatus().catch(() => null);
  let pausedSystemProxy = false;
  if (sysProxyBefore?.enabled) {
    try {
      await disableSystemProxy();
      pausedSystemProxy = true;
      mainCtx.appendAppLog(
        'info',
        `开启 TUN 前已自动暂停系统代理 (${sysProxyBefore.server || 'System Proxy'})，停止 TUN 后将自动恢复`,
      );
    } catch (err) {
      mainCtx.appendAppLog(
        'warn',
        `尝试暂停系统代理失败: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const adoptCandidatePorts = await collectAdoptableProxyPorts(mainCtx, sysProxyBefore);
  const settings = mainCtx.store.setTunSettings({ enabled: true });
  try {
    const runtimeNodes = getRuntimeNodes(mainCtx);
    const appRules = mainCtx.store.getAppRules();
    const status = await mainCtx.singbox.startTun(runtimeNodes, appRules, settings, {
      adoptCandidatePorts,
    });
    mainCtx.healthMonitor?.syncTunState(runtimeNodes, appRules, settings.defaultOutbound);
    mainCtx.broadcastState();
    if (mainCtx.healthMonitor) {
      void mainCtx.healthMonitor.checkNow('tun-start').catch(() => {});
    }
    return status;
  } catch (err) {
    mainCtx.store.setTunSettings({ enabled: false });
    if (pausedSystemProxy) {
      await restoreSystemProxy().catch(() => {});
    }
    mainCtx.broadcastState();
    throw err;
  }
}

export async function stopTunRouting(mainCtx: MainCtx): Promise<ReturnType<SingboxManager['getStatus']>> {
  mainCtx.store.setTunSettings({ enabled: false });
  const status = await mainCtx.singbox.stopTun();
  await restoreSystemProxy().catch(() => {});
  mainCtx.broadcastState();
  return status;
}

export function initClashApiClient(): void {
  clashApiClient = new ClashApiClient();
}

/** TunSettings fields that change the generated TUN config (and need a reload). */
const TUN_CONFIG_KEYS = [
  'defaultOutbound',
  'strictRoute',
  'stack',
  'dnsMode',
  'mtu',
  'ipv4OnlyDns',
  'blockQuicOnProxy',
  'bypassCn',
  'localDnsForCn',
  'adoptProxyPorts',
] as const satisfies ReadonlyArray<keyof TunSettings>;

/**
 * Drops every tracked connection in both cores.
 *
 * Modern Standby freezes sockets without telling the application: after a
 * resume the OS keeps them half-open, the remote peer is long gone, and each
 * one only fails when its own handshake timeout expires -- the TUN log shows
 * connections dying at 5m43s after a wake. Apps that hold long-lived sessions
 * (WeChat is the worst offender) then sit at "current network unavailable" even
 * though the machine is perfectly online.
 *
 * Closing the tracked connections gives those stacks a clean close event, so
 * they reconnect immediately instead of hanging for minutes.
 */
export async function flushCoreConnections(): Promise<void> {
  const client = clashApiClient;
  if (!client || !mainCtx) return;
  const endpoints = mainCtx.singbox.getClashApiEndpoints();
  await Promise.all([
    client.closeConnection(endpoints.browser).catch(() => {}),
    client.closeConnection(endpoints.tun).catch(() => {}),
  ]);
}

/** How long after a wake to wait for the physical NIC before rebuilding anyway. */
const RESUME_NETWORK_WAIT_MS = 10_000;

/** One HEAD to baidu: the signal a user actually judges "the network is back" by. */
async function probeBaiduOnce(timeoutMs: number): Promise<boolean> {
  try {
    const res = await fetch('https://www.baidu.com', {
      method: 'HEAD',
      signal: AbortSignal.timeout(timeoutMs),
    });
    return res.status > 0;
  } catch {
    // Transport failure (DNS, TCP, TLS, TUN black-hole): not reachable yet.
    return false;
  }
}

/** Polls baidu until it answers (or `timeoutMs` runs out) and reports how long it took. */
export async function waitForBaiduReachable(
  timeoutMs = 6_000
): Promise<{ ok: boolean; ms: number }> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (await probeBaiduOnce(1_200)) return { ok: true, ms: Date.now() - startedAt };
    await new Promise<void>((resolve) => setTimeout(resolve, 250));
  }
  return { ok: false, ms: Date.now() - startedAt };
}

function describeNetworkReadiness(readiness: {
  reason: string;
  gateway?: string;
  gateways: string[];
}): string {
  if (readiness.reason === 'gateway-unreachable') {
    const targets = readiness.gateways.length > 0 ? readiness.gateways.join(', ') : '(未知)';
    return `默认网关 ${targets} 无应答`;
  }
  if (readiness.reason === 'no-ipv4') return '物理网卡还没有 IPv4 地址';
  if (readiness.reason === 'no-gateway') return '读取不到默认网关';
  if (readiness.reason === 'ping-unavailable') return '系统缺少 ping，无法探测网关';
  return readiness.gateway ? `网关 ${readiness.gateway} 可达` : '就绪';
}

/**
 * Restores the tunnel after Modern Standby.
 *
 * Flushing connections alone is not enough: when the machine sleeps the Wi-Fi
 * adapter drops its address, and on resume sing-box's `auto_detect_interface`
 * stays bound to an interface that no longer holds the old address. Every TUN
 * dial then fails until it re-detects on its own, which took ~40s on a real
 * machine -- long enough that WeChat has already given up.
 *
 * Order matters:
 *
 * 1. Wait until the physical NIC can actually reach its default gateway. A
 *    non-link-local address is NOT proof of connectivity: Modern Standby hands
 *    the stale lease back first, so the old check declared "network ready"
 *    while nothing was routable and restarted the core against a dead link.
 * 2. Drop the connections the freeze left half-open.
 * 3. Force a core restart so `auto_detect_interface` rebinds to the adapter's
 *    new address (`force` bypasses the "config unchanged" optimisation, because
 *    the config is fine and the process state is what is stale).
 * 4. Poll baidu and log the whole timeline, so "how long until the network is
 *    really back" is measurable instead of anecdotal. If the first poll fails,
 *    rebuild once more: the adapter may have flapped again right after the
 *    restart.
 */
export async function recoverTunAfterResume(): Promise<void> {
  if (!mainCtx) return;
  const ctx = mainCtx;
  const startedAt = Date.now();

  // Nothing to rebuild when the tunnel is off; still drop the sockets the sleep
  // froze, because the browser core can be holding them just the same.
  if (!ctx.singbox.getStatus().tunRunning) {
    await flushCoreConnections().catch(() => {});
    ctx.appendAppLog('info', '唤醒恢复：TUN 未运行，仅清理了挂起连接');
    return;
  }

  const network = await waitForPhysicalNetwork({
    timeoutMs: RESUME_NETWORK_WAIT_MS,
    intervalMs: 250,
  });
  const networkMs = Date.now() - startedAt;
  if (!network.ready) {
    ctx.appendAppLog(
      'warn',
      `唤醒恢复：等待物理网络 ${(networkMs / 1000).toFixed(1)}s 仍未就绪（${describeNetworkReadiness(network)}），仍重建 TUN`,
    );
  }

  await flushCoreConnections().catch(() => {});

  let reloadMs = 0;
  try {
    const reloadStarted = Date.now();
    await ctx.singbox.reloadTun(
      getRuntimeNodes(ctx),
      ctx.store.getAppRules(),
      ctx.store.getTunSettings(),
      { force: true },
    );
    reloadMs = Date.now() - reloadStarted;
  } catch (err) {
    ctx.appendAppLog(
      'warn',
      `唤醒恢复：重建 TUN 失败：${err instanceof Error ? err.message : String(err)}`,
    );
    return;
  }

  let probe = await waitForBaiduReachable(6_000);
  let retried = false;
  if (!probe.ok) {
    retried = true;
    await ctx.singbox
      .reloadTun(getRuntimeNodes(ctx), ctx.store.getAppRules(), ctx.store.getTunSettings(), {
        force: true,
      })
      .catch(() => {});
    probe = await waitForBaiduReachable(6_000);
  }

  const totalMs = Date.now() - startedAt;
  const summary =
    `唤醒恢复：物理网络 ${(networkMs / 1000).toFixed(1)}s，TUN 重建 ${(reloadMs / 1000).toFixed(1)}s，` +
    `baidu ${probe.ok ? `可达 ${probe.ms}ms` : `${probe.ms}ms 内不可达`}，合计 ${(totalMs / 1000).toFixed(1)}s` +
    (retried ? '（重建重试 1 次）' : '');
  ctx.appendAppLog(probe.ok ? 'info' : 'warn', summary);
}

/**
 * Re-applies the TUN state the user left behind.
 *
 * A failure keeps `enabled` set so the next launch tries again, but it does not
 * flip the UI into an error state the user did not ask for.
 */
export async function restoreTunAfterLaunch(mainCtx: MainCtx): Promise<boolean> {
  const settings = mainCtx.store.getTunSettings();
  const decision = decideTunRestoreOnLaunch({
    enabled: settings.enabled,
    restoreOnLaunch: settings.restoreOnLaunch,
    tunRunning: mainCtx.singbox.getStatus().tunRunning,
    nodeCount: getRuntimeNodes(mainCtx).length,
  });

  if (decision === 'disabled-by-setting') {
    mainCtx.appendAppLog(
      'info',
      '上次退出时 TUN 处于开启状态，但「启动时自动恢复」已关闭，本次不自动开启',
    );
    return false;
  }
  if (decision === 'no-nodes') {
    mainCtx.appendAppLog('info', '上次退出时 TUN 处于开启状态，但当前没有可用节点，跳过自动恢复');
    return false;
  }
  if (decision !== 'restore') return false;

  mainCtx.appendAppLog('info', '正在按上次退出时的状态自动恢复 TUN 分流…');
  // Wait for a working physical path first. Starting the tunnel while the
  // adapter still holds its stale lease binds sing-box to an interface that is
  // about to be re-addressed, and every request after launch times out until it
  // re-detects -- which is what "刚开机那几分钟特别卡" looks like. The same probe
  // the wake recovery uses answers this; on a machine with no default route it
  // gives up after a few seconds instead of stalling the launch.
  const network = await waitForPhysicalNetwork({ timeoutMs: 15_000, intervalMs: 300 });
  if (!network.ready) {
    mainCtx.appendAppLog(
      'warn',
      `启动恢复 TUN：物理网络暂未就绪（${describeNetworkReadiness(network)}），仍继续启动`,
    );
  }
  const startedAt = Date.now();
  try {
    const status = await startTunRouting(mainCtx);
    const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
    if (status.tunRunning) {
      mainCtx.appendAppLog('info', `TUN 分流已按上次状态自动恢复（${elapsed}s）`);
      return true;
    }
    mainCtx.appendAppLog(
      'warn',
      `TUN 自动恢复未生效（${elapsed}s）：${status.tunError || '内核未进入运行状态'}`,
    );
    mainCtx.store.setTunSettings({ enabled: true });
    return false;
  } catch (err) {
    // Keep the remembered state: the user asked for it, and the next launch
    // (after fixing the cause) should still bring the tunnel back.
    mainCtx.store.setTunSettings({ enabled: true });
    mainCtx.appendAppLog(
      'warn',
      `TUN 自动恢复失败：${err instanceof Error ? err.message : String(err)}（可在「软件分流」里手动开启）`,
    );
    return false;
  }
}

export function clearStartupHealthTimer(): void {
  if (startupHealthTimer) {
    clearTimeout(startupHealthTimer);
    startupHealthTimer = null;
  }
}

/** ProxyAsset fields that change the generated routing config (thus need a core resync). */
const ASSET_ROUTING_FIELDS = [
  'status',
  'sessionTemplate',
  'sessionId',
  'server',
  'port',
  'username',
  'password',
  'rawUri',
  'region',
] as const satisfies ReadonlyArray<keyof ProxyAsset>;

export function registerRouterIpc(ctx: MainCtx): void {
  mainCtx = ctx;
  // ----- Proxy assets ------------------------------------------------------
  ipcMain.handle(
    'assets:import',
    async (
      _event,
      input: {
        text: string;
        defaultProtocol?: 'socks' | 'http';
        namePrefix?: string;
        region?: string;
        stickyMinutes?: number;
        sessionTemplate?: string;
        maxConcurrency?: number;
        extractUrl?: string;
      }
    ): Promise<{ added: number; skipped: number; errors: string[] }> => {
      const parsed = parseAssetImport(String(input?.text ?? ''), {
        defaultProtocol: input?.defaultProtocol,
        namePrefix: input?.namePrefix,
      });
      if (parsed.assets.length === 0) {
        return {
          added: 0,
          skipped: 0,
          errors: parsed.errors.length > 0 ? parsed.errors : ['没有解析到可导入的代理'],
        };
      }
      const existing = mainCtx.store.getProxyAssets();
      const seen = new Set(
        existing.map((asset) => `${asset.server}:${asset.port}:${asset.username ?? ''}`),
      );
      const now = Date.now();
      const created: ProxyAsset[] = [];
      let skipped = 0;

      for (const draft of parsed.assets) {
        const key = `${draft.server}:${draft.port}:${draft.username ?? ''}`;
        if (seen.has(key)) {
          skipped += 1;
          continue;
        }
        seen.add(key);
        created.push({
          id: `pa_${crypto.randomBytes(6).toString('hex')}`,
          name: draft.name,
          protocol: draft.protocol,
          server: draft.server,
          port: draft.port,
          ...(draft.username ? { username: draft.username } : {}),
          ...(draft.password ? { password: draft.password } : {}),
          ...(draft.rawUri ? { rawUri: draft.rawUri } : {}),
          ...(input?.sessionTemplate
            ? {
                sessionTemplate: input.sessionTemplate.trim().slice(0, 512),
                sessionId: makeAssetSessionId(1),
                sessionSeq: 1,
              }
            : {}),
          ...(typeof input?.region === 'string' && /^[A-Za-z]{2}$/.test(input.region.trim())
            ? { region: input.region.trim().toUpperCase() }
            : {}),
          ...(typeof input?.stickyMinutes === 'number' && input.stickyMinutes > 0
            ? { stickyMinutes: Math.round(input.stickyMinutes) }
            : {}),
          ...(typeof input?.maxConcurrency === 'number' && input.maxConcurrency > 0
            ? { maxConcurrency: Math.min(64, Math.round(input.maxConcurrency)) }
            : {}),
          ...(typeof input?.extractUrl === 'string' && /^https?:\/\//i.test(input.extractUrl.trim())
            ? { extractUrl: input.extractUrl.trim().slice(0, 2048) }
            : {}),
          status: 'active',
          createdAt: now,
        });
        if (created.length >= 2000) break;
      }

      if (created.length > 0) {
        mainCtx.store.setProxyAssets([...existing, ...created], true);
        invalidateRuntimeNodes();
        if (mainCtx.singbox.getStatus().browserCoreRunning) {
          await syncBrowserCoreAndTabs(mainCtx);
        } else {
          mainCtx.broadcastState();
        }
        for (const asset of created.slice(0, 30)) {
          recordAssetAudit(mainCtx, asset, 'create', {
            silent: true,
            detail: `${asset.server}:${asset.port}`,
          });
        }
        mainCtx.broadcastState();
        mainCtx.appendAppLog('info', `已导入 ${created.length} 个代理资产`);
      } else {
        mainCtx.broadcastState();
      }
      return { added: created.length, skipped, errors: parsed.errors };
    }
  );

  ipcMain.handle('assets:update', (_event, incoming: ProxyAsset) => {
    const assets = mainCtx.store.getProxyAssets();
    const current = assets.find((asset) => asset.id === incoming?.id);
    if (!current) throw new Error('未找到该代理资产');
    const text = (value: unknown, fallback: string): string =>
      typeof value === 'string' && value.trim() ? value.trim() : fallback;
    let nextExtractPatch: { extractUrl?: string } = {};
    if (typeof incoming.extractUrl === 'string') {
      const cleaned = incoming.extractUrl.trim().slice(0, 2048);
      if (cleaned && !/^https?:\/\//i.test(cleaned)) {
        throw new Error('提取链接必须以 http:// 或 https:// 开头');
      }
      nextExtractPatch = { extractUrl: cleaned || undefined };
    }
    const next: ProxyAsset = {
      ...current,
      name: text(incoming.name, current.name).slice(0, 120),
      ...(typeof incoming.sessionTemplate === 'string'
        ? { sessionTemplate: incoming.sessionTemplate.trim().slice(0, 512) || undefined }
        : {}),
      ...nextExtractPatch,
      ...(typeof incoming.maxConcurrency === 'number' && incoming.maxConcurrency > 0
        ? { maxConcurrency: Math.min(64, Math.round(incoming.maxConcurrency)) }
        : {}),
      ...(typeof incoming.stickyMinutes === 'number' && incoming.stickyMinutes > 0
        ? { stickyMinutes: Math.min(24 * 60, Math.round(incoming.stickyMinutes)) }
        : {}),
      ...(typeof incoming.region === 'string' && /^[A-Za-z]{2}$/.test(incoming.region.trim())
        ? { region: incoming.region.trim().toUpperCase() }
        : {}),
      ...(typeof incoming.expiresAt === 'number' && incoming.expiresAt > 0
        ? { expiresAt: incoming.expiresAt }
        : {}),
      ...(typeof incoming.costLabel === 'string'
        ? { costLabel: incoming.costLabel.trim().slice(0, 80) || undefined }
        : {}),
      ...(typeof incoming.note === 'string'
        ? { note: incoming.note.trim().slice(0, 400) || undefined }
        : {}),
      ...(incoming.status === 'active' ||
      incoming.status === 'paused' ||
      incoming.status === 'dead' ||
      incoming.status === 'expired'
        ? { status: incoming.status }
        : {}),
      updatedAt: Date.now(),
    };
    mainCtx.store.setProxyAssets(assets.map((asset) => (asset.id === next.id ? next : asset)), true);
    if (current.status !== next.status) {
      if (next.status === 'paused') recordAssetAudit(mainCtx, next, 'pause');
      else if (next.status === 'active') recordAssetAudit(mainCtx, next, 'resume');
    }
    invalidateRuntimeNodes();
    // Cosmetic edits (name/note/cost/limits/extract URL/expiry) do not alter the
    // routing config: don't restart the core or reload TUN just for those.
    const routingChanged = ASSET_ROUTING_FIELDS.some((key) => current[key] !== next[key]);
    if (!routingChanged) {
      mainCtx.broadcastState();
    } else if (mainCtx.singbox.getStatus().browserCoreRunning) {
      void syncBrowserCoreAndTabs(mainCtx).catch(() => {});
    } else {
      mainCtx.broadcastState();
    }
    return next;
  });

  ipcMain.handle('assets:delete', async (_event, assetId: string) => {
    const assets = mainCtx.store.getProxyAssets();
    const next = assets.filter((asset) => asset.id !== assetId);
    if (next.length === assets.length) return;
    const removedAsset = assets.find((asset) => asset.id === assetId);
    mainCtx.store.setProxyAssets(next, true);
    if (removedAsset) recordAssetAudit(mainCtx, removedAsset, 'delete', { detail: '资产已删除' });
    invalidateRuntimeNodes();
    const nodeId = assetRuntimeNodeId(assetId);
    for (const ctx of mainCtx.windows.values()) {
      for (const tab of ctx.tabManager.getTabsState().tabs) {
        if (tab.nodeId === nodeId) {
          await ctx.tabManager.setTabNode(tab.id, 'direct', false);
        }
      }
    }
    if (mainCtx.singbox.getStatus().browserCoreRunning) {
      await syncBrowserCoreAndTabs(mainCtx);
    } else {
      mainCtx.broadcastState();
    }
  });

  ipcMain.handle('assets:test', async (_event, assetId: string) => {
    const asset = mainCtx.store.getProxyAssets().find((item) => item.id === assetId);
    if (!asset) throw new Error('未找到该代理资产');
    invalidateRuntimeNodes();
    const nodes = getRuntimeNodes(mainCtx);
    const target = nodes.find((node) => node.id === assetRuntimeNodeId(asset.id));
    if (!target) {
      throw new Error(
        isAssetUsable(asset) ? '该资产当前不可用（节点配置无效）' : '该资产已暂停或过期，无法测试',
      );
    }
    await ensureBrowserCoreRunning(mainCtx);
    const updated = await testProxyNode(target);
    const next = applyNodeHealthToAsset(asset, updated);
    mainCtx.store.setProxyAssets(
      mainCtx.store.getProxyAssets().map((item) => (item.id === asset.id ? next : item)),
      true,
    );
    invalidateRuntimeNodes();
    recordAssetAudit(mainCtx, next, 'test', {
      ok: !updated.testError,
      detail: updated.testError
        ? updated.testError
        : `${typeof updated.latencyMs === 'number' ? `${Math.round(updated.latencyMs)}ms` : 'ok'}${updated.exitIp ? ` · ${updated.exitIp}` : ''}`,
    });
    maybeRotateAfterFailure(mainCtx, next);
    mainCtx.broadcastState();
    return next;
  });

  ipcMain.handle('assets:testAll', async () => {
    invalidateRuntimeNodes();
    const nodes = getRuntimeNodes(mainCtx);
    const assetNodes = nodes.filter((node) => isAssetNodeId(node.id));
    if (assetNodes.length === 0) return { tested: 0, failed: 0 };
    await ensureBrowserCoreRunning(mainCtx);
    const assetConcurrency = mainCtx.getPerformanceProfile().assetTestConcurrency;
    mainCtx.broadcastTestProgress({ running: true, completed: 0, total: assetNodes.length });
    let completed = 0;
    const results = await testProxyNodes(assetNodes, {
      concurrency: assetConcurrency,
      timeoutMs: 4500,
      exitIpTimeoutMs: 3000,
      lookupExitIp: true,
      onProgress: (_node, done) => {
        completed = done;
        mainCtx.broadcastTestProgress({ running: true, completed: done, total: assetNodes.length });
      },
    }).finally(() =>
      mainCtx.broadcastTestProgress({ running: false, completed, total: assetNodes.length }),
    );

    const byId = new Map(results.map((node) => [node.id, node]));
    updateAssetsFromNodeMap(mainCtx, byId);
    // Audit + failure-driven rotation only for assets that actually failed.
    for (const asset of mainCtx.store.getProxyAssets()) {
      const node = byId.get(assetRuntimeNodeId(asset.id));
      if (!node?.testError) continue;
      recordAssetAudit(mainCtx, asset, 'test', {
        ok: false,
        silent: true,
        detail: node.testError,
      });
      maybeRotateAfterFailure(mainCtx, asset);
    }
    mainCtx.store.schedulePersist(500);
    mainCtx.broadcastState();
    return {
      tested: results.length,
      failed: results.filter((node) => Boolean(node.testError)).length,
    };
  });

  ipcMain.handle('assets:rotate', async (_event, assetId: string) => {
    const rotated = await rotateAssetsAndRestart(mainCtx, [assetId], 'manual');
    if (rotated.length === 0) {
      const asset = mainCtx.store.getProxyAssets().find((item) => item.id === assetId);
      throw new Error(asset ? '换 IP 失败，请查看审计日志' : '未找到该代理资产');
    }
    return rotated[0];
  });

  ipcMain.handle('assetAudit:clear', () => {
    mainCtx.store.clearAssetAudit();
    mainCtx.broadcastState();
  });

  ipcMain.handle('assets:export', async (event) => {
    const win = mainCtx.getWindowContext(event)?.win ?? mainCtx.getFocusedOrAnyWindow();
    const assets = mainCtx.store.getProxyAssets();
    const options: Electron.SaveDialogOptions = {
      title: '导出代理资产',
      defaultPath: `prismx-proxy-assets-${new Date().toISOString().slice(0, 10)}.json`,
      filters: [{ name: 'JSON', extensions: ['json'] }],
    };
    const res = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options);
    if (res.canceled || !res.filePath) return { count: 0, canceled: true };
    fs.writeFileSync(
      res.filePath,
      JSON.stringify(
        { file: 'prismx-proxy-assets', version: 1, exportedAt: Date.now(), assets },
        null,
        2,
      ),
      'utf8',
    );
    return { count: assets.length, savedPath: res.filePath };
  });

  ipcMain.handle('tun:getConfigPreview', () =>
    mainCtx.singbox.getTunConfigPreview(getRuntimeNodes(mainCtx), mainCtx.store.getAppRules(), mainCtx.store.getTunSettings())
  );

  ipcMain.handle('core:restartBrowser', async () => {
    await startBrowserCoreSafely(mainCtx);
    return mainCtx.singbox.getStatus();
  });

  ipcMain.handle(
    'nodes:import',
    async (_event, input: string, defaultBareProtocol?: 'socks' | 'http') => {
      const existing = getRuntimeNodes(mainCtx);
      const usedPorts = new Set(existing.map((n) => n.localPort));
      const trimmed = input.trim();

      const rawLines = trimmed
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && !l.startsWith('#') && !l.startsWith('//'));

      const subUrls: string[] = [];
      const otherLines: string[] = [];
      const isStructuredPayload =
        trimmed.startsWith('{') || trimmed.startsWith('[') || trimmed.includes('[Interface]');

      if (!isStructuredPayload) {
        for (const line of rawLines) {
          if (isLikelySubscriptionUrl(line)) {
            subUrls.push(line);
          } else {
            otherLines.push(line);
          }
        }
      }

      const addedNodes: ProxyNode[] = [];
      const errors: string[] = [];

      for (const subUrl of subUrls) {
        const subId = `sub_${crypto.randomBytes(5).toString('hex')}`;
        let subName = '在线订阅';
        try {
          subName = new URL(subUrl).hostname;
        } catch {
          // keep default
        }
        const sub: Subscription = {
          id: subId,
          name: subName,
          url: subUrl,
          nodeCount: 0,
        };
        try {
          const fetched = await fetchSubscription(subUrl);
          const parsedSub = parseProxyInput(fetched.body, usedPorts, subId, defaultBareProtocol || 'socks');
          if (fetched.suggestedName) {
            sub.name = fetched.suggestedName;
            subName = fetched.suggestedName;
          }
          const remarkInfo = mergeSubscriptionUserInfo(
            extractUserInfoFromNodeRemarks(parsedSub.nodes.map((n) => n.name)),
            extractUserInfoFromRawBody(fetched.body),
          );
          sub.updatedAt = Date.now();
          sub.nodeCount = parsedSub.nodes.length;
          sub.userInfo = mergeSubscriptionUserInfo(fetched.userInfo, remarkInfo);
          if (fetched.webPageUrl) sub.webPageUrl = fetched.webPageUrl;
          if (fetched.updateIntervalHours !== undefined) {
            sub.updateIntervalHours = fetched.updateIntervalHours;
          }
          if (parsedSub.nodes.length === 0 && parsedSub.errors.length > 0) {
            sub.lastError = parsedSub.errors[0];
          }
          mainCtx.store.setSubscriptions([...mainCtx.store.getSubscriptions(), sub]);
          addedNodes.push(...parsedSub.nodes);
          errors.push(...parsedSub.errors);
          mainCtx.appendAppLog('info', `已从订阅 ${subName} 导入 ${parsedSub.nodes.length} 个节点`);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          errors.push(`订阅拉取失败 (${subUrl}): ${msg}`);
        }
      }

      const directInput = isStructuredPayload ? trimmed : otherLines.join('\n');
      if (directInput) {
        const parsed = parseProxyInput(directInput, usedPorts, undefined, defaultBareProtocol || 'socks');
        addedNodes.push(...parsed.nodes);
        errors.push(...parsed.errors);
      }

      if (addedNodes.length > 0) {
        mainCtx.store.setNodes([...mainCtx.store.getNodes(), ...addedNodes]);
        await syncBrowserCoreAndTabs(mainCtx);
        mainCtx.appendAppLog('info', `共导入 ${addedNodes.length} 个代理节点`);
      } else {
        mainCtx.broadcastState();
      }
      return {
        added: addedNodes,
        errors,
      };
    }
  );

  ipcMain.handle('nodes:delete', async (_event, nodeId: string) => {
    if (isAssetNodeId(nodeId)) {
      const asset = findAssetByRuntimeId(mainCtx, nodeId);
      if (asset) {
        mainCtx.store.setProxyAssets(mainCtx.store.getProxyAssets().filter((item) => item.id !== asset.id), true);
        invalidateRuntimeNodes();
        await syncBrowserCoreAndTabs(mainCtx);
      }
      return;
    }
    const nextNodes = mainCtx.store.getNodes().filter((n) => n.id !== nodeId);
    mainCtx.store.setNodes(nextNodes);

    const tun = mainCtx.store.getTunSettings();
    if (tun.defaultOutbound === nodeId) {
      mainCtx.store.setTunSettings({ defaultOutbound: 'direct' });
    }

    for (const ctx of mainCtx.windows.values()) {
      for (const tab of ctx.tabManager.getTabsState().tabs) {
        if (tab.nodeId === nodeId) {
          await ctx.tabManager.setTabNode(tab.id, 'direct', false);
        }
      }
    }

    await syncBrowserCoreAndTabs(mainCtx);
  });

  ipcMain.handle('nodes:clearAll', async () => {
    mainCtx.store.setNodes([]);
    mainCtx.store.setTunSettings({ defaultOutbound: 'direct' });
    for (const ctx of mainCtx.windows.values()) {
      for (const tab of ctx.tabManager.getTabsState().tabs) {
        if (tab.nodeId !== 'direct') {
          await ctx.tabManager.setTabNode(tab.id, 'direct', false);
        }
      }
    }
    await syncBrowserCoreAndTabs(mainCtx);
  });

  ipcMain.handle('nodes:testOne', async (_event, nodeId: string) => {
    const nodes = getRuntimeNodes(mainCtx);
    const target = nodes.find((n) => n.id === nodeId);
    if (!target) return null;

    if (nodes.length > 0) {
      await ensureBrowserCoreRunning(mainCtx);
    }

    const tunSettings = mainCtx.store.getTunSettings();
    const appRules = mainCtx.store.getAppRules();
    const beforeTunSig = computeResolvedTunSignature(nodes, appRules, tunSettings.defaultOutbound);

    const updated = await testProxyNode(target);
    const asset = findAssetByRuntimeId(mainCtx, nodeId);
    let merged = mainCtx.store.getNodes();
    if (asset) {
      const nextAsset = applyNodeHealthToAsset(asset, updated);
      touchAsset(mainCtx, asset.id, { health: nextAsset.health, status: nextAsset.status });
      merged = getRuntimeNodes(mainCtx);
    } else {
      merged = mainCtx.store.getNodes().map((n) => (n.id === nodeId ? updated : n));
      mainCtx.store.setNodes(merged);
    }
    const afterTunSig = computeResolvedTunSignature(merged, appRules, tunSettings.defaultOutbound);
    for (const ctx of mainCtx.windows.values()) {
      await ctx.tabManager.refreshProxiesForNodes();
    }
    if (mainCtx.singbox.getStatus().tunRunning && afterTunSig !== beforeTunSig) {
      await mainCtx.singbox.reloadTun(merged, appRules, tunSettings).catch(() => {});
    }
    mainCtx.broadcastState();
    return updated;
  });

  ipcMain.handle('nodes:testSpeed', async (_event, nodeId: string) => {
    const nodes = getRuntimeNodes(mainCtx);
    const target = nodes.find((n) => n.id === nodeId);
    if (!target) return null;

    if (nodes.length > 0) {
      await ensureBrowserCoreRunning(mainCtx);
    }

    const updated = await measureNodeDownloadSpeed(target);
    const asset = findAssetByRuntimeId(mainCtx, nodeId);
    if (asset) {
      const nextAsset = applyNodeHealthToAsset(asset, updated);
      touchAsset(mainCtx, asset.id, { health: nextAsset.health, status: nextAsset.status });
    } else {
      mainCtx.store.setNodes(mainCtx.store.getNodes().map((n) => (n.id === nodeId ? updated : n)));
    }
    for (const ctx of mainCtx.windows.values()) {
      await ctx.tabManager.refreshProxiesForNodes();
    }
    mainCtx.broadcastState();
    return updated;
  });

  ipcMain.handle('nodes:lookupExitIp', async (_event, nodeIdOrTarget: string) => {
    const resolved = resolveTargetNode(getRuntimeNodes(mainCtx), nodeIdOrTarget);
    if (!resolved) return null;
    if (resolved.exitIp) return resolved;
    return await lookupNodeExitIpDeduped(mainCtx, resolved.id);
  });

  ipcMain.handle('nodes:testAll', async () => {
    const nodes = getRuntimeNodes(mainCtx);
    if (nodes.length === 0) return [];

    if (activeTestAbort) {
      activeTestAbort.abort();
      activeTestAbort = null;
    }

    await ensureBrowserCoreRunning(mainCtx);
    const nodeConcurrency = mainCtx.getPerformanceProfile().nodeTestConcurrency;

    const tunSettingsBefore = mainCtx.store.getTunSettings();
    const appRulesBefore = mainCtx.store.getAppRules();
    const beforeTunSig = computeResolvedTunSignature(nodes, appRulesBefore, tunSettingsBefore.defaultOutbound);
    const beforeBrowserAutoSig = computeBrowserAutoGroupsSignature(nodes);

    const controller = new AbortController();
    activeTestAbort = controller;
    const total = nodes.length;
    mainCtx.broadcastTestProgress({ running: true, completed: 0, total });

    let lastBroadcastAt = 0;
    const nodeMap = new Map(nodes.map((n) => [n.id, n]));

    try {
      const results = await testProxyNodes(nodes, {
        concurrency: nodeConcurrency,
        timeoutMs: 4000,
        exitIpTimeoutMs: 2800,
        lookupExitIp: true,
        signal: controller.signal,
        onProgress: (updatedNode, completed) => {
          nodeMap.set(updatedNode.id, updatedNode);
          mainCtx.broadcastTestProgress({ running: true, completed, total });
          const now = Date.now();
          if (now - lastBroadcastAt >= 300 || completed === total) {
            lastBroadcastAt = now;
            const mergedSnapshot = mainCtx.store.getNodes().map((n) => nodeMap.get(n.id) ?? n);
            mainCtx.store.setNodes(mergedSnapshot, false);
            updateAssetsFromNodeMap(mainCtx, nodeMap);
            mainCtx.broadcastState();
          }
        },
      });

      const resultMap = new Map(results.map((r) => [r.id, r]));
      const merged = mainCtx.store.getNodes().map((n) => resultMap.get(n.id) ?? n);
      mainCtx.store.setNodes(merged, true);
      updateAssetsFromNodeMap(mainCtx, resultMap);
      mainCtx.store.schedulePersist(500);

      const latestNodes = getRuntimeNodes(mainCtx);
      const latestAppRules = mainCtx.store.getAppRules();
      const latestTunSettings = mainCtx.store.getTunSettings();
      const afterBrowserAutoSig = computeBrowserAutoGroupsSignature(latestNodes);
      const afterTunSig = computeResolvedTunSignature(
        latestNodes,
        latestAppRules,
        latestTunSettings.defaultOutbound
      );

      if (mainCtx.singbox.getStatus().browserCoreRunning && afterBrowserAutoSig !== beforeBrowserAutoSig) {
        await startBrowserCoreSafely(mainCtx).catch(() => {});
      }
      for (const ctx of mainCtx.windows.values()) {
        await ctx.tabManager.refreshProxiesForNodes();
      }
      if (mainCtx.singbox.getStatus().tunRunning && afterTunSig !== beforeTunSig) {
        await mainCtx.singbox
          .reloadTun(latestNodes, latestAppRules, latestTunSettings)
          .catch(() => {});
      }
      mainCtx.broadcastState();
      return latestNodes;
    } finally {
      if (activeTestAbort === controller) {
        activeTestAbort = null;
      }
      mainCtx.broadcastTestProgress({ running: false, completed: total, total });
    }
  });

  ipcMain.handle('nodes:cancelTestAll', () => {
    if (activeTestAbort) {
      activeTestAbort.abort();
      activeTestAbort = null;
    }
  });

  ipcMain.handle('subs:add', async (_event, name: string, url: string) => {
    const hasCustomName = Boolean(name.trim());
    const cleanUrl = url.trim();
    const cleanName = name.trim() || new URL(cleanUrl).hostname;
    const subId = `sub_${crypto.randomBytes(5).toString('hex')}`;

    const sub: Subscription = {
      id: subId,
      name: cleanName,
      url: cleanUrl,
      nodeCount: 0,
    };

    try {
      const fetched = await fetchSubscription(cleanUrl);
      if (!hasCustomName && fetched.suggestedName) {
        sub.name = fetched.suggestedName;
      }
      const existing = getRuntimeNodes(mainCtx);
      const usedPorts = new Set(existing.map((n) => n.localPort));
      const parsed = parseProxyInput(fetched.body, usedPorts, subId);
      const remarkInfo = mergeSubscriptionUserInfo(
        extractUserInfoFromNodeRemarks(parsed.nodes.map((n) => n.name)),
        extractUserInfoFromRawBody(fetched.body),
      );

      sub.updatedAt = Date.now();
      sub.nodeCount = parsed.nodes.length;
      sub.userInfo = mergeSubscriptionUserInfo(fetched.userInfo, remarkInfo);
      if (fetched.webPageUrl) sub.webPageUrl = fetched.webPageUrl;
      if (fetched.updateIntervalHours !== undefined) {
        sub.updateIntervalHours = fetched.updateIntervalHours;
      }
      if (parsed.nodes.length === 0 && parsed.errors.length > 0) {
        sub.lastError = parsed.errors[0];
      }

      mainCtx.store.setSubscriptions([...mainCtx.store.getSubscriptions(), sub]);
      if (parsed.nodes.length > 0) {
        mainCtx.store.setNodes([...mainCtx.store.getNodes(), ...parsed.nodes]);
        await syncBrowserCoreAndTabs(mainCtx);
      } else {
        mainCtx.broadcastState();
      }
      return { subscription: sub, added: parsed.nodes.length, errors: parsed.errors };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      sub.lastError = msg;
      mainCtx.store.setSubscriptions([...mainCtx.store.getSubscriptions(), sub]);
      mainCtx.broadcastState();
      return { subscription: sub, added: 0, errors: [msg] };
    }
  });

  ipcMain.handle('subs:refresh', async (_event, subId: string) => {
    const res = await refreshSingleSubscription(mainCtx, subId, false);
    return { subscription: res.subscription, added: res.added, errors: res.errors };
  });

  ipcMain.handle('subs:refreshAll', async () => {
    const subs = mainCtx.store.getSubscriptions();
    const notices: SubscriptionRefreshNotice[] = [];
    for (const sub of subs) {
      try {
        const res = await refreshSingleSubscription(mainCtx, sub.id, false);
        notices.push(res.notice);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        notices.push({
          subId: sub.id,
          subName: sub.name,
          total: sub.nodeCount,
          added: 0,
          removed: 0,
          unchanged: sub.nodeCount,
          error: msg,
          auto: false,
          timestamp: Date.now(),
        });
      }
    }
    return notices;
  });

  ipcMain.handle('subs:delete', async (_event, subId: string, deleteNodes = true) => {
    mainCtx.store.setSubscriptions(mainCtx.store.getSubscriptions().filter((s) => s.id !== subId));
    if (deleteNodes) {
      mainCtx.store.setNodes(mainCtx.store.getNodes().filter((n) => n.subscriptionId !== subId));
      await syncBrowserCoreAndTabs(mainCtx);
    } else {
      mainCtx.broadcastState();
    }
  });

  ipcMain.handle('traffic:getSnapshot', async () => {
    if (!clashApiClient) {
      clashApiClient = new ClashApiClient();
    }
    return await clashApiClient.fetchSnapshot(
      mainCtx.singbox.getClashApiEndpoints(),
      mainCtx.store.getAppRules(),
      getRuntimeNodes(mainCtx)
    );
  });

  ipcMain.handle(
    'traffic:closeConnection',
    async (_event, source: 'browser' | 'tun', connId?: string) => {
      if (!clashApiClient) {
        clashApiClient = new ClashApiClient();
      }
      const endpoints = mainCtx.singbox.getClashApiEndpoints();
      const target = source === 'tun' ? endpoints.tun : endpoints.browser;
      await clashApiClient.closeConnection(target, connId);
    }
  );

  ipcMain.handle('tun:getDiagnostics', async (): Promise<TunDiagnostics> => {
    if (!clashApiClient) {
      clashApiClient = new ClashApiClient();
    }
    const nodes = getRuntimeNodes(mainCtx);
    const totalNodesCount = nodes.length;
    const untestedNodesCount = nodes.filter(
      (n) => !n.testError && (typeof n.latencyMs !== 'number' || n.latencyMs <= 0)
    ).length;
    const untestedRatio = totalNodesCount > 0 ? untestedNodesCount / totalNodesCount : 0;

    const endpoints = mainCtx.singbox.getClashApiEndpoints();
    const [rivalProxyClients, tunProxies] = await Promise.all([
      detectRivalProxyClients(false).catch(() => [] as string[]),
      endpoints.tun ? clashApiClient.fetchProxies(endpoints.tun).catch(() => null) : Promise.resolve(null),
    ]);

    const virtualAdapters = detectVirtualAdapters();
    const countryGroups = buildCountryGroupStatuses(tunProxies, nodes);

    return {
      checkedAt: Date.now(),
      rivalProxyClients,
      virtualAdapters,
      countryGroups,
      totalNodesCount,
      untestedNodesCount,
      untestedRatio,
      tunReloading: Boolean(mainCtx.singbox.getStatus().tunReloading),
    };
  });

  ipcMain.handle(
    'tun:selectGroupNode',
    async (
      _event,
      groupTag: string,
      targetTag: string,
      options?: { dropStaleConnections?: boolean }
    ): Promise<{ ok: boolean; closedConnections: number; activeNodeTag: string | null }> => {
      if (!clashApiClient) {
        clashApiClient = new ClashApiClient();
      }
      const endpoints = mainCtx.singbox.getClashApiEndpoints();
      if (!endpoints.tun) {
        return { ok: false, closedConnections: 0, activeNodeTag: null };
      }
      const ok = await clashApiClient.selectProxy(endpoints.tun, groupTag, targetTag);
      if (!ok) {
        return { ok: false, closedConnections: 0, activeNodeTag: null };
      }
      const proxies = await clashApiClient.fetchProxies(endpoints.tun);
      const groups = buildCountryGroupStatuses(proxies, getRuntimeNodes(mainCtx));
      const matched = groups.find((g) => g.groupTag === groupTag);
      const activeNodeTag = matched?.activeNodeTag ?? (targetTag.startsWith('out-') ? targetTag : null);
      let closedConnections = 0;
      if (options?.dropStaleConnections !== false && activeNodeTag) {
        closedConnections = await clashApiClient.closeStaleGroupConnections(
          endpoints.tun,
          groupTag,
          activeNodeTag
        );
      }
      mainCtx.appendAppLog(
        'info',
        `国家组 ${groupTag} 切换至 ${targetTag}${closedConnections > 0 ? `，已清理 ${closedConnections} 条旧代理连接` : ''}`
      );
      return { ok: true, closedConnections, activeNodeTag };
    }
  );

  ipcMain.handle(
    'tun:retestGroupAndDropStale',
    async (
      _event,
      groupTag: string
    ): Promise<{
      ok: boolean;
      closedConnections: number;
      activeNodeTag: string | null;
      activeDelayMs: number | null;
    }> => {
      if (!clashApiClient) {
        clashApiClient = new ClashApiClient();
      }
      const endpoints = mainCtx.singbox.getClashApiEndpoints();
      if (!endpoints.tun) {
        return { ok: false, closedConnections: 0, activeNodeTag: null, activeDelayMs: null };
      }
      const urltestTag = groupTag.endsWith(AUTO_URLTEST_SUFFIX)
        ? groupTag
        : `${groupTag}${AUTO_URLTEST_SUFFIX}`;
      const beforeProxies = await clashApiClient.fetchProxies(endpoints.tun);
      const testTarget = beforeProxies?.[urltestTag] ? urltestTag : groupTag;
      await clashApiClient.testGroupDelay(endpoints.tun, testTarget);
      if (beforeProxies?.[urltestTag] && beforeProxies?.[groupTag]) {
        // Ensure selector is riding the auto urltest group so the fastest node takes effect.
        await clashApiClient.selectProxy(endpoints.tun, groupTag, urltestTag);
      }
      const afterProxies = await clashApiClient.fetchProxies(endpoints.tun);
      const groups = buildCountryGroupStatuses(afterProxies, getRuntimeNodes(mainCtx));
      const matched = groups.find((g) => g.groupTag === groupTag);
      const activeNodeTag = matched?.activeNodeTag ?? null;
      const activeDelayMs = matched?.activeDelayMs ?? null;
      const closedConnections = activeNodeTag
        ? await clashApiClient.closeStaleGroupConnections(endpoints.tun, groupTag, activeNodeTag)
        : 0;
      mainCtx.appendAppLog(
        'info',
        `国家组 ${groupTag} 已重测优选 -> ${matched?.activeNodeName ?? activeNodeTag ?? '未知'}` +
          (activeDelayMs ? ` (${activeDelayMs} ms)` : '') +
          (closedConnections > 0 ? `，已断开 ${closedConnections} 条旧慢代理连接` : '')
      );
      return { ok: true, closedConnections, activeNodeTag, activeDelayMs };
    }
  );

  ipcMain.handle('tun:updateSettings', async (_event, patch: Partial<TunSettings>) => {
    const before = mainCtx.store.getTunSettings();
    const next = mainCtx.store.setTunSettings(patch);
    if (patch.autoHealthCheckMinutes !== undefined) {
      mainCtx.healthMonitor?.updateInterval(next.autoHealthCheckMinutes ?? 5);
    }
    if (patch.defaultOutbound) {
      mainCtx.ensureTargetFreshInBackground(patch.defaultOutbound);
    }
    // Push the updated settings to the renderer immediately so checkboxes and
    // dropdowns respond in <10ms instead of freezing while sing-box reloads.
    mainCtx.broadcastState();

    // Only settings that actually land in the generated config are worth a
    // reload: flipping "restore on launch" used to restart the core for nothing.
    const configChanged = TUN_CONFIG_KEYS.some((key) => before[key] !== next[key]);
    if (configChanged && mainCtx.singbox.getStatus().tunRunning) {
      const runtimeNodes = getRuntimeNodes(mainCtx);
      const appRules = mainCtx.store.getAppRules();
      const latestTun = mainCtx.store.getTunSettings();
      void mainCtx.singbox
        .reloadTun(runtimeNodes, appRules, latestTun)
        .then(() => {
          mainCtx.healthMonitor?.syncTunState(runtimeNodes, appRules, latestTun.defaultOutbound);
          mainCtx.broadcastState();
        })
        .catch((err) => {
          mainCtx.appendAppLog(
            'warn',
            `后台重载 TUN 配置失败: ${err instanceof Error ? err.message : String(err)}`,
          );
          mainCtx.broadcastState();
        });
    }
    return next;
  });

  ipcMain.handle('tun:start', () => startTunRouting(mainCtx));

  ipcMain.handle('tun:stop', () => stopTunRouting(mainCtx));

  ipcMain.handle('tun:reload', async () => {
    const adoptCandidatePorts = await collectAdoptableProxyPorts(mainCtx);
    const runtimeNodes = getRuntimeNodes(mainCtx);
    const appRules = mainCtx.store.getAppRules();
    const tunSettings = mainCtx.store.getTunSettings();
    const status = await mainCtx.singbox.reloadTun(
      runtimeNodes,
      appRules,
      tunSettings,
      { adoptCandidatePorts }
    );
    mainCtx.healthMonitor?.syncTunState(runtimeNodes, appRules, tunSettings.defaultOutbound);
    mainCtx.broadcastState();
    return status;
  });

  ipcMain.handle('systemProxy:status', () => getSystemProxyStatus());

  ipcMain.handle('systemProxy:disable', (_event, options?: { permanent?: boolean }) =>
    disableSystemProxy(options),
  );

  ipcMain.handle('systemProxy:restore', () => restoreSystemProxy());

  ipcMain.handle('systemProxy:clearEnv', () => clearProxyEnvVars());
}
