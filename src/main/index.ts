import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  net,
  safeStorage,
  screen,
  session,
  shell,
  Tray,
} from 'electron';

import { parseAndMergeAppRules, serializeAppRules } from '../shared/appRulesCodec';
import { parseBookmarksHtml, serializeBookmarksHtml } from '../shared/bookmarkHtml';
import { extractCountryCode, resolveTargetNode } from '../shared/countryGroups';
import { sanitizeChromeUserAgent } from '../shared/fingerprintProfile';
import { matchShortcutInput, type ShortcutAction } from '../shared/shortcuts';
import {
  assetRuntimeNodeId,
  buildExtractedAssetPatch,
  canRotateAsset,
  isAssetUsable,
  makeAssetSessionId,
  parseAssetImport,
  selectAssetsDueForRotation,
  shouldExpireAsset,
  shouldRotateAfterFailures,
} from '../shared/proxyAsset';
import type {
  AgentActionLogEntry,
  AgentPageSnapshot,
  AgentServerStatus,
  AiAgentSettings,
  AiSkill,
  AiTaskRecord,
  AppRouteRule,
  AppStateSnapshot,
  AppUpdateStatus,
  AssetAuditAction,
  AssetAuditEntry,
  BatchTestProgress,
  BookmarkItem,
  BrowserProfile,
  BrowserSettings,
  ConnectedAgentInfo,
  DownloadItem,
  InstalledAppInfo,
  InstalledExtension,
  LogEntry,
  McpServerInfo,
  PermissionRequestPayload,
  ProfileCookieRecord,
  ProfileCookieTransferResult,
  ProxyAsset,
  ProxyNode,
  SecretStorageInfo,
  SessionSnapshot,
  SessionTabRecord,
  SkillRunResult,
  SkillRunTargetResult,
  Subscription,
  SubscriptionRefreshNotice,
  SystemProxyStatus,
  TunSettings,
  ViewportBounds,
} from '../shared/types';
import { AgentControlServer } from './agent/agentServer';
import type { AgentHostAdapter, AgentTabInfo } from './agent/agentServer';
import {
  captureTabScreenshotBase64,
  extractPageSnapshot,
  extractPageText,
  formatSnapshotAsMarkdown,
  performClick,
  performEval,
  performPress,
  performScroll,
  performSelect,
  performType,
  performWait,
} from './agent/pageBridge';
import { ExtensionManager } from './browser/extensionManager';
import { HOME_URL, TabManager } from './browser/tabManager';
import type { DetachedTab } from './browser/tabManager';
import { ClashApiClient } from './core/clashApiClient';
import {
  CountryHealthMonitor,
  computeResolvedTunSignature,
} from './core/countryHealthMonitor';
import { lookupNodeExitIp, measureNodeDownloadSpeed, testProxyNode, testProxyNodes } from './core/nodeTester';
import { SingboxManager } from './core/singboxManager';
import {
  SubscriptionAutoRefresher,
  computeSubscriptionNodeDiff,
} from './core/subscriptionRefresher';
import {
  clearProxyEnvVars,
  disableSystemProxy,
  extractLoopbackProxyPorts,
  getSystemProxyStatus,
  restoreSystemProxy,
} from './core/systemProxy';
import { parseProxyInput } from './parsers/proxyParser';
import { createDefaultAiSettings, StateStore } from './storage/store';
import { collectKeepPartitions, planPartitionGc } from './storage/partitionGc';
import { buildAssetNodes, isAssetNodeId, stripAssetNodes } from './core/assetNodes';
import { buildAgentHostAdapter, buildHomeSnapshot, registerAgentIpc } from './ipc/agent';
import type { MainCtx, WindowContext } from './ipc/context';
import { applyAutoLaunchSetting, isLaunchedMinimized } from './system/autoLaunch';
import { AppUpdater } from './system/appUpdater';
import {
  createTrayIconRgba,
  decideCloseShortcutBehavior,
  shouldHideLastWindowToBackground,
  type WindowViewId,
} from './system/backgroundMode';
import { listRunningProcesses, scanInstalledApps } from './system/processScanner';
import { describeSecretStorage } from './system/secretStorage';
import { getInstalledApps, registerAppsIpc } from './ipc/apps';
import { disposeAppUpdater, initAppUpdater, registerSystemIpc, startUpdateScheduler, syncAllSessionsExtensions } from './ipc/system';
import { assertAssetConcurrency, clearStartupHealthTimer, expireAssets, findAssetByRuntimeId, getRuntimeNodes, initClashApiClient, initHealthMonitor, initSubscriptionAutoRefresher, lookupNodeExitIpDeduped, recordAssetAudit, registerRouterIpc, startAssetAutoRotation, startBrowserCoreSafely, startTunRouting, stopAssetAutoRotation, stopTunRouting, touchAsset } from './ipc/router';
import { closeTabInContext, detachTabToStandaloneWindow, registerBrowserIpc } from './ipc/browser';

app.commandLine.appendSwitch('force-webrtc-ip-handling-policy', 'disable_non_proxied_udp');
app.commandLine.appendSwitch('disable-blink-features', 'AutomationControlled');
app.commandLine.appendSwitch('enable-smooth-scrolling');
app.commandLine.appendSwitch('enable-features', 'BackForwardCache,ParallelDownloading');

const isSmokeTest =
  process.argv.includes('--smoke-test') ||
  process.env.PRISMX_SMOKE_TEST === '1' ||
  process.env.MULTIROUTE_SMOKE_TEST === '1';

if (!isSmokeTest) {
  app.commandLine.appendSwitch('enable-gpu-rasterization');
  app.commandLine.appendSwitch('enable-zero-copy');
}

const captureArg = process.argv.find((a) => a.startsWith('--capture-preview='));
const capturePreviewDir = captureArg ? captureArg.slice('--capture-preview='.length) : null;

function formatErrorDetail(err: unknown): string {
  if (err instanceof Error) return err.stack || `${err.name}: ${err.message}`;
  return String(err);
}

function logStartupError(phase: string, err: unknown): string {
  let logDir: string;
  try {
    logDir = app.getPath('userData');
  } catch {
    logDir = os.tmpdir();
  }
  const logPath = path.join(logDir, 'startup-error.log');
  const line = `[${new Date().toISOString()}] [${phase}] ${formatErrorDetail(err)}\n`;
  try {
    fs.mkdirSync(logDir, { recursive: true });
    fs.appendFileSync(logPath, line, 'utf8');
  } catch {
    // Fallback to temp directory if userData is unavailable
    try {
      const fallback = path.join(os.tmpdir(), 'prismx-startup-error.log');
      fs.appendFileSync(fallback, line, 'utf8');
      return fallback;
    } catch {
      // Ignore logging failure
    }
  }
  return logPath;
}

process.on('uncaughtException', (err) => {
  logStartupError('uncaughtException', err);
});

process.on('unhandledRejection', (reason) => {
  logStartupError('unhandledRejection', reason);
});

const hasSingleInstanceLock =
  !isSmokeTest && !capturePreviewDir ? app.requestSingleInstanceLock() : true;

if (!hasSingleInstanceLock) {
  app.quit();
} else if (!isSmokeTest && !capturePreviewDir) {
  app.on('second-instance', () => {
    restoreOrCreateMainWindow();
  });
}

function migrateLegacyUserData(userDataDir: string): void {
  try {
    const newStatePath = path.join(userDataDir, 'state.json');
    if (fs.existsSync(newStatePath)) return;

    const legacyDir = path.join(path.dirname(userDataDir), 'multiroute-browser');
    const legacyStatePath = path.join(legacyDir, 'state.json');
    if (!fs.existsSync(legacyStatePath)) return;

    fs.mkdirSync(userDataDir, { recursive: true });

    const legacyExtDir = path.join(legacyDir, 'extensions');
    const newExtDir = path.join(userDataDir, 'extensions');
    if (fs.existsSync(legacyExtDir) && !fs.existsSync(newExtDir)) {
      fs.cpSync(legacyExtDir, newExtDir, { recursive: true });
    }

    const raw = fs.readFileSync(legacyStatePath, 'utf8');
    const parsed = JSON.parse(raw) as { extensions?: Array<{ dirPath?: string }> };
    if (Array.isArray(parsed.extensions)) {
      for (const ext of parsed.extensions) {
        if (typeof ext.dirPath === 'string' && ext.dirPath.startsWith(legacyExtDir)) {
          ext.dirPath = path.join(newExtDir, ext.dirPath.slice(legacyExtDir.length));
        }
      }
    }
    fs.writeFileSync(newStatePath, JSON.stringify(parsed, null, 2), 'utf8');
  } catch {
    // Best-effort migration only
  }
}

