import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { app, BrowserWindow, dialog, ipcMain, powerMonitor, safeStorage, session } from 'electron';

import { extractCountryCode, resolveTargetNode } from '../shared/countryGroups';
import { sanitizeChromeUserAgent } from '../shared/fingerprintProfile';
import { resolveRuntimePerformanceProfile, type RuntimePerformanceProfile } from '../shared/performanceProfile';
import type {
  AgentActionLogEntry,
  AgentServerStatus,
  AiAgentSettings,
  AppStateSnapshot,
  BatchTestProgress,
  BrowserProfile,
  BrowserSettings,
  ConnectedAgentInfo,
  DownloadItem,
  InstalledExtension,
  LogEntry,
  PermissionRequestPayload,
  PerformanceRuntimeInfo,
  SecretStorageInfo,
} from '../shared/types';
import { AgentControlServer } from './agent/agentServer';
import type { AgentTabInfo } from './agent/agentServer';
import {
  extractPageSnapshot,
  performClick,
  performEval,
  performType,
} from './agent/pageBridge';
import { ExtensionManager } from './browser/extensionManager';
import { HOME_URL, TabManager } from './browser/tabManager';
import { CountryHealthMonitor } from './core/countryHealthMonitor';
import { SingboxManager } from './core/singboxManager';
import { SubscriptionAutoRefresher } from './core/subscriptionRefresher';
import { restoreSystemProxy } from './core/systemProxy';
import { parseProxyInput } from './parsers/proxyParser';
import { createDefaultAiSettings, StateStore } from './storage/store';
import { buildAgentHostAdapter, buildHomeSnapshot, registerAgentIpc } from './ipc/agent';
import type { MainCtx, WindowContext } from './ipc/context';
import { applyAutoLaunchSetting, isLaunchedMinimized } from './system/autoLaunch';
import { describeSecretStorage } from './system/secretStorage';
import { getInstalledApps, registerAppsIpc } from './ipc/apps';
import { disposeAppUpdater, initAppUpdater, registerSystemIpc, startUpdateScheduler, syncAllSessionsExtensions } from './ipc/system';
import { assertAssetConcurrency, clearStartupHealthTimer, ensureBrowserCoreRunning, expireAssets, findAssetByRuntimeId, getRuntimeNodes, handleSingboxLogForAutoGuard, initClashApiClient, initHealthMonitor, initSubscriptionAutoRefresher, lookupNodeExitIpDeduped, recordAssetAudit, recoverTunAfterResume, registerRouterIpc, restoreTunAfterLaunch, scheduleBrowserCoreIdleCheck, startAssetAutoRotation, startBrowserCoreSafely, stopAssetAutoRotation, stopBrowserCoreIdleMonitor, stopCountryAutoGuard } from './ipc/router';
import { registerBrowserIpc } from './ipc/browser';
import { createBrowserWindow, destroyTray, hasTray, initSystemTray, persistSessionSnapshot, pruneStalePartitions, refreshSystemTray, resolveRendererHtml, restoreOrCreateMainWindow, setupApplicationMenu } from './system/appShell';

app.commandLine.appendSwitch('force-webrtc-ip-handling-policy', 'disable_non_proxied_udp');
app.commandLine.appendSwitch('disable-blink-features', 'AutomationControlled');
app.commandLine.appendSwitch('enable-features', 'BackForwardCache,ParallelDownloading');

const isSmokeTest =
  process.argv.includes('--smoke-test') ||
  process.env.PRISMX_SMOKE_TEST === '1' ||
  process.env.MULTIROUTE_SMOKE_TEST === '1';

const captureArg = process.argv.find((a) => a.startsWith('--capture-preview='));
const capturePreviewDir = captureArg ? captureArg.slice('--capture-preview='.length) : null;

const hostHardware = {
  totalMemBytes: os.totalmem(),
  cpuCount: Math.max(1, os.cpus()?.length || 1),
};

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
    restoreOrCreateMainWindow(mainCtx);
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