function readBootAiSettings(): AiAgentSettings {
  const defaults = createDefaultAiSettings();
  try {
    const userDataDir = app.getPath('userData');
    migrateLegacyUserData(userDataDir);
    const statePath = path.join(userDataDir, 'state.json');
    if (!fs.existsSync(statePath)) return defaults;
    const raw = JSON.parse(fs.readFileSync(statePath, 'utf8')) as { aiSettings?: Partial<AiAgentSettings> };
    const ai = raw?.aiSettings;
    if (!ai || typeof ai !== 'object') return defaults;
    return {
      ...defaults,
      ...ai,
      apiPort:
        typeof ai.apiPort === 'number' && ai.apiPort >= 1024 && ai.apiPort <= 65535
          ? Math.trunc(ai.apiPort)
          : defaults.apiPort,
      cdpPort:
        typeof ai.cdpPort === 'number' && ai.cdpPort >= 1024 && ai.cdpPort <= 65535
          ? Math.trunc(ai.cdpPort)
          : defaults.cdpPort,
    };
  } catch {
    return defaults;
  }
}

const bootAiSettings = !isSmokeTest && !capturePreviewDir ? readBootAiSettings() : createDefaultAiSettings();
let cdpBootState = {
  enabled: bootAiSettings.cdpEnabled,
  port: bootAiSettings.cdpPort,
  active: false,
};

if (!isSmokeTest && !capturePreviewDir && bootAiSettings.cdpEnabled) {
  app.commandLine.appendSwitch('remote-debugging-port', String(bootAiSettings.cdpPort));
  app.commandLine.appendSwitch('remote-debugging-address', '127.0.0.1');
  cdpBootState.active = true;
}

const windows = new Map<number, WindowContext>();
let windowSeq = 0;
let store: StateStore;
let singbox: SingboxManager;
let extensionManager: ExtensionManager;
let agentServer: AgentControlServer | null = null;
let isShuttingDown = false;
let isForceQuitting = false;
let appTray: Tray | null = null;
let hasLoggedBackgroundHide = false;
let healthMonitor: CountryHealthMonitor | null = null;
let subAutoRefresher: SubscriptionAutoRefresher | null = null;
let downloadsList: DownloadItem[] = [];
/** Boot-time browser-core startup, awaited before restoring tabs. */
let bootCoreTask: Promise<void> | null = null;

const pendingPermissionPrompts = new Map<string, { payload: PermissionRequestPayload; resolve: (allow: boolean, remember?: boolean) => void }>();

const mainCtx: MainCtx = {
  windows,
  get store() {
    return store;
  },
  get singbox() {
    return singbox;
  },
  get extensionManager() {
    return extensionManager;
  },
  get agentServer() {
    return agentServer;
  },
  get healthMonitor() {
    return healthMonitor;
  },
  set healthMonitor(value) {
    healthMonitor = value;
  },
  get subAutoRefresher() {
    return subAutoRefresher;
  },
  set subAutoRefresher(value) {
    subAutoRefresher = value;
  },
  get downloadsList() {
    return downloadsList;
  },
  set downloadsList(value) {
    downloadsList = value;
  },
  get isForceQuitting() {
    return isForceQuitting;
  },
  set isForceQuitting(value) {
    isForceQuitting = value;
  },
  get isShuttingDown() {
    return isShuttingDown;
  },
  pendingPermissionPrompts,
  getWindowContext,
  getFocusedOrAnyWindow,
  firstWindowContext,
  getPreferredWindowContext,
  findTabContext,
  requireTabWebContents,
  buildSnapshot,
  buildDefaultAgentStatus,
  safeSend,
  sendToAllWindows,
  broadcastState,
  broadcastTestProgress,
  broadcastDownloads,
  appendAppLog,
  getRuntimeNodes: () => getRuntimeNodes(mainCtx),
  startBrowserCoreSafely: () => startBrowserCoreSafely(mainCtx),
  ensureTargetExitIpInBackground,
  ensureTargetFreshInBackground,
  resolveProfileForTab,
  findAssetByRuntimeId: (nodeId) => findAssetByRuntimeId(mainCtx, nodeId),
  assertAssetConcurrency: (nodeId) => assertAssetConcurrency(mainCtx, nodeId),
  recordAssetAudit: (asset, action, extra) => recordAssetAudit(mainCtx, asset, action, extra),
  syncAllSessionsExtensions: () => syncAllSessionsExtensions(mainCtx),
  createBrowserWindow,
};


function getWindowContext(event: Electron.IpcMainInvokeEvent): WindowContext | undefined {
  return windows.get(event.sender.id);
}

function getFocusedOrAnyWindow(): BrowserWindow | undefined {
  const focused = BrowserWindow.getFocusedWindow();
  if (focused && !focused.isDestroyed()) return focused;
  for (const ctx of windows.values()) {
    if (!ctx.win.isDestroyed()) return ctx.win;
  }
  return undefined;
}

function buildDefaultAgentStatus(): AgentServerStatus {
  const ai = store ? store.getAiSettings() : createDefaultAiSettings();
  return {
    running: false,
    url: `http://127.0.0.1:${ai.apiPort}`,
    port: ai.apiPort,
    requireAuth: ai.requireAuth,
    paused: false,
    cdpEnabled: cdpBootState.enabled,
    cdpPort: cdpBootState.port,
    cdpUrl: `http://127.0.0.1:${cdpBootState.port}`,
    cdpActive: cdpBootState.active,
  };
}

function buildConnectedAgents(): ConnectedAgentInfo[] {
  const list = agentServer ? agentServer.getConnectedAgents() : [];
  if (cdpBootState.active) {
    list.push({
      id: 'cdp:local',
      name: `CDP Endpoint (:${cdpBootState.port})`,
      protocol: 'cdp',
      lastSeenAt: Date.now(),
      requestCount: 0,
    });
  }
  return list;
}

/**
 * Filled in during `initApp()` once Electron reports which secret backend is in use.
 * Exposed through the state snapshot so the renderer can warn about weak encryption.
 */
let secretStorageInfo: SecretStorageInfo = { available: false, backend: 'none', insecure: false };

function buildSnapshot(): AppStateSnapshot {
  const persisted = store.getSnapshot();
  return {
    ...persisted,
    // Routing layer sees subscription nodes *and* materialized proxy assets.
    nodes: getRuntimeNodes(mainCtx),
    connectedAgents: buildConnectedAgents(),
    agentStatus: agentServer ? agentServer.getStatus() : buildDefaultAgentStatus(),
    coreStatus: singbox.getStatus(),
    secretStorage: secretStorageInfo,
  };
}

function safeSend(win: BrowserWindow, channel: string, payload: unknown): void {
  if (win.isDestroyed()) return;
  try {
    const wc = win.webContents;
    if (!wc.isDestroyed()) {
      wc.send(channel, payload);
    }
  } catch {
    // Window or webContents already torn down
  }
}

function sendToAllWindows(channel: string, payload: unknown): void {
  for (const ctx of windows.values()) {
    safeSend(ctx.win, channel, payload);
  }
}

function broadcastState(): void {
  sendToAllWindows('events:stateUpdated', buildSnapshot());
  if (appTray) {
    refreshSystemTray();
  }
}

function broadcastLog(entry: LogEntry): void {
  sendToAllWindows('events:logAppended', entry);
}

function broadcastAgentLog(entry: AgentActionLogEntry): void {
  sendToAllWindows('events:agentLogAppended', entry);
}

function broadcastTestProgress(progress: BatchTestProgress): void {
  sendToAllWindows('events:testProgress', progress);
}

function broadcastDownloads(): void {
  sendToAllWindows('events:downloadsUpdated', downloadsList);
}

function findTabContext(tabId: string): { ctx: WindowContext; tab: AgentTabInfo } | null {
  for (const ctx of windows.values()) {
    if (ctx.win.isDestroyed()) continue;
    const state = ctx.tabManager.getTabsState();
    const found = state.tabs.find((t) => t.id === tabId);
    if (found) {
      return {
        ctx,
        tab: {
          ...found,
          windowId: ctx.id,
          active: state.activeTabId === found.id,
        },
      };
    }
  }
  return null;
}