function readBootSettings(): { ai: AiAgentSettings; browser: Partial<BrowserSettings> } {
  const defaultAi = createDefaultAiSettings();
  try {
    const userDataDir = app.getPath('userData');
    migrateLegacyUserData(userDataDir);
    const statePath = path.join(userDataDir, 'state.json');
    if (!fs.existsSync(statePath)) return { ai: defaultAi, browser: {} };
    const raw = JSON.parse(fs.readFileSync(statePath, 'utf8')) as {
      aiSettings?: Partial<AiAgentSettings>;
      browserSettings?: Partial<BrowserSettings>;
    };
    const aiRaw = raw?.aiSettings;
    const browser = raw?.browserSettings && typeof raw.browserSettings === 'object' ? raw.browserSettings : {};
    if (!aiRaw || typeof aiRaw !== 'object') return { ai: defaultAi, browser };
    return {
      ai: {
        ...defaultAi,
        ...aiRaw,
        apiPort:
          typeof aiRaw.apiPort === 'number' && aiRaw.apiPort >= 1024 && aiRaw.apiPort <= 65535
            ? Math.trunc(aiRaw.apiPort)
            : defaultAi.apiPort,
        cdpPort:
          typeof aiRaw.cdpPort === 'number' && aiRaw.cdpPort >= 1024 && aiRaw.cdpPort <= 65535
            ? Math.trunc(aiRaw.cdpPort)
            : defaultAi.cdpPort,
      },
      browser,
    };
  } catch {
    return { ai: defaultAi, browser: {} };
  }
}

const bootSettings =
  !isSmokeTest && !capturePreviewDir ? readBootSettings() : { ai: createDefaultAiSettings(), browser: {} };
const bootAiSettings = bootSettings.ai;
const bootPerfProfile = resolveRuntimePerformanceProfile(bootSettings.browser, hostHardware);
const bootHardwareAccelerationActive = !bootPerfProfile.disableHardwareAcceleration;

// Apply Chromium memory & GPU footprint controls before app.ready:
// Avoid forced `enable-gpu-rasterization` / `enable-zero-copy` which previously
// bloated PrismX's GPU process to 300-400 MB on desktop & integrated GPUs.
if (!isSmokeTest && !capturePreviewDir) {
  if (bootPerfProfile.disableHardwareAcceleration) {
    app.disableHardwareAcceleration();
  }
  if (!bootPerfProfile.reducedVisualEffects) {
    app.commandLine.appendSwitch('enable-smooth-scrolling');
  }
  app.commandLine.appendSwitch('disk-cache-size', String(bootPerfProfile.diskCacheSizeBytes));
  app.commandLine.appendSwitch('media-cache-size', String(bootPerfProfile.mediaCacheSizeBytes));
  if (bootPerfProfile.rendererProcessLimit > 0) {
    app.commandLine.appendSwitch('renderer-process-limit', String(bootPerfProfile.rendererProcessLimit));
  }
  if (bootPerfProfile.v8MaxOldSpaceMb > 0) {
    app.commandLine.appendSwitch('js-flags', `--max-old-space-size=${bootPerfProfile.v8MaxOldSpaceMb}`);
  }
}

const cdpBootState = {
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
let store: StateStore;
let singbox: SingboxManager;
let extensionManager: ExtensionManager;
let agentServer: AgentControlServer | null = null;
let isShuttingDown = false;
let isForceQuitting = false;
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
  isSmokeTest,
  capturePreviewDir,
  get bootCoreTask() {
    return bootCoreTask;
  },
  set bootCoreTask(value) {
    bootCoreTask = value;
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
  getPerformanceProfile: getCurrentPerformanceProfile,
  syncWindowVisibility,
  flushWindowOnVisible,
  safeSend,
  sendToAllWindows,
  broadcastState,
  broadcastTestProgress,
  broadcastDownloads,
  appendAppLog,
  getRuntimeNodes: () => getRuntimeNodes(mainCtx),
  startBrowserCoreSafely: () => startBrowserCoreSafely(mainCtx),
  ensureBrowserCoreRunning: () => ensureBrowserCoreRunning(mainCtx),
  scheduleBrowserCoreIdleCheck: (delayMs) => scheduleBrowserCoreIdleCheck(mainCtx, delayMs),
  ensureTargetExitIpInBackground,
  ensureTargetFreshInBackground,
  resolveProfileForTab,
  findAssetByRuntimeId: (nodeId) => findAssetByRuntimeId(mainCtx, nodeId),
  assertAssetConcurrency: (nodeId) => assertAssetConcurrency(mainCtx, nodeId),
  recordAssetAudit: (asset, action, extra) => recordAssetAudit(mainCtx, asset, action, extra),
  syncAllSessionsExtensions: () => syncAllSessionsExtensions(mainCtx),
  createBrowserWindow: (options) => createBrowserWindow(mainCtx, options),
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

function getCurrentPerformanceProfile(): RuntimePerformanceProfile {
  const settings = store ? store.getBrowserSettings() : bootSettings.browser;
  return resolveRuntimePerformanceProfile(settings, hostHardware);
}

function buildPerformanceRuntimeInfo(): PerformanceRuntimeInfo {
  const profile = getCurrentPerformanceProfile();
  return {
    effectiveMode: profile.effectiveMode,
    autoDetectedLite: profile.autoDetectedLite,
    totalMemoryGb: Math.round((hostHardware.totalMemBytes / (1024 * 1024 * 1024)) * 10) / 10,
    cpuCount: hostHardware.cpuCount,
    hardwareAccelerationActive: bootHardwareAccelerationActive,
  };
}

function isWindowVisuallyActive(win: BrowserWindow): boolean {
  if (win.isDestroyed()) return false;
  try {
    return win.isVisible() && !win.isMinimized();
  } catch {
    return false;
  }
}

function syncWindowVisibility(): void {
  let anyVisible = false;
  for (const ctx of windows.values()) {
    if (isWindowVisuallyActive(ctx.win)) {
      anyVisible = true;
      break;
    }
  }
  singbox?.setUiVisible(anyVisible);
}

function flushWindowOnVisible(ctx: WindowContext): void {
  syncWindowVisibility();
  if (!ctx || ctx.win.isDestroyed()) return;
  if (ctx.stateDirty) {
    ctx.stateDirty = false;
    safeSend(ctx.win, 'events:stateUpdated', buildSnapshot());
  }
  if (ctx.logsDirty) {
    ctx.logsDirty = false;
    // Renderer fetches/replaces logs when it displays the logs panel or via app:getLogs;
    // emit a lightweight refresh only if logs accumulated while hidden.
    const recent = singbox ? singbox.getLogs().slice(-50) : [];
    for (const entry of recent) {
      safeSend(ctx.win, 'events:logAppended', entry);
    }
  }
}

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
    performanceInfo: buildPerformanceRuntimeInfo(),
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
  // Avoid serializing and pushing ~450 KB state snapshots across IPC to windows
  // that are hidden in the tray or minimized; mark them dirty and deliver one
  // fresh snapshot the instant they become visible again.
  let cachedSnapshot: AppStateSnapshot | null = null;
  for (const ctx of windows.values()) {
    if (ctx.win.isDestroyed()) continue;
    if (!isWindowVisuallyActive(ctx.win)) {
      ctx.stateDirty = true;
      continue;
    }
    ctx.stateDirty = false;
    if (!cachedSnapshot) cachedSnapshot = buildSnapshot();
    safeSend(ctx.win, 'events:stateUpdated', cachedSnapshot);
  }
  refreshSystemTray(mainCtx);
}

function broadcastLog(entry: LogEntry): void {
  for (const ctx of windows.values()) {
    if (ctx.win.isDestroyed()) continue;
    if (!isWindowVisuallyActive(ctx.win)) {
      ctx.logsDirty = true;
      continue;
    }
    safeSend(ctx.win, 'events:logAppended', entry);
  }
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

// ---------------------------------------------------------------------------
// Session restore, partitions & permissions (post-review feature work)
// ---------------------------------------------------------------------------


function firstWindowContext(): WindowContext | undefined {
  for (const ctx of windows.values()) {
    if (!ctx.win.isDestroyed()) return ctx;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Proxy assets: user-owned proxies materialized as extra runtime nodes
// ---------------------------------------------------------------------------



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
  // Redirect Chromium's own profile too, not just the StateStore: without this
  // the smoke run writes cache/Partitions into the *real* userData directory,
  // which corrupts or locks a PrismX instance the user has open on the same
  // machine (and makes the "headless" CI run depend on a writable live profile).
  app.setPath('userData', tempUserData);
  // Prevent tab-stealth preload's synchronous IPC lookup from blocking in smoke
  // runs (which intentionally skip full registerIpcHandlers()).
  const smokeStealthHandler = (event: Electron.IpcMainEvent) => {
    event.returnValue = null;
  };
  ipcMain.on('stealth:getTabScript', smokeStealthHandler);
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
    ipcMain.removeListener('stealth:getTabScript', smokeStealthHandler);
    // Chromium can still hold handles inside the redirected profile while the app
    // is shutting down, so this is best-effort: never let cleanup failures mask
    // the actual smoke/preview result.
    try {
      fs.rmSync(tempUserData, { recursive: true, force: true });
    } catch { /* OS temp directories are reaped eventually */ }
  }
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
    getPerformanceProfile: () => getCurrentPerformanceProfile(),
    onLog: (entry) => {
      broadcastLog(entry);
      handleSingboxLogForAutoGuard(entry.source, entry.message);
    },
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

  // Modern Standby freezes every socket and the app never hears about it. On
  // resume those connections are already dead but only fail when their own
  // timeout expires (the TUN log shows 5m43s), which is exactly what leaves
  // WeChat and friends sitting at "current network unavailable" after opening
  // the lid. Close them so the stacks see a clean close and reconnect at once.
  if (!isSmokeTest && !capturePreviewDir) {
    powerMonitor.on('resume', () => {
      // Short delay only: the recovery polls the default gateway itself, so
      // waiting here blindly (it used to be 2.5s) just pushed every wake later.
      setTimeout(() => {
        void recoverTunAfterResume().catch(() => {});
      }, 500).unref?.();
    });
  }
  setupApplicationMenu(mainCtx);
  initSystemTray(mainCtx);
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

  // On-demand browser-core boot: only spin up the browser sing-box core eagerly
  // when launching visibly into an active restored tab that actually uses a
  // proxy node. Otherwise leave it asleep at 0 MB until a proxy tab or speed
  // test wakes it automatically — TUN routing uses its own independent core.
  expireAssets(mainCtx);
  const activeRestoredTab =
    restoredSession && restoredSession.tabs.length > 0
      ? restoredSession.tabs[
          Math.min(Math.max(0, restoredSession.activeIndex), restoredSession.tabs.length - 1)
        ]
      : null;
  const needsEagerBrowserCore =
    !startMinimized &&
    getRuntimeNodes(mainCtx).length > 0 &&
    Boolean(activeRestoredTab?.nodeId && activeRestoredTab.nodeId !== 'direct');
  if (needsEagerBrowserCore) {
    bootCoreTask = ensureBrowserCoreRunning(mainCtx).catch((err) => {
      appendAppLog('error', `浏览器内核启动失败: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  const mainWindowCtx = await createBrowserWindow(mainCtx, {
    show: !startMinimized,
    initialTab: { url: 'about:home', nodeId: 'direct' },
    restoreSession: restoredSession,
  });
  if (startMinimized && !hasTray() && !mainWindowCtx.win.isDestroyed()) {
    mainWindowCtx.win.minimize();
  }

  // Reclaim orphaned per-tab Chromium partitions (each tab owns a persisted
  // profile directory, which otherwise grows without bound).
  setTimeout(() => {
    void pruneStalePartitions(mainCtx);
  }, 4000).unref?.();

  if (bootCoreTask) {
    await bootCoreTask;
    bootCoreTask = null;
  }

  initHealthMonitor(mainCtx);
  // Re-apply the TUN state the user left behind: `tunSettings.enabled` was
  // always persisted when the switch was flipped, but nothing read it back at
  // boot, so every launch came up with the tunnel off and the user had to click
  // "开启软件分流" again after each deploy.
  if (!isSmokeTest && !capturePreviewDir) {
    void restoreTunAfterLaunch(mainCtx).catch(() => {});
  }
  initSubscriptionAutoRefresher(mainCtx);
  startAssetAutoRotation(mainCtx);
  initAppUpdater(mainCtx, userDataDir);
  if (!isSmokeTest && !capturePreviewDir) {
    startUpdateScheduler();
  }
  setTimeout(() => {
    void getInstalledApps(false).catch(() => {});
  }, 20_000).unref?.();
  broadcastState();
}

async function runPreviewCapture(outDir: string): Promise<void> {
  const tempUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'multiroute-preview-'));
  // Same reason as runSmokeTest: keep Chromium's cache and partitions out of the
  // user's real profile while the preview build drives a throwaway window.
  app.setPath('userData', tempUserData);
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
    const ctx = await createBrowserWindow(mainCtx, {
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
    // Chromium can still hold handles inside the redirected profile while the app
    // is shutting down, so this is best-effort: never let cleanup failures mask
    // the actual smoke/preview result.
    try {
      fs.rmSync(tempUserData, { recursive: true, force: true });
    } catch { /* OS temp directories are reaped eventually */ }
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
    } catch { /* userAgentFallback is best-effort: a UA that still says Electron is a cosmetic leak, not a startup blocker */ }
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
      destroyTray();
      clearStartupHealthTimer();
      disposeAppUpdater();
      healthMonitor?.stop();
      stopCountryAutoGuard();
      subAutoRefresher?.stop();
      stopAssetAutoRotation();
      stopBrowserCoreIdleMonitor();
      persistSessionSnapshot(mainCtx);
      store?.flush();
      for (const ctx of windows.values()) {
        ctx.tabManager.destroy();
      }
      windows.clear();
      await Promise.race([
        Promise.allSettled([
          agentServer?.stop(),
          singbox?.shutdown(),
          restoreSystemProxy().catch(() => {}),
        ]),
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 5000);
          t.unref?.();
        }),
      ]);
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
  if (process.platform === 'darwin' || (keepBg && hasTray())) {
    return;
  }
  app.quit();
});

app.on('activate', () => {
  if (!isSmokeTest && !capturePreviewDir) {
    restoreOrCreateMainWindow(mainCtx);
  }
});