function getPreferredWindowContext(windowId?: number): WindowContext | undefined {
  if (typeof windowId === 'number') {
    for (const ctx of windows.values()) {
      if (ctx.id === windowId && !ctx.win.isDestroyed()) return ctx;
    }
  }
  const focused = BrowserWindow.getFocusedWindow();
  if (focused && !focused.isDestroyed()) {
    const ctx = windows.get(focused.webContents.id);
    if (ctx) return ctx;
  }
  for (const ctx of windows.values()) {
    if (!ctx.win.isDestroyed()) return ctx;
  }
  return undefined;
}

function requireTabWebContents(tabId: string): { ctx: WindowContext; wc: Electron.WebContents; isHome: boolean } {
  const located = findTabContext(tabId);
  if (!located) {
    throw new Error(`找不到标签页：${tabId}`);
  }
  const wc = located.ctx.tabManager.getTabWebContents(tabId);
  if (!wc) {
    throw new Error(`标签页视图已销毁：${tabId}`);
  }
  return { ctx: located.ctx, wc, isHome: located.tab.url === HOME_URL };
}

function ensureTargetExitIpInBackground(targetId: string | undefined): void {
  if (!targetId || targetId === 'direct' || targetId === 'block') return;
  const resolved = resolveTargetNode(getRuntimeNodes(mainCtx), targetId);
  if (resolved && !resolved.exitIp) {
    void lookupNodeExitIpDeduped(mainCtx, resolved.id).catch(() => {});
  }
}

function ensureTargetFreshInBackground(targetId: string | undefined | null): void {
  const code = extractCountryCode(targetId);
  if (!code || !healthMonitor) return;
  const resolved = resolveTargetNode(getRuntimeNodes(mainCtx), targetId);
  const staleMs = 5 * 60 * 1000;
  if (
    !resolved ||
    Boolean(resolved.testError) ||
    !resolved.lastTestedAt ||
    Date.now() - resolved.lastTestedAt > staleMs
  ) {
    void healthMonitor.checkNow('stale-select', code).catch(() => {});
  }
}

function appendAppLog(level: LogEntry['level'], message: string): void {
  const entry: LogEntry = {
    id: Date.now() + Math.floor(Math.random() * 1000),
    timestamp: new Date().toISOString(),
    source: 'app',
    level,
    message,
  };
  broadcastLog(entry);
}

function resolveRendererHtml(): string {
  const candidates = [
    path.join(app.getAppPath(), 'dist', 'renderer', 'index.html'),
    path.resolve(__dirname, '..', 'renderer', 'index.html'),
    path.join(process.cwd(), 'dist', 'renderer', 'index.html'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return candidates[0];
}

// ---------------------------------------------------------------------------
// Session restore, partitions & permissions (post-review feature work)
// ---------------------------------------------------------------------------

let sessionPersistTimer: NodeJS.Timeout | null = null;

function firstWindowContext(): WindowContext | undefined {
  for (const ctx of windows.values()) {
    if (!ctx.win.isDestroyed()) return ctx;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Proxy assets: user-owned proxies materialized as extra runtime nodes
// ---------------------------------------------------------------------------



/** Snapshot of the primary window's tabs, used for restore-on-start / crash recovery. */
function buildSessionSnapshot(ctx: WindowContext | undefined): SessionSnapshot | null {
  if (!ctx || ctx.win.isDestroyed()) return null;
  const state = ctx.tabManager.getTabsState();
  const records: SessionTabRecord[] = [];
  let activeIndex = 0;
  for (const tab of state.tabs) {
    if (tab.incognito || tab.url === HOME_URL) continue;
    if (records.length >= 25) break;
    if (tab.id === state.activeTabId) activeIndex = records.length;
    records.push({
      url: tab.url,
      title: tab.title,
      nodeId: tab.nodeId,
      ...(tab.partition ? { partition: tab.partition } : {}),
      ...(typeof tab.fingerprintProtection === 'boolean'
        ? { fingerprintProtection: tab.fingerprintProtection }
        : {}),
      ...(typeof tab.zoomFactor === 'number' ? { zoomFactor: tab.zoomFactor } : {}),
      ...(tab.profileId ? { profileId: tab.profileId } : {}),
    });
  }
  if (records.length === 0) return null;
  return { tabs: records, activeIndex, savedAt: Date.now() };
}

function persistSessionSnapshot(): void {
  if (!store) return;
  const snapshot = buildSessionSnapshot(firstWindowContext());
  store.setSession(snapshot, 'debounced');
}

function scheduleSessionSnapshot(): void {
  if (sessionPersistTimer) return;
  sessionPersistTimer = setTimeout(() => {
    sessionPersistTimer = null;
    persistSessionSnapshot();
  }, 1200);
  sessionPersistTimer.unref?.();
}

/** Deletes Chromium partitions no longer referenced by session / history / environments. */
async function pruneStalePartitions(): Promise<void> {
  try {
    const userDataDir = app.getPath('userData');
    const partitionRoot = path.join(userDataDir, 'Partitions');
    const session = store.getSession();
    const keep = collectKeepPartitions({
      history: store.getHistory(),
      profiles: store.getProfiles(),
      sessionPartitions: (session?.tabs ?? []).map((tab) => tab.partition),
    });
    const plan = planPartitionGc({ partitionRoot, keep });
    if (plan.remove.length === 0) return;

    // Deleting thousands of cache files blocks the main process, so yield to the
    // event loop between batches instead of freezing the UI on startup.
    let removed = 0;
    for (let index = 0; index < plan.remove.length; index += 1) {
      try {
        fs.rmSync(path.join(partitionRoot, plan.remove[index]), { recursive: true, force: true });
        removed += 1;
      } catch {
        // A partition may be locked by a just-closed tab; it is retried next boot.
      }
      if (index % 4 === 3) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
    }
    if (removed > 0) {
      appendAppLog(
        'info',
        `已清理 ${removed} 个未使用的标签页分区，释放约 ${(plan.reclaimBytes / 1024 / 1024).toFixed(1)} MB 磁盘空间`
      );
      broadcastState();
    }
  } catch (err) {
    appendAppLog('warn', `清理标签页分区失败: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function resolveProfileForTab(profileId: string | undefined): BrowserProfile | undefined {
  if (!profileId) return undefined;
  return store.getProfiles().find((profile) => profile.id === profileId);
}

function registerIpcHandlers(): void {
  registerBrowserIpc(mainCtx);
  registerRouterIpc(mainCtx);
  registerSystemIpc(mainCtx);
  registerAppsIpc(mainCtx);
  registerAgentIpc(mainCtx);
}

async function runSmokeTest(): Promise<void> {
  const tempUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'multiroute-smoke-'));
  try {
    store = new StateStore(tempUserData);
    store.load();

    singbox = new SingboxManager({
      userDataDir: tempUserData,
    });
    await singbox.init();

    const status = singbox.getStatus();
    assert.equal(status.singboxAvailable, true, 'sing-box.exe must be detected');

    const parsed = parseProxyInput(
      'socks5://127.0.0.1:29101#Smoke-Node-A\nhttp://127.0.0.1:29102#Smoke-Node-B'
    );
    assert.equal(parsed.nodes.length, 2, 'Two smoke nodes should parse');
    store.setNodes(parsed.nodes);

    const win = new BrowserWindow({
      width: 1100,
      height: 760,
      show: false,
      webPreferences: {
        preload: path.resolve(__dirname, '..', 'preload', 'index.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });

    const smokeTabs = new TabManager(win, () => getRuntimeNodes(mainCtx), () => {});
    assert.equal(
      smokeTabs.normalizeUrl('chrome-extension://abcdef/popup.html'),
      'chrome-extension://abcdef/popup.html',
      'chrome-extension:// URLs must be preserved verbatim'
    );
    const rendererHtml = resolveRendererHtml();
    assert.equal(fs.existsSync(rendererHtml), true, `Renderer HTML missing at ${rendererHtml}`);
    await win.loadFile(rendererHtml);

    const tabA = await smokeTabs.createTab({ nodeId: parsed.nodes[0].id });
    const tabB = await smokeTabs.createTab({ nodeId: parsed.nodes[1].id });

    const proxyA = await session.fromPartition(tabA.partition).resolveProxy('https://example.com');
    const proxyB = await session.fromPartition(tabB.partition).resolveProxy('https://example.com');

    assert.ok(
      proxyA.includes(String(parsed.nodes[0].localPort)),
      `Expected tab A proxy to contain ${parsed.nodes[0].localPort}, got: ${proxyA}`
    );
    assert.ok(
      proxyB.includes(String(parsed.nodes[1].localPort)),
      `Expected tab B proxy to contain ${parsed.nodes[1].localPort}, got: ${proxyB}`
    );
    assert.notEqual(tabA.partition, tabB.partition, 'Tab partitions must be isolated');

    // Verify real Electron 35 .zip extension install & session loading
    const extSrcDir = path.join(tempUserData, 'smoke-ext-src');
    fs.mkdirSync(extSrcDir, { recursive: true });
    fs.writeFileSync(
      path.join(extSrcDir, 'manifest.json'),
      JSON.stringify({
        manifest_version: 3,
        name: 'Smoke Test Ext',
        version: '1.0.0',
        action: { default_popup: 'popup.html' },
      }),
      'utf8'
    );
    fs.writeFileSync(path.join(extSrcDir, 'popup.html'), '<html>smoke popup</html>', 'utf8');
    const smokeZip = path.join(tempUserData, 'smoke-ext.zip');
    await new Promise<void>((resolve, reject) => {
      execFile(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          'Compress-Archive -Path $env:MR_SMOKE_EXT_SRC -DestinationPath $env:MR_SMOKE_EXT_ZIP -Force',
        ],
        {
          env: { ...process.env, MR_SMOKE_EXT_SRC: extSrcDir, MR_SMOKE_EXT_ZIP: smokeZip },
          windowsHide: true,
        },
        (err) => (err ? reject(err) : resolve())
      );
    });
    const extMgr = new ExtensionManager(tempUserData);
    const smokeExt = await extMgr.installFromZip(smokeZip);
    await extMgr.syncSessionExtensions(session.fromPartition(tabA.partition), [smokeExt]);
    assert.ok(smokeExt.chromeId, `Expected Electron session to load .zip extension, got error: ${smokeExt.lastError}`);
    assert.equal(smokeExt.lastError, undefined);

    // Verify tab detach -> adopt across two real BrowserWindows
    const win2 = new BrowserWindow({
      width: 1100,
      height: 760,
      show: false,
      webPreferences: {
        preload: path.resolve(__dirname, '..', 'preload', 'index.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    await win2.loadFile(rendererHtml);
    const smokeTabs2 = new TabManager(win2, () => getRuntimeNodes(mainCtx), () => {});
    const detached = smokeTabs.detachTab(tabB.id);
    assert.ok(detached, 'detachTab must return detached tab');
    const adopted = smokeTabs2.adoptTab(detached, true);
    assert.equal(adopted.id, tabB.id);
    assert.equal(smokeTabs.getTabsState().tabs.length, 1);
    assert.equal(smokeTabs2.getTabsState().tabs.length, 1);
    const win2WcId = win2.webContents.id;
    const closedPromise = new Promise<void>((resolve) => {
      win2.once('closed', () => {
        smokeTabs2.destroy();
        windows.delete(win2WcId);
        resolve();
      });
    });
    win2.close();
    await closedPromise;

    // Verify AgentControlServer starts with default Bearer auth + ephemeral port
    const smokeAiSettings = { ...createDefaultAiSettings(), apiPort: 0 };
    const smokeAgent = new AgentControlServer({
      userDataDir: tempUserData,
      settings: smokeAiSettings,
      adapter: {
        getWindows: () => [],
        listTabs: () => [],
        getTab: () => undefined,
        getActiveTabId: () => null,
        createTab: async () => tabA,
        closeTab: async () => true,
        activateTab: async () => true,
        detachTab: async () => null,
        setTabNode: async () => null,
        clearTabData: async () => true,
        navigateTab: async () => null,
        goBack: async () => true,
        goForward: async () => true,
        reloadTab: async () => true,
        stopTab: async () => true,
        getSnapshot: async () => buildHomeSnapshot(tabA.id),
        getText: async () => '',
        getScreenshot: async () => ({ format: 'png', mimeType: 'image/png', base64: '', width: 1, height: 1 }),
        getConsoleLogs: () => [],
        click: async () => ({ ok: true }),
        type: async () => ({ ok: true }),
        press: async () => ({ ok: true }),
        select: async () => ({ ok: true }),
        scroll: async () => ({ ok: true, scrollX: 0, scrollY: 0 }),
        wait: async () => ({ ok: true, matched: true }),
        eval: async () => null,
        listNodes: () => getRuntimeNodes(mainCtx),
        testNode: async () => null,
        listExtensions: () => [smokeExt],
        installExtensionZip: async () => smokeExt,
      },
    });
    const agentSt = await smokeAgent.start();
    assert.equal(agentSt.running, true);
    assert.equal(agentSt.requireAuth, true);
    const unauthRes = await fetch(`${agentSt.url}/api/v1/health`);
    assert.equal(unauthRes.status, 401);
    const healthRes = await fetch(`${agentSt.url}/api/v1/health`, {
      headers: { Authorization: `Bearer ${smokeAiSettings.authToken}` },
    });
    assert.equal(healthRes.status, 200);
    await smokeAgent.stop();

    // Verify Shadow DOM + same-origin iframe snapshot, background DOM click, and iframe typing
    const bridgeSrv = http.createServer((req, res) => {
      if (req.url === '/frame.html') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<html><body><input id="frame-input" placeholder="Frame Input" /></body></html>');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><body>
        <div id="shadow-host"></div>
        <iframe id="subframe" src="/frame.html" style="width:320px;height:120px;border:0"></iframe>
        <script>
          const root = document.getElementById('shadow-host').attachShadow({ mode: 'open' });
          const btn = document.createElement('button');
          btn.textContent = 'Shadow Action';
          btn.onclick = () => { window.__shadowClicked = true; btn.textContent = 'Shadow Clicked'; };
          root.appendChild(btn);
        </script>
      </body></html>`);
    });
    await new Promise<void>((resolve) => bridgeSrv.listen(0, '127.0.0.1', () => resolve()));
    try {
      const srvAddr = bridgeSrv.address() as { port: number };
      const domTab = await smokeTabs.createTab({
        url: `http://127.0.0.1:${srvAddr.port}/`,
        nodeId: 'direct',
        background: true,
      });
      await smokeTabs.waitForTabLoad(domTab.id, 10_000);
      const wc = smokeTabs.getTabWebContents(domTab.id);
      assert.ok(wc, 'domTab webContents must exist');
      const snap = await extractPageSnapshot(wc, domTab.id, { maxElements: 40 });
      const shadowBtn = snap.elements.find((e) => e.text === 'Shadow Action');
      const frameInput = snap.elements.find((e) => e.placeholder === 'Frame Input');
      assert.ok(shadowBtn, 'Snapshot must discover button inside open Shadow DOM');
      assert.ok(frameInput, 'Snapshot must discover input inside same-origin iframe');

      await performClick(wc, { ref: shadowBtn.ref, preferDomClick: true });
      const clickedFlag = await performEval(wc, 'return Boolean(window.__shadowClicked);');
      assert.equal(clickedFlag, true, 'Background DOM click must trigger Shadow DOM button onclick');

      await performType(wc, { ref: frameInput.ref, text: 'hello-iframe' });
      const typedVal = await performEval(
        wc,
        'return document.getElementById("subframe").contentDocument.getElementById("frame-input").value;'
      );
      assert.equal(typedVal, 'hello-iframe', 'performType must update input inside same-origin iframe');
    } finally {
      bridgeSrv.closeAllConnections?.();
      await new Promise<void>((resolve) => bridgeSrv.close(() => resolve()));
    }

    smokeTabs.destroy();
    win.destroy();
    await singbox.shutdown();

    console.log('SMOKE_TEST_OK');
    app.exit(0);
  } catch (err) {
    console.error('SMOKE_TEST_FAILED:', err);
    await singbox?.shutdown().catch(() => {});
    app.exit(1);
  } finally {
    fs.rmSync(tempUserData, { recursive: true, force: true });
  }
}

function createTrayNativeImage(): Electron.NativeImage {
  if (process.platform === 'darwin') {
    const rgba = createTrayIconRgba(32, true);
    const img = nativeImage.createFromBitmap(rgba, { width: 32, height: 32, scaleFactor: 2 });
    img.setTemplateImage(true);
    return img;
  }
  const icoPath = resolveAppIconPath();
  if (icoPath) {
    const img = nativeImage.createFromPath(icoPath);
    if (!img.isEmpty()) return img;
  }
  return nativeImage.createFromBitmap(createTrayIconRgba(32, false), { width: 32, height: 32 });
}

function restoreOrCreateMainWindow(targetView?: WindowViewId): void {
  const existing = [...windows.values()].find((ctx) => !ctx.win.isDestroyed());
  if (existing) {
    if (existing.win.isMinimized()) existing.win.restore();
    existing.win.show();
    existing.win.focus();
    if (existing.tabManager.getTabsState().tabs.length === 0) {
      void existing.tabManager.createTab({ url: 'about:home', nodeId: 'direct' }).then((tab) => {
        ensureTargetExitIpInBackground(tab.nodeId);
      });
    }
    if (targetView === 'routing') {
      safeSend(existing.win, 'events:shortcutAction', 'open-routing');
    } else if (targetView === 'settings') {
      safeSend(existing.win, 'events:shortcutAction', 'open-settings');
    }
    return;
  }
  if (app.isReady() && store) {
    void createBrowserWindow({ initialTab: { url: 'about:home', nodeId: 'direct' } }).then((ctx) => {
      if (targetView === 'routing') {
        safeSend(ctx.win, 'events:shortcutAction', 'open-routing');
      }
    });
  }
}

async function toggleTunFromTray(): Promise<void> {
  if (!singbox || !store) return;
  try {
    if (singbox.getStatus().tunRunning) {
      await stopTunRouting(mainCtx);
    } else {
      await startTunRouting(mainCtx);
    }
  } catch (err) {
    appendAppLog('error', `托盘切换 TUN 失败: ${err instanceof Error ? err.message : String(err)}`);
    restoreOrCreateMainWindow('routing');
  }
}

function refreshSystemTray(): void {
  if (!appTray || isShuttingDown) return;
  const tunRunning = Boolean(singbox?.getStatus().tunRunning);
  const keepBg = store ? store.getBrowserSettings().keepRunningInBackground !== false : true;
  appTray.setToolTip(tunRunning ? 'PrismX — 软件分流 (TUN) 后台运行中' : 'PrismX');

  const menu = Menu.buildFromTemplate([
    { label: `PrismX v${app.getVersion()}`, enabled: false },
    {
      label: tunRunning ? '● 软件分流 (TUN)：运行中' : '○ 软件分流 (TUN)：未启动',
      enabled: false,
    },
    { type: 'separator' },
    { label: '显示主窗口', click: () => restoreOrCreateMainWindow() },
    { label: '打开软件分流', click: () => restoreOrCreateMainWindow('routing') },
    {
      label: tunRunning ? '停止软件分流 (TUN)' : '启动软件分流 (TUN)',
      click: () => void toggleTunFromTray(),
    },
    { type: 'separator' },
    {
      label: '关闭窗口时保持后台运行',
      type: 'checkbox',
      checked: keepBg,
      click: (item) => {
        if (!store) return;
        store.setBrowserSettings({ keepRunningInBackground: Boolean(item.checked) });
        broadcastState();
      },
    },
    { type: 'separator' },
    {
      label: '彻底退出 PrismX',
      click: () => {
        isForceQuitting = true;
        app.quit();
      },
    },
  ]);
  appTray.setContextMenu(menu);
}

function initSystemTray(): void {
  if (isSmokeTest || capturePreviewDir || appTray) return;
  try {
    appTray = new Tray(createTrayNativeImage());
    if (process.platform !== 'darwin') {
      appTray.on('click', () => restoreOrCreateMainWindow());
      appTray.on('double-click', () => restoreOrCreateMainWindow());
    }
    refreshSystemTray();
  } catch (err) {
    appendAppLog('warn', `创建系统托盘图标失败: ${err instanceof Error ? err.message : String(err)}`);
    appTray = null;
  }
}

function resolveAppIconPath(): string | undefined {
  const candidates = [
    path.join(process.resourcesPath || '', 'prismx.ico'),
    path.join(path.dirname(process.execPath), 'PrismX.ico'),
    path.join(app.getAppPath(), 'docs', 'assets', 'prismx.ico'),
    path.join(process.cwd(), 'docs', 'assets', 'prismx.ico'),
  ];
  return candidates.find((p) => p && fs.existsSync(p));
}

const lastShortcutByWindow = new Map<number, { action: ShortcutAction; at: number }>();

function dispatchWindowShortcut(ctx: WindowContext | undefined, action: ShortcutAction): void {
  if (!ctx || ctx.win.isDestroyed()) return;

  const now = Date.now();
  const prev = lastShortcutByWindow.get(ctx.id);
  if (prev && prev.action === action && now - prev.at < 40) {
    return;
  }
  lastShortcutByWindow.set(ctx.id, { action, at: now });

  const state = ctx.tabManager.getTabsState();
  const activeId = state.activeTabId;

  switch (action) {
    case 'new-tab':
      void ctx.tabManager.createTab({});
      safeSend(ctx.win, 'events:shortcutAction', 'show-browser-view');
      return;
    case 'reopen-closed-tab':
      void ctx.tabManager.reopenLastClosedTab().then((tab) => {
        if (tab) {
          ensureTargetExitIpInBackground(tab.nodeId);
          safeSend(ctx.win, 'events:shortcutAction', 'show-browser-view');
        }
      });
      return;
    case 'close-tab': {
      const behavior = decideCloseShortcutBehavior({
        action: 'close-tab',
        activeView: ctx.activeView,
        tabCount: state.tabs.length,
      });
      if (behavior === 'close-window') {
        ctx.win.close();
        return;
      }
      if (behavior === 'close-tab-and-window') {
        if (activeId) ctx.tabManager.closeTab(activeId);
        ctx.win.close();
        return;
      }
      if (activeId) closeTabInContext(mainCtx, ctx, activeId);
      return;
    }
    case 'close-window':
      ctx.win.close();
      return;
    case 'new-window':
      void createBrowserWindow({ initialTab: { url: 'about:home', nodeId: 'direct' } });
      return;
    case 'new-incognito-tab':
      void ctx.tabManager.createTab({ incognito: true });
      safeSend(ctx.win, 'events:shortcutAction', 'show-browser-view');
      return;
    case 'detach-tab':
      if (activeId) void detachTabToStandaloneWindow(mainCtx, ctx, activeId);
      return;
    case 'reload':
      if (activeId) void ctx.tabManager.reload(activeId, false);
      return;
    case 'hard-reload':
      if (activeId) void ctx.tabManager.reload(activeId, true);
      return;
    case 'go-back':
      if (activeId) ctx.tabManager.goBack(activeId);
      return;
    case 'go-forward':
      if (activeId) ctx.tabManager.goForward(activeId);
      return;
    case 'next-tab':
      ctx.tabManager.switchTabByOffset(1);
      safeSend(ctx.win, 'events:shortcutAction', 'show-browser-view');
      return;
    case 'prev-tab':
      ctx.tabManager.switchTabByOffset(-1);
      safeSend(ctx.win, 'events:shortcutAction', 'show-browser-view');
      return;
    case 'select-tab-1':
    case 'select-tab-2':
    case 'select-tab-3':
    case 'select-tab-4':
    case 'select-tab-5':
    case 'select-tab-6':
    case 'select-tab-7':
    case 'select-tab-8': {
      const idx = Number(action.slice('select-tab-'.length));
      ctx.tabManager.activateTabByIndex(idx);
      safeSend(ctx.win, 'events:shortcutAction', 'show-browser-view');
      return;
    }
    case 'select-last-tab':
      ctx.tabManager.activateTabByIndex(9);
      safeSend(ctx.win, 'events:shortcutAction', 'show-browser-view');
      return;
    case 'zoom-in':
      ctx.tabManager.adjustActiveZoom('in');
      return;
    case 'zoom-out':
      ctx.tabManager.adjustActiveZoom('out');
      return;
    case 'zoom-reset':
      ctx.tabManager.adjustActiveZoom('reset');
      return;
    case 'toggle-fullscreen':
      ctx.win.setFullScreen(!ctx.win.isFullScreen());
      return;
    case 'toggle-devtools': {
      const active = activeId ? state.tabs.find((t) => t.id === activeId) : undefined;
      if (active && active.url !== HOME_URL) {
        ctx.tabManager.toggleDevTools(active.id);
      } else {
        ctx.win.webContents.toggleDevTools();
      }
      return;
    }
    case 'focus-address':
    case 'find-in-page':
      ctx.win.webContents.focus();
      safeSend(ctx.win, 'events:shortcutAction', action);
      return;
    default:
      safeSend(ctx.win, 'events:shortcutAction', action);
  }
}

function setupApplicationMenu(): void {
  if (process.platform !== 'darwin') {
    Menu.setApplicationMenu(null);
    return;
  }

  const dispatchActive = (action: ShortcutAction) => {
    dispatchWindowShortcut(getPreferredWindowContext(), action);
  };

  const template: Electron.MenuItemConstructorOptions[] = [
    {
      label: app.name || 'PrismX',
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        {
          label: 'Settings...',
          accelerator: 'Cmd+,',
          click: () => dispatchActive('open-settings'),
        },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    {
      label: 'File',
      submenu: [
        { label: 'New Tab', accelerator: 'Cmd+T', click: () => dispatchActive('new-tab') },
        {
          label: 'Reopen Closed Tab',
          accelerator: 'Shift+Cmd+T',
          click: () => dispatchActive('reopen-closed-tab'),
        },
        { label: 'New Window', accelerator: 'Cmd+N', click: () => dispatchActive('new-window') },
        {
          label: 'New Private Tab',
          accelerator: 'Shift+Cmd+N',
          click: () => dispatchActive('new-incognito-tab'),
        },
        { type: 'separator' },
        { label: 'Close Tab', accelerator: 'Cmd+W', click: () => dispatchActive('close-tab') },
        { label: 'Close Window', accelerator: 'Shift+Cmd+W', click: () => dispatchActive('close-window') },
        { type: 'separator' },
        { label: 'Print...', accelerator: 'Cmd+P', click: () => dispatchActive('print-page') },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'pasteAndMatchStyle' },
        { role: 'delete' },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { label: 'Reload', accelerator: 'Cmd+R', click: () => dispatchActive('reload') },
        {
          label: 'Force Reload',
          accelerator: 'Shift+Cmd+R',
          click: () => dispatchActive('hard-reload'),
        },
        { type: 'separator' },
        { label: 'Actual Size', accelerator: 'Cmd+0', click: () => dispatchActive('zoom-reset') },
        { label: 'Zoom In', accelerator: 'Cmd+Plus', click: () => dispatchActive('zoom-in') },
        { label: 'Zoom Out', accelerator: 'Cmd+-', click: () => dispatchActive('zoom-out') },
        { type: 'separator' },
        {
          label: 'Toggle Full Screen',
          accelerator: 'Ctrl+Cmd+F',
          click: () => dispatchActive('toggle-fullscreen'),
        },
        {
          label: 'Developer Tools',
          accelerator: 'Alt+Cmd+I',
          click: () => dispatchActive('toggle-devtools'),
        },
      ],
    },
    {
      label: 'History',
      submenu: [
        { label: 'Back', accelerator: 'Cmd+[', click: () => dispatchActive('go-back') },
        { label: 'Forward', accelerator: 'Cmd+]', click: () => dispatchActive('go-forward') },
        { type: 'separator' },
        { label: 'Show History', accelerator: 'Cmd+Y', click: () => dispatchActive('toggle-history') },
      ],
    },
    {
      label: 'Window',
      submenu: [
        { role: 'minimize' },
        { role: 'zoom' },
        { type: 'separator' },
        { role: 'front' },
      ],
    },
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

async function createBrowserWindow(options?: {
  x?: number;
  y?: number;
  initialTab?: { url?: string; nodeId?: string; incognito?: boolean };
  initialDetachedTab?: DetachedTab;
  show?: boolean;
  /** Reopen these tabs instead of starting with a blank new tab. */
  restoreSession?: SessionSnapshot | null;
}): Promise<WindowContext> {
  const width = 1380;
  const height = 860;
  let winX: number | undefined;
  let winY: number | undefined;

  if (typeof options?.x === 'number' && typeof options?.y === 'number') {
    const workArea = screen.getDisplayNearestPoint({
      x: Math.round(options.x),
      y: Math.round(options.y),
    }).workArea;
    winX = Math.max(workArea.x, Math.min(Math.round(options.x), workArea.x + workArea.width - 360));
    winY = Math.max(workArea.y, Math.min(Math.round(options.y), workArea.y + workArea.height - 200));
  }

  const iconPath = resolveAppIconPath();
  const win = new BrowserWindow({
    width,
    height,
    ...(typeof winX === 'number' && typeof winY === 'number' ? { x: winX, y: winY } : {}),
    ...(iconPath ? { icon: iconPath } : {}),
    minWidth: 980,
    minHeight: 620,
    show: options?.show ?? true,
    ...(process.platform === 'darwin'
      ? {
          titleBarStyle: 'hiddenInset' as const,
          trafficLightPosition: { x: 14, y: 12 },
        }
      : {
          frame: false,
        }),
    backgroundColor: '#e8eaed',
    title: 'PrismX — 棱镜工作台',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.resolve(__dirname, '..', 'preload', 'index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  win.on('maximize', () => {
    safeSend(win, 'events:windowMaximized', true);
  });
  win.on('unmaximize', () => {
    safeSend(win, 'events:windowMaximized', false);
  });
  win.on('enter-full-screen', () => {
    tm.setWindowFullscreen(true);
    safeSend(win, 'events:windowFullscreen', true);
  });
  win.on('leave-full-screen', () => {
    tm.setWindowFullscreen(false);
    safeSend(win, 'events:windowFullscreen', false);
  });

  let historyBroadcastTimer: NodeJS.Timeout | null = null;
  const scheduleHistoryBroadcast = () => {
    if (historyBroadcastTimer) clearTimeout(historyBroadcastTimer);
    historyBroadcastTimer = setTimeout(() => {
      historyBroadcastTimer = null;
      broadcastState();
    }, 600);
    historyBroadcastTimer.unref?.();
  };

  const tm = new TabManager(win, () => getRuntimeNodes(mainCtx), {
    enableSpareTab: !isSmokeTest,
    getBrowserSettings: () => store.getBrowserSettings(),
    onProxyFallbackWarning: (requestedTargetId) => {
      appendAppLog(
        'warn',
        `代理节点不可用 (${requestedTargetId})，该标签页已临时回退直连，请注意检查出口 IP`
      );
    },
    onShortcut: (action) => {
      dispatchWindowShortcut(ctx, action);
    },
    onTabsChanged: (payload) => {
      safeSend(win, 'events:tabsUpdated', payload);
      scheduleSessionSnapshot();
    },
    onPermissionRequest: (handle) => {
      pendingPermissionPrompts.set(handle.payload.id, handle);
      safeSend(win, 'events:permissionRequest', handle.payload);
      if (!win.isFocused()) {
        appendAppLog('info', `网页请求权限：${handle.payload.origin} (${handle.payload.permission})`);
      }
    },
    onSiteZoomChange: (origin, zoomFactor) => {
      if (!store) return;
      const current = store.getBrowserSettings();
      store.setBrowserSettings({
        siteZoom: { ...(current.siteZoom ?? {}), [origin]: zoomFactor },
      });
    },
    onFullscreenChanged: (fullscreen) => {
      safeSend(win, 'events:windowFullscreen', fullscreen);
    },
    onFindResult: (result) => {
      safeSend(win, 'events:findResult', result);
    },
    onDownloadUpdate: (item) => {
      const idx = downloadsList.findIndex((d) => d.id === item.id);
      if (idx >= 0) {
        downloadsList[idx] = item;
      } else {
        downloadsList = [item, ...downloadsList].slice(0, 100);
      }
      broadcastDownloads();
    },
    onHistoryVisit: ({ url, title, nodeId, partition, fingerprintProtection, zoomFactor }) => {
      store.addHistoryEntry(
        {
          id: `hist_${crypto.randomBytes(5).toString('hex')}`,
          url,
          title,
          nodeId,
          visitedAt: Date.now(),
          ...(partition && partition.startsWith('persist:') ? { partition } : {}),
          ...(typeof fingerprintProtection === 'boolean' ? { fingerprintProtection } : {}),
          ...(typeof zoomFactor === 'number' && Number.isFinite(zoomFactor) ? { zoomFactor } : {}),
        },
        false,
      );
      store.schedulePersist(2000);
      scheduleHistoryBroadcast();
    },
    onHistoryTitleUpdate: ({ url, partition, title }) => {
      if (store.updateHistoryTitle(url, partition, title)) {
        store.schedulePersist(2000);
        scheduleHistoryBroadcast();
      }
    },
    onSessionCreated: async (ses) => {
      if (!extensionManager) return;
      const exts = store.getExtensions();
      const changed = await extensionManager.syncSessionExtensions(ses, exts);
      if (changed) {
        store.setExtensions(exts, true);
        broadcastState();
      }
    },
  });

  windowSeq += 1;
  const ctx: WindowContext = { id: windowSeq, win, tabManager: tm, activeView: 'browser' };
  const wcId = win.webContents.id;
  windows.set(wcId, ctx);

  win.webContents.on('before-input-event', (event, input) => {
    const action = matchShortcutInput(input, process.platform);
    if (!action) return;
    event.preventDefault();
    dispatchWindowShortcut(ctx, action);
  });

  win.on('close', (event) => {
    const keepBg = store ? store.getBrowserSettings().keepRunningInBackground !== false : true;
    const hideToTray = shouldHideLastWindowToBackground({
      isForceQuitting,
      isAutomatedRun: isSmokeTest || Boolean(capturePreviewDir),
      openWindowCount: windows.size,
      keepRunningInBackground: keepBg,
      platform: process.platform,
      hasTray: Boolean(appTray),
    });
    if (!hideToTray) return;

    event.preventDefault();
    if (process.platform === 'darwin' && win.isFullScreen()) {
      win.once('leave-full-screen', () => {
        if (!win.isDestroyed()) win.hide();
      });
      win.setFullScreen(false);
    } else {
      win.hide();
    }
    if (!hasLoggedBackgroundHide) {
      hasLoggedBackgroundHide = true;
      appendAppLog('info', '主窗口已隐藏到系统托盘 / 菜单栏继续后台运行（软件分流保持开启，可通过托盘或 Cmd+Q 彻底退出）');
    }
  });

  win.on('closed', () => {
    lastShortcutByWindow.delete(ctx.id);
    tm.destroy();
    windows.delete(wcId);
  });

  await win.loadFile(resolveRendererHtml());
  if (win.isDestroyed()) return ctx;
  if (options?.initialDetachedTab) {
    tm.adoptTab(options.initialDetachedTab, true);
    ensureTargetExitIpInBackground(options.initialDetachedTab.state.nodeId);
  } else if (tm.getTabsState().tabs.length === 0 && (options?.restoreSession?.tabs.length ?? 0) > 0) {
    // Restore the previous session (also covers crash recovery).
    if (bootCoreTask) await bootCoreTask.catch(() => {});
    const session = options!.restoreSession!;
    const activeIndex = Math.min(Math.max(0, session.activeIndex), session.tabs.length - 1);
    let activeId: string | null = null;
    for (let index = 0; index < session.tabs.length; index += 1) {
      const record = session.tabs[index];
      const profile = resolveProfileForTab(record.profileId);
      try {
        const created = await tm.createTab({
          url: record.url,
          nodeId: record.nodeId,
          ...(record.partition ? { partition: record.partition } : {}),
          ...(typeof record.fingerprintProtection === 'boolean'
            ? { fingerprintProtection: record.fingerprintProtection }
            : {}),
          ...(typeof record.zoomFactor === 'number' ? { zoomFactor: record.zoomFactor } : {}),
          ...(profile?.fingerprint ? { fingerprint: profile.fingerprint } : {}),
          ...(record.profileId ? { profileId: record.profileId } : {}),
          background: index !== activeIndex,
        });
        if (record.profileId) {
          store.setProfiles(
            store.getProfiles().map((item) =>
              item.id === record.profileId
                ? { ...item, lastUsedAt: Date.now(), runCount: (item.runCount ?? 0) + 1 }
                : item
            ),
            false
          );
        }
        if (index === activeIndex) activeId = created.id;
      } catch (err) {
        appendAppLog(
          'warn',
          `恢复标签页失败 (${record.url}): ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
    if (activeId) tm.activateTab(activeId);
    if (session.tabs.length > 0) {
      appendAppLog('info', `已恢复上次会话的 ${session.tabs.length} 个标签页`);
      store.setProfiles(store.getProfiles(), true);
    }
  } else if (tm.getTabsState().tabs.length === 0) {
    const initial = options?.initialTab ?? { url: 'about:home', nodeId: 'direct' };
    const created = await tm.createTab(initial);
    ensureTargetExitIpInBackground(created.nodeId);
  }

  return ctx;
}

async function initApp(): Promise<void> {
  const userDataDir = app.getPath('userData');
  migrateLegacyUserData(userDataDir);
  let encryptionAvailable = false;
  try {
    encryptionAvailable = Boolean(safeStorage?.isEncryptionAvailable?.());
  } catch {
    encryptionAvailable = false;
  }
  // On Linux the "available" answer is not enough: without a running secret service
  // Electron silently falls back to the hard-coded `basic_text` key, which only obfuscates
  // credentials. Record the real backend so the UI can warn instead of implying safety.
  let selectedBackend = '';
  if (process.platform === 'linux') {
    try {
      const reader = (safeStorage as unknown as { getSelectedStorageBackend?: () => string })
        .getSelectedStorageBackend;
      selectedBackend = typeof reader === 'function' ? String(reader.call(safeStorage) || '') : '';
    } catch {
      selectedBackend = '';
    }
  }
  secretStorageInfo = describeSecretStorage({
    platform: process.platform,
    available: encryptionAvailable,
    backend: selectedBackend,
  });
  const canEncryptSecrets = secretStorageInfo.available;
  if (secretStorageInfo.insecure) {
    appendAppLog(
      'warn',
      '当前 Linux 会话没有可用的密钥环（libsecret / KWallet），凭据只能以 basic_text 硬编码密钥“加密”：同机其他进程可还原节点密码与订阅链接。安装 gnome-keyring / KWallet 后重新登录可修复。',
    );
  }
  store = new StateStore(userDataDir, {
    onWarn: (msg) => appendAppLog('warn', msg),
    ...(canEncryptSecrets
      ? {
          secretCodec: {
            encrypt: (plaintext: string) => safeStorage.encryptString(plaintext).toString('base64'),
            decrypt: (ciphertext: string) =>
              safeStorage.decryptString(Buffer.from(ciphertext, 'base64')),
          },
        }
      : {}),
  });
  store.load();
  const loadedAi = store.getAiSettings();
  if (loadedAi.requireAuth && !loadedAi.authToken) {
    store.setAiSettings({ authToken: crypto.randomBytes(16).toString('hex') });
  } else if (!fs.existsSync(store.getStatePath())) {
    store.save();
  }

  extensionManager = new ExtensionManager(userDataDir);

  singbox = new SingboxManager({
    userDataDir,
    onLog: (entry) => broadcastLog(entry),
    onStatusChange: () => broadcastState(),
  });
  try {
    await singbox.init();
  } catch (err) {
    logStartupError('singbox.init', err);
    appendAppLog('error', `sing-box 初始化失败: ${err instanceof Error ? err.message : String(err)}`);
  }

  agentServer = new AgentControlServer({
    userDataDir,
    settings: store.getAiSettings(),
    adapter: buildAgentHostAdapter(mainCtx),
    getCdpState: () => ({
      enabled: store.getAiSettings().cdpEnabled,
      port: cdpBootState.port,
      active: cdpBootState.active,
    }),
    onActionLog: (entry) => broadcastAgentLog(entry),
    onStatusChange: () => broadcastState(),
  });
  if (store.getAiSettings().apiEnabled) {
    try {
      await agentServer.start();
    } catch (err) {
      logStartupError('agentServer.start', err);
      appendAppLog('error', `AI Agent HTTP 服务启动失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  initClashApiClient();
  registerIpcHandlers();
  setupApplicationMenu();
  initSystemTray();
  if (!isSmokeTest && !capturePreviewDir && store.getBrowserSettings().autoLaunch) {
    const res = applyAutoLaunchSetting(app, {
      enabled: true,
      minimized: Boolean(store.getBrowserSettings().autoLaunchMinimized),
      systemVersion: process.getSystemVersion?.() ?? '',
    });
    if (!res.ok) {
      appendAppLog('warn', `同步开机自启配置失败: ${res.error || '未知错误'}`);
    } else if (res.warning) {
      appendAppLog('warn', res.warning);
    }
  }
  const startMinimized = !isSmokeTest && !capturePreviewDir && isLaunchedMinimized(process.argv, app);
  const restoredSession =
    store.getBrowserSettings().startupBehavior === 'new-tab' ? null : store.getSession();

  // Start the proxy core before restoring tabs: restored tabs navigate immediately,
  // and a proxy that is still binding would give them ERR_PROXY_CONNECTION_FAILED.
  expireAssets(mainCtx);
  if (getRuntimeNodes(mainCtx).length > 0) {
    bootCoreTask = startBrowserCoreSafely(mainCtx).catch((err) => {
      appendAppLog('error', `浏览器内核启动失败: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  const mainWindowCtx = await createBrowserWindow({
    show: !startMinimized,
    initialTab: { url: 'about:home', nodeId: 'direct' },
    restoreSession: restoredSession,
  });
  if (startMinimized && !mainWindowCtx.win.isDestroyed()) {
    mainWindowCtx.win.minimize();
  }

  // Reclaim orphaned per-tab Chromium partitions (each tab owns a persisted
  // profile directory, which otherwise grows without bound).
  setTimeout(() => {
    void pruneStalePartitions();
  }, 4000).unref?.();

  if (bootCoreTask) {
    await bootCoreTask;
    bootCoreTask = null;
  }

  initHealthMonitor(mainCtx);
  initSubscriptionAutoRefresher(mainCtx);
  startAssetAutoRotation(mainCtx);
  initAppUpdater(mainCtx, userDataDir);
  if (!isSmokeTest && !capturePreviewDir) {
    startUpdateScheduler();
  }
  void getInstalledApps(false).catch(() => {});
  broadcastState();
}

async function runPreviewCapture(outDir: string): Promise<void> {
  const tempUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'multiroute-preview-'));
  try {
    fs.mkdirSync(outDir, { recursive: true });
    store = new StateStore(tempUserData);
    store.load();
    extensionManager = new ExtensionManager(tempUserData);

    singbox = new SingboxManager({ userDataDir: tempUserData });
    await singbox.init();

    const parsed = parseProxyInput(
      [
        'socks5://127.0.0.1:29101#🇺🇸 美国洛杉矶 01',
        'socks5://127.0.0.1:29102#🇺🇸 美国纽约 02',
        'http://127.0.0.1:29103#🇯🇵 日本东京 01',
        'http://127.0.0.1:29104#🇯🇵 日本大阪 02',
        'socks5://127.0.0.1:29105#🇸🇬 新加坡专线 01',
      ].join('\n')
    );
    parsed.nodes[0].latencyMs = 42;
    parsed.nodes[0].exitIp = '198.51.100.12';
    parsed.nodes[0].exitLocation = 'US / Los Angeles';
    parsed.nodes[1].latencyMs = 115;
    parsed.nodes[2].latencyMs = 38;
    parsed.nodes[2].exitIp = '203.0.113.45';
    parsed.nodes[2].exitLocation = 'JP / Tokyo';
    parsed.nodes[3].latencyMs = 84;
    parsed.nodes[4].latencyMs = 56;
    store.setNodes(parsed.nodes);

    const demoExt: InstalledExtension = {
      id: 'ext_demo',
      name: 'MultiRoute Demo Helper',
      version: '1.2.0',
      description: '示例 Chrome .zip 扩展卡片预览',
      dirPath: path.join(tempUserData, 'extensions', 'ext_demo'),
      enabled: true,
      popupPath: 'popup.html',
      optionsPath: 'options.html',
      installedAt: Date.now(),
    };
    store.setExtensions([demoExt]);

    store.setAppRules([
      {
        id: 'rule_demo1',
        enabled: true,
        label: 'Telegram',
        matchType: 'process_name',
        matchValue: 'Telegram.exe',
        targetNodeId: 'country:JP',
      },
    ]);

    registerIpcHandlers();
    const ctx = await createBrowserWindow({
      show: false,
      initialTab: { url: 'about:home', nodeId: 'country:US' },
    });
    const { win, tabManager: tm } = ctx;
    await tm.createTab({ url: 'about:home', nodeId: 'country:JP' });

    await win.webContents.executeJavaScript(`
      new Promise((resolve) => {
        const check = () => {
          if (document.querySelector('.edge-tabstrip')) {
            requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)));
          } else {
            setTimeout(check, 50);
          }
        };
        check();
      })
    `);
    await new Promise((r) => setTimeout(r, 500));
    const edgeImg = await win.webContents.capturePage();
    fs.writeFileSync(path.join(outDir, 'browser-edge-preview.png'), edgeImg.toPNG());

    // Open Edge ... menu panel preview
    await win.webContents.executeJavaScript(
      `document.querySelector('[data-edge-menu]')?.click()`
    );
    await new Promise((r) => setTimeout(r, 350));
    const menuImg = await win.webContents.capturePage();
    fs.writeFileSync(path.join(outDir, 'browser-menu-preview.png'), menuImg.toPNG());

    // Open Extensions panel preview
    await win.webContents.executeJavaScript(
      `document.querySelector('[data-nav="extensions"]')?.click()`
    );
    await new Promise((r) => setTimeout(r, 350));
    const extImg = await win.webContents.capturePage();
    fs.writeFileSync(path.join(outDir, 'browser-extensions-preview.png'), extImg.toPNG());

    // Open right route drawer
    await win.webContents.executeJavaScript(
      `document.querySelector('.route-trigger')?.click()`
    );
    await new Promise((r) => setTimeout(r, 350));
    const drawerImg = await win.webContents.capturePage();
    fs.writeFileSync(path.join(outDir, 'browser-drawer-preview.png'), drawerImg.toPNG());

    // Switch to AppRouting view
    await win.webContents.executeJavaScript(
      `document.querySelector('[data-nav="routing"]')?.click()`
    );
    await win.webContents.executeJavaScript(`
      new Promise((resolve) => {
        const deadline = Date.now() + 12000;
        const check = () => {
          if (document.querySelector('.app-row') || Date.now() > deadline) {
            requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)));
          } else {
            setTimeout(check, 100);
          }
        };
        check();
      })
    `);
    await new Promise((r) => setTimeout(r, 250));
    const routingImg = await win.webContents.capturePage();
    fs.writeFileSync(path.join(outDir, 'routing-preview.png'), routingImg.toPNG());

    // Switch to Settings view
    await win.webContents.executeJavaScript(
      `document.querySelector('[data-nav="settings"]')?.click()`
    );
    await new Promise((r) => setTimeout(r, 350));
    const settingsImg = await win.webContents.capturePage();
    fs.writeFileSync(path.join(outDir, 'settings-preview.png'), settingsImg.toPNG());

    tm.destroy();
    windows.clear();
    win.destroy();
    await singbox.shutdown();
    console.log('PREVIEW_CAPTURED_OK');
    app.exit(0);
  } catch (err) {
    console.error('PREVIEW_CAPTURE_FAILED:', err);
    await singbox?.shutdown().catch(() => {});
    app.exit(1);
  } finally {
    fs.rmSync(tempUserData, { recursive: true, force: true });
  }
}

app
  .whenReady()
  .then(async () => {
    try {
      app.userAgentFallback = sanitizeChromeUserAgent(
        app.userAgentFallback,
        process.versions.chrome,
      );
    } catch {}
    if (!isSmokeTest && !capturePreviewDir && !hasSingleInstanceLock) {
      return;
    }
    if (isSmokeTest) {
      await runSmokeTest();
      return;
    }
    if (capturePreviewDir) {
      await runPreviewCapture(capturePreviewDir);
      return;
    }
    await initApp();
  })
  .catch((err) => {
    const logPath = logStartupError('startup', err);
    if (!isSmokeTest && !capturePreviewDir) {
      const msg = err instanceof Error ? err.message : String(err);
      try {
        dialog.showErrorBox(
          'PrismX 启动失败',
          `应用初始化时发生错误：\n${msg}\n\n详细日志已写入：\n${logPath}`
        );
      } catch {
        // Ignore dialog failures during teardown
      }
    }
    app.exit(1);
  });

app.on('before-quit', (event) => {
  isForceQuitting = true;
  if (isSmokeTest || isShuttingDown) return;
  isShuttingDown = true;
  event.preventDefault();
  void (async () => {
    try {
      if (appTray) {
        try {
          appTray.destroy();
        } catch {}
        appTray = null;
      }
      clearStartupHealthTimer();
      disposeAppUpdater();
      healthMonitor?.stop();
      subAutoRefresher?.stop();
      stopAssetAutoRotation();
      persistSessionSnapshot();
      store?.flush();
      for (const ctx of windows.values()) {
        ctx.tabManager.destroy();
      }
      windows.clear();
      await agentServer?.stop();
      await singbox?.shutdown();
      await restoreSystemProxy().catch(() => {});
    } catch {
      // ignore
    } finally {
      app.exit(0);
    }
  })();
});

app.on('window-all-closed', () => {
  if (isSmokeTest || isForceQuitting) {
    if (!isSmokeTest && process.platform !== 'darwin') app.quit();
    return;
  }
  const keepBg = store ? store.getBrowserSettings().keepRunningInBackground !== false : false;
  if (process.platform === 'darwin' || (keepBg && Boolean(appTray))) {
    return;
  }
  app.quit();
});

app.on('activate', () => {
  if (!isSmokeTest && !capturePreviewDir) {
    restoreOrCreateMainWindow();
  }
});
