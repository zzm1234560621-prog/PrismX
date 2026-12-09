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

interface WindowContext {
  id: number;
  win: BrowserWindow;
  tabManager: TabManager;
  activeView: WindowViewId;
}

const windows = new Map<number, WindowContext>();
let windowSeq = 0;
let store: StateStore;
let singbox: SingboxManager;
let extensionManager: ExtensionManager;
let agentServer: AgentControlServer | null = null;
let extensionPopupWin: BrowserWindow | null = null;
let isShuttingDown = false;
let isForceQuitting = false;
let appTray: Tray | null = null;
let hasLoggedBackgroundHide = false;
let activeTestAbort: AbortController | null = null;
let healthMonitor: CountryHealthMonitor | null = null;
let startupHealthTimer: NodeJS.Timeout | null = null;
let clashApiClient: ClashApiClient | null = null;
let subAutoRefresher: SubscriptionAutoRefresher | null = null;
let cachedInstalledApps: InstalledAppInfo[] | null = null;
let pendingAppScan: Promise<InstalledAppInfo[]> | null = null;
const pendingExitLookups = new Map<string, Promise<ProxyNode | null>>();
let downloadsList: DownloadItem[] = [];
let appUpdater: AppUpdater | null = null;
let updateStartupTimer: NodeJS.Timeout | null = null;
let updatePeriodicTimer: NodeJS.Timeout | null = null;
/** Boot-time browser-core startup, awaited before restoring tabs. */
let bootCoreTask: Promise<void> | null = null;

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
    nodes: getRuntimeNodes(),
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

function broadcastUpdateStatus(status: AppUpdateStatus): void {
  sendToAllWindows('events:updateStatus', status);
}

function defaultIdleUpdateStatus(): AppUpdateStatus {
  return {
    stage: 'idle',
    currentVersion: app.getVersion(),
    canAutoInstall: false,
  };
}

function pickBestUpdateProxyNode(): ProxyNode | null {
  if (!store || !singbox || !singbox.getStatus().browserCoreRunning) return null;
  const healthy = store
    .getNodes()
    .filter((n) => !n.testError && typeof n.latencyMs === 'number' && n.latencyMs > 0 && n.localPort > 0)
    .sort((a, b) => (a.latencyMs ?? 999999) - (b.latencyMs ?? 999999));
  return healthy[0] ?? null;
}

async function fetchWithBestProxy(
  url: string,
  init: { headers?: Record<string, string>; signal?: AbortSignal },
): Promise<{ response: Response; viaProxy?: string }> {
  const ses = session.fromPartition('prismx-updater', { cache: false });
  const node = pickBestUpdateProxyNode();
  if (node) {
    try {
      await ses.setProxy({
        proxyRules: `http=127.0.0.1:${node.localPort};https=127.0.0.1:${node.localPort}`,
      });
      const response = await ses.fetch(url, init);
      return { response, viaProxy: node.name };
    } catch (err) {
      if (init.signal?.aborted) throw err;
    }
  }
  await ses.setProxy({ mode: 'direct' });
  const response = await ses.fetch(url, init);
  return { response };
}

function initAppUpdater(userDataDir: string): void {
  appUpdater = new AppUpdater({
    currentVersion: app.getVersion(),
    userDataDir,
    isPackaged: app.isPackaged,
    execPath: process.execPath,
    platform: process.platform,
    arch: process.arch,
    fetchUrl: fetchWithBestProxy,
    onStatusChange: (status) => {
      broadcastUpdateStatus(status);
    },
    onLog: (level, message) => {
      appendAppLog(level, message);
    },
    onPrepareInstall: async () => {
      healthMonitor?.stop();
      subAutoRefresher?.stop();
      await agentServer?.stop().catch(() => {});
      await singbox?.shutdown().catch(() => {});
      await restoreSystemProxy().catch(() => {});
    },
    onRevealFile: (filePath) => {
      if (filePath && fs.existsSync(filePath)) {
        shell.showItemInFolder(filePath);
      }
    },
    onQuitApp: () => {
      isForceQuitting = true;
      app.quit();
    },
  });
}

function resolveMcpServerScriptPath(): string {
  const candidates = [
    path.join(process.resourcesPath || '', 'scripts', 'mcp-server.cjs'),
    path.join(app.getAppPath(), 'dist', 'mcp', 'server.cjs'),
    path.resolve(__dirname, '..', 'mcp', 'server.cjs'),
    path.join(process.cwd(), 'dist', 'mcp', 'server.cjs'),
  ];
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  return path.join(process.cwd(), 'dist', 'mcp', 'server.cjs');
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

function buildHomeSnapshot(tabId: string): AgentPageSnapshot {
  const snapshot: AgentPageSnapshot = {
    tabId,
    url: HOME_URL,
    title: 'PrismX 新标签页',
    viewport: { width: 1200, height: 760, scrollX: 0, scrollY: 0, scrollHeight: 760 },
    headings: [{ level: 1, text: 'PrismX 棱镜工作台新标签页' }],
    elements: [],
    readableText: '当前标签页处于新标签页 (about:home)。请使用 browser_navigate 或点击快捷站点导航到目标网页。',
    markdown: '',
    capturedAt: Date.now(),
  };
  snapshot.markdown = formatSnapshotAsMarkdown(snapshot);
  return snapshot;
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

function applyTemplateVars(raw: string | undefined, vars: Record<string, string>): string {
  if (!raw) return '';
  return raw.replace(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g, (_m, key: string) => vars[key] ?? '');
}

function computeSnapshotTokenMetrics(rawHtmlChars: number, markdownChars: number): {
  tokensSaved: number;
  tokensUsed: number;
} {
  const rawTokens = Math.max(200, Math.round(rawHtmlChars / 4));
  const compactTokens = Math.max(40, Math.round(markdownChars / 4));
  const tokensSaved = Math.max(0, rawTokens - compactTokens);
  return { tokensSaved, tokensUsed: compactTokens };
}

function saveAiSkillItem(
  input: Omit<AiSkill, 'id' | 'createdAt' | 'runCount'> & { id?: string }
): AiSkill {
  const existing = store.getAiSkills();
  const match = input.id ? existing.find((s) => s.id === input.id) : undefined;
  const saved: AiSkill = match
    ? {
        ...match,
        name: input.name.trim(),
        description: input.description.trim(),
        defaultTargets: input.defaultTargets ?? match.defaultTargets,
        variables: input.variables ?? match.variables,
        steps: input.steps,
      }
    : {
        id: `skill_${crypto.randomBytes(5).toString('hex')}`,
        name: input.name.trim(),
        description: input.description.trim(),
        defaultTargets: input.defaultTargets ?? ['direct'],
        variables: input.variables,
        steps: input.steps,
        createdAt: Date.now(),
        runCount: 0,
      };
  const next = match
    ? existing.map((s) => (s.id === saved.id ? saved : s))
    : [saved, ...existing];
  store.setAiSkills(next);
  broadcastState();
  return saved;
}

function deleteAiSkillItem(skillId: string): boolean {
  const existing = store.getAiSkills();
  const next = existing.filter((s) => s.id !== skillId);
  if (next.length === existing.length) return false;
  store.setAiSkills(next);
  broadcastState();
  return true;
}

async function runSkillAcrossTargets(
  skillId: string,
  rawTargets: string[],
  vars: Record<string, string> = {},
  clientName = 'AI 工作台'
): Promise<SkillRunResult> {
  const skill = store.getAiSkills().find((s) => s.id === skillId);
  if (!skill) throw new Error(`未找到技能：${skillId}`);

  const mergedVars: Record<string, string> = {};
  for (const v of skill.variables ?? []) {
    mergedVars[v.key] = vars[v.key] ?? v.defaultValue;
  }
  for (const [k, v] of Object.entries(vars)) {
    mergedVars[k] = v;
  }

  const targets = [...new Set((rawTargets.length > 0 ? rawTargets : ['direct']).map((t) => t.trim()).filter(Boolean))].slice(0, 12);
  const startedAt = Date.now();
  const ctx = getPreferredWindowContext();
  if (!ctx) throw new Error('没有可用的浏览器窗口');

  const nodes = getRuntimeNodes();
  if (nodes.length > 0 && !singbox.getStatus().browserCoreRunning) {
    await startBrowserCoreSafely().catch(() => {});
  }

  const results: SkillRunTargetResult[] = await Promise.all(
    targets.map(async (targetNodeId): Promise<SkillRunTargetResult> => {
      const resolved = resolveTargetNode(nodes, targetNodeId);
      const resolvedNodeName =
        targetNodeId === 'direct' ? '直连 (本机 IP)' : resolved?.name ?? targetNodeId;
      let tabId = '';
      let finalUrl = HOME_URL;
      let tokensSaved = 0;
      let tokensUsed = 0;
      let summary = '';

      try {
        const created = await ctx.tabManager.createTab({
          nodeId: targetNodeId,
          url: HOME_URL,
          background: true,
        });
        tabId = created.id;

        for (const step of skill.steps) {
          if (step.type === 'route' && step.nodeId) {
            await ctx.tabManager.setTabNode(tabId, applyTemplateVars(step.nodeId, mergedVars), false);
          } else if (step.type === 'navigate') {
            const dest = applyTemplateVars(step.url, mergedVars);
            await ctx.tabManager.navigate(tabId, dest);
            await ctx.tabManager.waitForTabLoad(tabId, 15000);
            finalUrl = ctx.tabManager.getTab(tabId)?.url ?? dest;
          } else if (step.type === 'sleep') {
            await new Promise((r) => setTimeout(r, Math.max(50, Math.min(8000, step.ms ?? 350))));
          } else {
            const wc = ctx.tabManager.getTabWebContents(tabId);
            if (!wc) throw new Error('标签页尚未就绪');
            if (step.type === 'click') {
              await performClick(wc, {
                ref: step.ref,
                selector: applyTemplateVars(step.selector, mergedVars) || undefined,
                text: applyTemplateVars(step.text, mergedVars) || undefined,
                highlight: store.getAiSettings().highlightActions,
                preferDomClick: !ctx.tabManager.isTabAttachedAndVisible(tabId),
              });
            } else if (step.type === 'type') {
              await performType(wc, {
                ref: step.ref,
                selector: applyTemplateVars(step.selector, mergedVars) || undefined,
                text: applyTemplateVars(step.text, mergedVars),
                highlight: store.getAiSettings().highlightActions,
              });
            } else if (step.type === 'press' && step.key) {
              await performPress(wc, { key: step.key });
            } else if (step.type === 'select') {
              await performSelect(wc, {
                ref: step.ref,
                selector: applyTemplateVars(step.selector, mergedVars) || undefined,
                value: step.value,
                label: step.label,
              });
            } else if (step.type === 'scroll') {
              await performScroll(wc, { direction: step.direction, amount: step.amount });
            } else if (step.type === 'wait') {
              await performWait(
                wc,
                () => {
                  const t = ctx.tabManager.getTab(tabId);
                  return t ? { isLoading: t.isLoading, url: t.url } : undefined;
                },
                {
                  selector: applyTemplateVars(step.selector, mergedVars) || undefined,
                  text: applyTemplateVars(step.text, mergedVars) || undefined,
                  load: true,
                }
              );
            } else if (step.type === 'snapshot') {
              const curTab = ctx.tabManager.getTab(tabId);
              const snap =
                curTab?.url === HOME_URL
                  ? buildHomeSnapshot(tabId)
                  : await extractPageSnapshot(wc, tabId, { maxElements: 80, maxTextChars: 3000 });
              const m = computeSnapshotTokenMetrics(
                snap.rawHtmlChars ?? snap.markdown.length * 4,
                snap.markdown.length
              );
              tokensSaved += m.tokensSaved;
              tokensUsed += m.tokensUsed;
              summary = snap.readableText.slice(0, 260) || snap.title;
            }
          }
        }

        if (!summary) {
          const wc = ctx.tabManager.getTabWebContents(tabId);
          if (wc && ctx.tabManager.getTab(tabId)?.url !== HOME_URL) {
            const text = await extractPageText(wc, 300);
            summary = text.slice(0, 220);
          }
        }

        return {
          targetNodeId,
          resolvedNodeName,
          exitIp: resolved?.exitIp,
          tabId,
          url: ctx.tabManager.getTab(tabId)?.url ?? finalUrl,
          ok: true,
          summary: summary || '执行成功',
          tokensSaved,
          tokensUsed,
        };
      } catch (err) {
        return {
          targetNodeId,
          resolvedNodeName,
          exitIp: resolved?.exitIp,
          tabId,
          url: finalUrl,
          ok: false,
          summary: '',
          error: err instanceof Error ? err.message : String(err),
          tokensSaved,
          tokensUsed,
        };
      }
    })
  );

  const durationMs = Date.now() - startedAt;
  // Skill runs open one background tab per target; close them so repeated runs do
  // not pile up tabs (and, with them, fresh on-disk partitions).
  for (const result of results) {
    if (!result.tabId) continue;
    try {
      ctx.tabManager.closeTab(result.tabId);
    } catch {
      // tab may already be gone
    }
  }
  const totalSaved = results.reduce((acc, r) => acc + r.tokensSaved, 0);
  const totalUsed = results.reduce((acc, r) => acc + r.tokensUsed, 0);
  const okCount = results.filter((r) => r.ok).length;

  store.setAiSkills(
    store.getAiSkills().map((s) =>
      s.id === skill.id ? { ...s, runCount: s.runCount + 1, lastRunAt: Date.now() } : s
    )
  );

  const taskRecord: AiTaskRecord = {
    id: `task_${crypto.randomBytes(5).toString('hex')}`,
    title: `${skill.name} (${okCount}/${results.length} 路成功)`,
    clientName,
    tabId: results[0]?.tabId,
    url: results[0]?.url,
    nodeId: targets[0],
    exitIp: results[0]?.exitIp,
    targets,
    status: okCount > 0 ? 'done' : 'error',
    startedAt,
    durationMs,
    tokensSaved: totalSaved,
    tokensUsed: totalUsed,
    steps: skill.steps,
    summary: results
      .map((r) => `[${r.resolvedNodeName}${r.exitIp ? ` ${r.exitIp}` : ''}] ${r.ok ? r.summary.slice(0, 80) : `失败: ${r.error}`}`)
      .join('\n'),
  };
  store.addAiTask(taskRecord);
  store.addAiUsage({
    totalTasks: 1,
    totalActions: skill.steps.length * results.length,
    tokensSaved: totalSaved,
    tokensUsed: totalUsed,
    secondsSaved: Math.max(8, Math.round(skill.steps.length * results.length * 12)),
  });
  broadcastState();

  return {
    skillId: skill.id,
    skillName: skill.name,
    startedAt,
    durationMs,
    results,
    taskRecord,
  };
}

function makeSkillFromTaskRecord(taskId: string, customName?: string): AiSkill {
  const task = store.getAiTasks().find((t) => t.id === taskId);
  if (!task) throw new Error('未找到对应的任务记录');
  const steps =
    task.steps.length > 0
      ? task.steps
      : task.url
        ? [{ type: 'navigate' as const, url: task.url }, { type: 'snapshot' as const }]
        : [{ type: 'snapshot' as const }];
  return saveAiSkillItem({
    name: customName?.trim() || task.title.replace(/\s*\(\d+\/\d+.*\)$/, ''),
    description: `由任务记录保存 (${task.clientName})`,
    defaultTargets: task.targets && task.targets.length > 0 ? task.targets : task.nodeId ? [task.nodeId] : ['direct'],
    steps,
  });
}

function buildAgentHostAdapter(): AgentHostAdapter {
  return {
    getWindows: () =>
      [...windows.values()]
        .filter((ctx) => !ctx.win.isDestroyed())
        .map((ctx) => {
          const st = ctx.tabManager.getTabsState();
          return {
            windowId: ctx.id,
            focused: ctx.win.isFocused(),
            tabCount: st.tabs.length,
            activeTabId: st.activeTabId,
          };
        }),
    listTabs: (windowId?: number) => {
      const out: AgentTabInfo[] = [];
      for (const ctx of windows.values()) {
        if (ctx.win.isDestroyed()) continue;
        if (typeof windowId === 'number' && ctx.id !== windowId) continue;
        const st = ctx.tabManager.getTabsState();
        for (const tab of st.tabs) {
          out.push({
            ...tab,
            windowId: ctx.id,
            active: st.activeTabId === tab.id,
          });
        }
      }
      return out;
    },
    getTab: (tabId: string) => findTabContext(tabId)?.tab,
    getActiveTabId: () => {
      const ctx = getPreferredWindowContext();
      return ctx?.tabManager.getTabsState().activeTabId ?? null;
    },
    createTab: async (opts) => {
      const ctx = getPreferredWindowContext(opts?.windowId);
      if (!ctx) throw new Error('没有可用的浏览器窗口');
      assertAssetConcurrency(opts?.nodeId);
      const created = await ctx.tabManager.createTab({
        url: opts?.url,
        nodeId: opts?.nodeId,
        incognito: opts?.incognito,
      });
      ensureTargetExitIpInBackground(created.nodeId);
      return created;
    },
    closeTab: async (tabId: string) => {
      const located = findTabContext(tabId);
      if (!located) return false;
      located.ctx.tabManager.closeTab(tabId);
      if (located.ctx.tabManager.getTabsState().tabs.length === 0 && windows.size > 1) {
        located.ctx.win.close();
      }
      return true;
    },
    activateTab: async (tabId: string) => {
      const located = findTabContext(tabId);
      if (!located) return false;
      located.ctx.tabManager.activateTab(tabId);
      if (located.ctx.win.isMinimized()) located.ctx.win.restore();
      located.ctx.win.focus();
      ensureTargetExitIpInBackground(located.tab.nodeId);
      return true;
    },
    detachTab: async (tabId: string, opts) => {
      const located = findTabContext(tabId);
      if (!located) return null;
      if (located.ctx.tabManager.getTabsState().tabs.length <= 1) {
        return { windowId: located.ctx.id, tab: located.tab };
      }
      const detached = located.ctx.tabManager.detachTab(tabId);
      if (!detached) return null;
      const b = located.ctx.win.getBounds();
      const newCtx = await createBrowserWindow({
        x: typeof opts?.x === 'number' ? opts.x : b.x + 36,
        y: typeof opts?.y === 'number' ? opts.y : b.y + 36,
        initialDetachedTab: detached,
      });
      return { windowId: newCtx.id, tab: detached.state };
    },
    setTabNode: async (tabId: string, nodeId: string, reloadAfter = false) => {
      const located = findTabContext(tabId);
      if (!located) return null;
      await located.ctx.tabManager.setTabNode(tabId, nodeId, reloadAfter);
      ensureTargetExitIpInBackground(nodeId);
      return located.ctx.tabManager.getTab(tabId) ?? null;
    },
    clearTabData: async (tabId: string) => {
      const located = findTabContext(tabId);
      if (!located) return false;
      await located.ctx.tabManager.clearTabData(tabId);
      return true;
    },
    navigateTab: async (tabId: string, urlOrQuery: string, waitUntilLoad = false) => {
      const located = findTabContext(tabId);
      if (!located) return null;
      await located.ctx.tabManager.navigate(tabId, urlOrQuery);
      if (waitUntilLoad) {
        await located.ctx.tabManager.waitForTabLoad(tabId, 15000);
      }
      return located.ctx.tabManager.getTab(tabId) ?? null;
    },
    goBack: async (tabId: string) => {
      const located = findTabContext(tabId);
      if (!located) return false;
      located.ctx.tabManager.goBack(tabId);
      return true;
    },
    goForward: async (tabId: string) => {
      const located = findTabContext(tabId);
      if (!located) return false;
      located.ctx.tabManager.goForward(tabId);
      return true;
    },
    reloadTab: async (tabId: string) => {
      const located = findTabContext(tabId);
      if (!located) return false;
      located.ctx.tabManager.reload(tabId);
      return true;
    },
    stopTab: async (tabId: string) => {
      const located = findTabContext(tabId);
      if (!located) return false;
      located.ctx.tabManager.stop(tabId);
      return true;
    },
    getSnapshot: async (tabId: string, opts) => {
      const { wc, isHome } = requireTabWebContents(tabId);
      if (isHome) return buildHomeSnapshot(tabId);
      return await extractPageSnapshot(wc, tabId, opts);
    },
    getText: async (tabId: string, maxChars?: number) => {
      const { wc, isHome } = requireTabWebContents(tabId);
      if (isHome) return buildHomeSnapshot(tabId).readableText;
      return await extractPageText(wc, maxChars);
    },
    getScreenshot: async (tabId: string, opts) => {
      const { ctx, wc, isHome } = requireTabWebContents(tabId);
      if (isHome) {
        const format = opts?.format === 'jpeg' ? 'jpeg' : 'png';
        const img = await ctx.win.webContents.capturePage();
        const size = img.getSize();
        const buf = format === 'jpeg' ? img.toJPEG(opts?.quality ?? 85) : img.toPNG();
        return {
          format,
          mimeType: format === 'jpeg' ? 'image/jpeg' : 'image/png',
          base64: buf.toString('base64'),
          width: size.width,
          height: size.height,
        };
      }
      return await ctx.tabManager.withTabVisibleForCapture(tabId, async () =>
        await captureTabScreenshotBase64(wc, { ...opts, tabId })
      );
    },
    getConsoleLogs: (tabId: string) => {
      const located = findTabContext(tabId);
      return located ? located.ctx.tabManager.getTabConsoleLogs(tabId) : [];
    },
    click: async (tabId: string, params) => {
      const { ctx, wc, isHome } = requireTabWebContents(tabId);
      if (isHome) throw new Error('新标签页不支持 DOM 点击，请先导航到网页');
      return await performClick(wc, {
        ...params,
        preferDomClick: !ctx.tabManager.isTabAttachedAndVisible(tabId),
      });
    },
    type: async (tabId: string, params) => {
      const { wc, isHome } = requireTabWebContents(tabId);
      if (isHome) throw new Error('新标签页不支持 DOM 输入，请先导航到网页');
      return await performType(wc, params);
    },
    press: async (tabId: string, params) => {
      const { wc } = requireTabWebContents(tabId);
      return await performPress(wc, params);
    },
    select: async (tabId: string, params) => {
      const { wc, isHome } = requireTabWebContents(tabId);
      if (isHome) throw new Error('新标签页不支持下拉框选择，请先导航到网页');
      return await performSelect(wc, params);
    },
    scroll: async (tabId: string, params) => {
      const { wc, isHome } = requireTabWebContents(tabId);
      if (isHome) throw new Error('新标签页不支持网页滚动');
      return await performScroll(wc, params);
    },
    wait: async (tabId: string, params) => {
      const { ctx, wc } = requireTabWebContents(tabId);
      return await performWait(
        wc,
        () => {
          const t = ctx.tabManager.getTab(tabId);
          return t ? { isLoading: t.isLoading, url: t.url } : undefined;
        },
        params
      );
    },
    eval: async (tabId: string, script: string) => {
      const { wc, isHome } = requireTabWebContents(tabId);
      if (isHome) throw new Error('不能在内部新标签页执行脚本，请先导航到网页');
      return await performEval(wc, script);
    },
    listNodes: () => getRuntimeNodes(),
    testNode: async (nodeId: string) => {
      const nodes = getRuntimeNodes();
      const target = nodes.find((n) => n.id === nodeId);
      if (!target) return null;
      if (!singbox.getStatus().browserCoreRunning && nodes.length > 0) {
        await singbox.startBrowserCore(nodes);
      }
      const updated = await testProxyNode(target);
      store.setNodes(store.getNodes().map((n) => (n.id === nodeId ? { ...n, ...updated } : n)));
      for (const ctx of windows.values()) {
        await ctx.tabManager.refreshProxiesForNodes();
      }
      broadcastState();
      return updated;
    },
    listExtensions: () => store.getExtensions(),
    installExtensionZip: async (zipPath: string) => {
      const installed = await extensionManager.installFromZip(zipPath);
      store.setExtensions([installed, ...store.getExtensions()]);
      await syncAllSessionsExtensions();
      broadcastState();
      return store.getExtensions().find((e) => e.id === installed.id) ?? installed;
    },
    listSkills: () => store.getAiSkills(),
    saveSkill: (skill) => saveAiSkillItem(skill),
    deleteSkill: (skillId) => deleteAiSkillItem(skillId),
    runSkill: (skillId, targets, vars, clientName) =>
      runSkillAcrossTargets(skillId, targets, vars, clientName),
    listTasks: () => store.getAiTasks(),
    getStats: () => store.getAiStats(),
    recordSnapshotUsage: (rawHtmlChars, markdownChars) => {
      const m = computeSnapshotTokenMetrics(rawHtmlChars, markdownChars);
      store.addAiUsage(
        {
          totalActions: 1,
          tokensSaved: m.tokensSaved,
          tokensUsed: m.tokensUsed,
          secondsSaved: 6,
        },
        false
      );
      store.schedulePersist(600);
      broadcastState();
    },
    recordAgentTask: (task) => {
      const { task: saved, merged } = store.upsertAiTaskSession(task, 60_000, 'none');
      store.addAiUsage(
        {
          totalTasks: merged ? 0 : 1,
          totalActions: Math.max(1, task.steps.length),
          tokensSaved: task.tokensSaved,
          tokensUsed: task.tokensUsed,
          secondsSaved: Math.max(5, task.steps.length * 10),
        },
        false
      );
      store.schedulePersist(600);
      broadcastState();
      return saved;
    },
  };
}

async function syncAllSessionsExtensions(): Promise<void> {
  if (!extensionManager) return;
  const exts = store.getExtensions();
  let changed = false;
  for (const ctx of windows.values()) {
    for (const ses of ctx.tabManager.getAllSessions()) {
      const didChange = await extensionManager.syncSessionExtensions(ses, exts);
      if (didChange) changed = true;
    }
  }
  if (changed) {
    store.setExtensions(exts, true);
    broadcastState();
  }
}

async function lookupNodeExitIpDeduped(nodeId: string): Promise<ProxyNode | null> {
  const existingTask = pendingExitLookups.get(nodeId);
  if (existingTask) return existingTask;

  const task = (async () => {
    const nodes = getRuntimeNodes();
    const target = nodes.find((n) => n.id === nodeId);
    if (!target) return null;
    if (!singbox.getStatus().browserCoreRunning && nodes.length > 0) {
      await singbox.startBrowserCore(nodes).catch(() => {});
    }
    const updated = await lookupNodeExitIp(target, 3500);
    if (updated.exitIp) {
      const prevTimezone = target.exitTimezone;
      const asset = findAssetByRuntimeId(nodeId);
      if (asset) {
        touchAsset(asset.id, { health: applyNodeHealthToAsset(asset, updated).health });
      } else {
        const merged = store.getNodes().map((n) => (n.id === nodeId ? { ...n, ...updated } : n));
        store.setNodes(merged, true);
      }
      broadcastState();
      if (updated.exitTimezone && updated.exitTimezone !== prevTimezone) {
        for (const ctx of windows.values()) {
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

function ensureTargetExitIpInBackground(targetId: string | undefined): void {
  if (!targetId || targetId === 'direct' || targetId === 'block') return;
  const resolved = resolveTargetNode(getRuntimeNodes(), targetId);
  if (resolved && !resolved.exitIp) {
    void lookupNodeExitIpDeduped(resolved.id).catch(() => {});
  }
}

function ensureTargetFreshInBackground(targetId: string | undefined | null): void {
  const code = extractCountryCode(targetId);
  if (!code || !healthMonitor) return;
  const resolved = resolveTargetNode(getRuntimeNodes(), targetId);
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

function initHealthMonitor(): void {
  healthMonitor?.stop();
  if (startupHealthTimer) {
    clearTimeout(startupHealthTimer);
    startupHealthTimer = null;
  }

  healthMonitor = new CountryHealthMonitor({
    getNodes: () => getRuntimeNodes(),
    mergeNodes: (updatedById) => {
      updateAssetsFromNodeMap(updatedById);
      const merged = store.getNodes().map((n) => updatedById.get(n.id) ?? n);
      store.setNodes(merged, true);
      return getRuntimeNodes();
    },
    getActiveTargets: () => {
      const tabNodeIds: string[] = [];
      for (const ctx of windows.values()) {
        for (const tab of ctx.tabManager.getTabsState().tabs) {
          tabNodeIds.push(tab.nodeId);
        }
      }
      return {
        tabNodeIds,
        appRules: store.getAppRules(),
        defaultOutbound: store.getTunSettings().defaultOutbound,
      };
    },
    isBrowserCoreRunning: () => singbox.getStatus().browserCoreRunning,
    isManualTestRunning: () => activeTestAbort !== null,
    probeNode: (node) => testProxyNode(node, { timeoutMs: 4500, lookupExitIp: false }),
    lookupExitIp: (nodeId) => lookupNodeExitIpDeduped(nodeId),
    onNodesUpdated: async ({ tunTargetChanged }) => {
      for (const ctx of windows.values()) {
        await ctx.tabManager.refreshProxiesForNodes();
      }
      if (tunTargetChanged && singbox.getStatus().tunRunning) {
        await singbox
          .reloadTun(getRuntimeNodes(), store.getAppRules(), store.getTunSettings())
          .catch(() => {});
      }
      broadcastState();
    },
    onLog: (message) => appendAppLog('info', message),
  });

  const intervalMinutes = store.getTunSettings().autoHealthCheckMinutes ?? 5;
  healthMonitor.start(intervalMinutes);
  startupHealthTimer = setTimeout(() => {
    startupHealthTimer = null;
    void healthMonitor?.checkNow('startup').catch(() => {});
  }, 3000);
  startupHealthTimer.unref?.();
}

async function refreshSingleSubscription(
  subId: string,
  auto: boolean
): Promise<{
  subscription: Subscription;
  added: number;
  errors: string[];
  notice: SubscriptionRefreshNotice;
}> {
  const subs = store.getSubscriptions();
  const sub = subs.find((s) => s.id === subId);
  if (!sub) {
    throw new Error('订阅不存在');
  }

  const allNodes = store.getNodes();
  const prevSubNodes = allNodes.filter((n) => n.subscriptionId === subId);
  const keptNodes = allNodes.filter((n) => n.subscriptionId !== subId);

  try {
    const payload = await fetchSubscriptionPayload(sub.url);
    const usedPorts = new Set(keptNodes.map((n) => n.localPort));
    const parsed = parseProxyInput(payload, usedPorts, subId);
    const now = Date.now();
    const diff = computeSubscriptionNodeDiff(prevSubNodes, parsed.nodes);

    const updatedSub: Subscription = {
      ...sub,
      updatedAt: now,
      nodeCount: parsed.nodes.length,
      lastError: parsed.nodes.length === 0 && parsed.errors.length > 0 ? parsed.errors[0] : undefined,
      lastDiff: { ...diff, at: now },
    };

    store.setSubscriptions(store.getSubscriptions().map((s) => (s.id === subId ? updatedSub : s)));
    store.setNodes([...keptNodes, ...parsed.nodes]);
    await syncBrowserCoreAndTabs();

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
    appendAppLog(
      'info',
      `${auto ? '[自动刷新]' : '[订阅刷新]'} ${updatedSub.name}：共 ${parsed.nodes.length} 个节点（新增 +${diff.added}，移除 -${diff.removed}）`
    );
    sendToAllWindows('events:subscriptionRefreshed', notice);

    return { subscription: updatedSub, added: parsed.nodes.length, errors: parsed.errors, notice };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const now = Date.now();
    const updatedSub: Subscription = { ...sub, lastError: msg };
    store.setSubscriptions(store.getSubscriptions().map((s) => (s.id === subId ? updatedSub : s)));
    broadcastState();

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
    appendAppLog('warn', `${auto ? '[自动刷新失败]' : '[订阅刷新失败]'} ${updatedSub.name}: ${msg}`);
    sendToAllWindows('events:subscriptionRefreshed', notice);

    return { subscription: updatedSub, added: 0, errors: [msg], notice };
  }
}

function initSubscriptionAutoRefresher(): void {
  subAutoRefresher?.stop();
  subAutoRefresher = new SubscriptionAutoRefresher({
    getIntervalMinutes: () => store.getBrowserSettings().subscriptionAutoRefreshMinutes ?? 0,
    getSubscriptions: () => store.getSubscriptions(),
    refreshOne: async (subId, auto) => {
      await refreshSingleSubscription(subId, auto);
    },
    onError: (err) => {
      appendAppLog('warn', `订阅定时刷新异常: ${err instanceof Error ? err.message : String(err)}`);
    },
  });
  subAutoRefresher.start();
}

async function getInstalledApps(forceRefresh = false): Promise<InstalledAppInfo[]> {
  if (!forceRefresh && cachedInstalledApps) {
    return cachedInstalledApps;
  }
  if (pendingAppScan) {
    return pendingAppScan;
  }
  pendingAppScan = scanInstalledApps()
    .then((apps) => {
      cachedInstalledApps = apps;
      return apps;
    })
    .finally(() => {
      pendingAppScan = null;
    });
  return pendingAppScan;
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

function fetchViaCurl(url: string): Promise<string> {
  const curlBin = process.platform === 'win32' ? 'curl.exe' : 'curl';
  return new Promise((resolve, reject) => {
    execFile(
      curlBin,
      ['-fsSL', '--max-time', '20', '-A', 'clash-verge/v1.7.7', url],
      { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(stderr?.trim() || err.message));
          return;
        }
        resolve(stdout);
      }
    );
  });
}

async function fetchSubscriptionPayload(url: string): Promise<string> {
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
    return await res.text();
  } catch (netErr) {
    try {
      return await fetchViaCurl(url);
    } catch {
      throw netErr;
    }
  }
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

async function syncBrowserCoreAndTabs(): Promise<void> {
  const nodes = getRuntimeNodes();
  await startBrowserCoreSafely();
  for (const ctx of windows.values()) {
    await ctx.tabManager.refreshProxiesForNodes();
  }
  if (singbox.getStatus().tunRunning) {
    await singbox.reloadTun(nodes, store.getAppRules(), store.getTunSettings());
  }
  broadcastState();
}

// ---------------------------------------------------------------------------
// Session restore, partitions & permissions (post-review feature work)
// ---------------------------------------------------------------------------

const pendingPermissionPrompts = new Map<string, { payload: PermissionRequestPayload; resolve: (allow: boolean, remember?: boolean) => void }>();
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

let runtimeNodesMemo: { signature: string; assetNodes: ProxyNode[] } | null = null;

/**
 * Nodes visible to the routing layer: subscription nodes plus every *usable*
 * proxy asset, materialized as `asset_<id>` runtime nodes.
 */
function getRuntimeNodes(): ProxyNode[] {
  if (!store) return [];
  const storeNodes = store.getNodes();
  const assets = store.getProxyAssets();
  if (assets.length === 0) {
    runtimeNodesMemo = null;
    return storeNodes;
  }
  const signature = `${storeNodes.map((n) => `${n.id}:${n.localPort}`).join(',')}|${assets
    .map(
      (a) =>
        `${a.id}:${a.updatedAt ?? 0}:${a.status}:${a.sessionTemplate ?? ''}:${a.sessionId ?? ''}:${a.localPort ?? 0}:${a.health?.lastCheckedAt ?? 0}`,
    )
    .join(',')}`;
  if (runtimeNodesMemo?.signature === signature) {
    return [...storeNodes, ...runtimeNodesMemo.assetNodes];
  }

  const { nodes, portAssignments } = buildAssetNodes(assets, storeNodes);
  if (portAssignments.length > 0) {
    const ports = new Map(portAssignments.map((item) => [item.id, item.localPort]));
    store.setProxyAssets(
      assets.map((asset) =>
        ports.has(asset.id) ? { ...asset, localPort: ports.get(asset.id)! } : asset,
      ),
      false,
    );
    store.schedulePersist(800);
  }
  runtimeNodesMemo = { signature, assetNodes: nodes };
  return [...storeNodes, ...nodes];
}

/** Looks up an asset by its runtime node id (`asset_<id>`). */
function findAssetByRuntimeId(nodeId: string | undefined | null): ProxyAsset | undefined {
  if (!nodeId || !isAssetNodeId(nodeId)) return undefined;
  const assetId = nodeId.slice('asset_'.length);
  return store.getProxyAssets().find((asset) => asset.id === assetId);
}

function invalidateRuntimeNodes(): void {
  runtimeNodesMemo = null;
}

/** Counts open tabs (across windows) bound to a given node/asset id. */
function countTabsForNodeId(nodeId: string): number {
  let count = 0;
  for (const ctx of windows.values()) {
    if (ctx.win.isDestroyed()) continue;
    for (const tab of ctx.tabManager.getTabsState().tabs) {
      if (tab.nodeId === nodeId) count += 1;
    }
  }
  return count;
}

/** Throws when an asset has reached its configured concurrency limit. */
function assertAssetConcurrency(nodeId: string | undefined): void {
  const asset = findAssetByRuntimeId(nodeId);
  if (!asset || !asset.maxConcurrency) return;
  const used = countTabsForNodeId(nodeId!);
  if (used >= asset.maxConcurrency) {
    throw new Error(
      `代理资产「${asset.name}」已达到并发上限 ${asset.maxConcurrency}（当前 ${used} 个标签页），请先关闭部分标签页或调高上限`,
    );
  }
}

function touchAsset(assetId: string, patch: Partial<ProxyAsset>): ProxyAsset | undefined {
  const assets = store.getProxyAssets();
  let updated: ProxyAsset | undefined;
  const next = assets.map((asset) => {
    if (asset.id !== assetId) return asset;
    updated = { ...asset, ...patch, updatedAt: Date.now() };
    return updated;
  });
  if (updated) {
    store.setProxyAssets(next, true);
    invalidateRuntimeNodes();
    broadcastState();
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
function updateAssetsFromNodeMap(nodeMap: Map<string, ProxyNode>): void {
  const assets = store.getProxyAssets();
  if (assets.length === 0) return;
  let changed = false;
  const next = assets.map((asset) => {
    const node = nodeMap.get(assetRuntimeNodeId(asset.id));
    if (!node) return asset;
    changed = true;
    return applyNodeHealthToAsset(asset, node);
  });
  if (changed) {
    store.setProxyAssets(next, false);
    invalidateRuntimeNodes();
  }
}

/** Appends a proxy-asset audit entry (also broadcasts so the UI updates live). */
function recordAssetAudit(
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
    store.appendAssetAudit({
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
    if (!extra.silent) broadcastState();
  } catch {
    // Audit must never break the operation it describes.
  }
}

/**
 * Rotates one asset (manual / scheduled / failure-driven) and records an audit
 * entry. Does NOT restart the core — callers batch that via
 * {@link rotateAssetsAndRestart}.
 */
async function rotateAssetInternal(
  assetId: string,
  reason: 'manual' | 'auto' | 'failure',
): Promise<ProxyAsset> {
  const asset = store.getProxyAssets().find((item) => item.id === assetId);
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
      const updated = touchAsset(asset.id, {
        // Credentials are replaced wholesale: an extract URL may switch the same asset
        // between credential auth and IP-whitelist mode, and stale user:pass would then
        // be sent to a proxy that no longer accepts it.
        ...buildExtractedAssetPatch(fresh),
        sessionSeq: (asset.sessionSeq ?? 0) + 1,
        sessionId: makeAssetSessionId((asset.sessionSeq ?? 0) + 1),
        status: 'active',
        lastRotatedAt: Date.now(),
      });
      recordAssetAudit(updated ?? asset, auditAction, {
        ok: true,
        detail: `提取链接换新 IP → ${fresh.server}:${fresh.port}`,
      });
      appendAppLog('info', `代理资产「${asset.name}」已从提取链接换新 IP (${fresh.server}:${fresh.port})`);
      return updated ?? asset;
    }

    if (!asset.sessionTemplate) {
      throw new Error(
        '该资产没有配置粘性会话模板或供应商提取链接，无法自动换 IP；请先在资产设置里填写',
      );
    }
    const seq = (asset.sessionSeq ?? 0) + 1;
    const sid = makeAssetSessionId(seq);
    const updated = touchAsset(asset.id, {
      sessionId: sid,
      sessionSeq: seq,
      lastRotatedAt: Date.now(),
    });
    recordAssetAudit(updated ?? asset, auditAction, { ok: true, detail: `粘性会话 → sid=${sid}` });
    appendAppLog('info', `代理资产「${asset.name}」已切换粘性会话 (sid=${sid})`);
    return updated ?? asset;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    recordAssetAudit(asset, 'rotate-failed', { ok: false, detail: message });
    throw error;
  }
}

/** Rotates a batch of assets, then restarts the browser core once. */
async function rotateAssetsAndRestart(
  assetIds: string[],
  reason: 'manual' | 'auto' | 'failure',
): Promise<ProxyAsset[]> {
  const rotated: ProxyAsset[] = [];
  for (const assetId of assetIds) {
    try {
      rotated.push(await rotateAssetInternal(assetId, reason));
    } catch {
      // Individual failures are already audited; keep the batch going.
    }
  }
  if (rotated.length > 0) {
    invalidateRuntimeNodes();
    await syncBrowserCoreAndTabs();
  }
  return rotated;
}

let assetRotationTimer: NodeJS.Timeout | null = null;
let autoRotationInFlight = false;

/**
 * Marks expired assets so they disappear from the routing layer and raise an
 * audit entry. Runs at startup and once a minute alongside the rotation sweep.
 */
function expireAssets(now = Date.now()): number {
  const assets = store.getProxyAssets();
  let changed = 0;
  const next = assets.map((asset) => {
    if (!shouldExpireAsset(asset, now)) return asset;
    changed += 1;
    recordAssetAudit(asset, 'expire', {
      silent: true,
      detail: typeof asset.expiresAt === 'number'
        ? `到期时间 ${new Date(asset.expiresAt).toISOString().slice(0, 10)}`
        : undefined,
    });
    return { ...asset, status: 'expired' as const, updatedAt: now };
  });
  if (changed > 0) {
    store.setProxyAssets(next, false);
    invalidateRuntimeNodes();
    store.schedulePersist(500);
    broadcastState();
    appendAppLog('warn', `有 ${changed} 个代理资产已到期，已自动停用（续费后请手动启用）`);
  }
  return changed;
}

/** Failure-driven rotation, throttled by the cooldown in `shouldRotateAfterFailures`. */
function maybeRotateAfterFailure(asset: ProxyAsset): void {
  if (!shouldRotateAfterFailures(asset)) return;
  void rotateAssetsAndRestart([asset.id], 'failure').catch(() => {});
}

async function runAssetAutoRotation(): Promise<void> {
  if (autoRotationInFlight || isShuttingDown || !store) return;
  expireAssets();
  const due = selectAssetsDueForRotation(store.getProxyAssets());
  if (due.length === 0) return;
  autoRotationInFlight = true;
  try {
    const rotated = await rotateAssetsAndRestart(
      due.slice(0, 5).map((asset) => asset.id),
      'auto',
    );
    if (rotated.length > 0) {
      appendAppLog('info', `已自动轮换 ${rotated.length} 个代理资产的粘性会话`);
    }
  } catch (error) {
    appendAppLog(
      'warn',
      `自动轮换代理资产失败: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    autoRotationInFlight = false;
  }
}

function startAssetAutoRotation(): void {
  stopAssetAutoRotation();
  assetRotationTimer = setInterval(() => {
    void runAssetAutoRotation();
  }, 60_000);
  assetRotationTimer.unref?.();
}

function stopAssetAutoRotation(): void {
  if (assetRotationTimer) {
    clearInterval(assetRotationTimer);
    assetRotationTimer = null;
  }
}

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

/** Starts the browser core with a free-port pre-flight check. */
async function startBrowserCoreSafely(): Promise<void> {
  const prepared = await singbox.ensureBindableNodePorts(getRuntimeNodes());
  if (prepared.changed > 0) {
    const byId = new Map(prepared.nodes.map((node) => [node.id, node]));
    store.setNodes(
      store.getNodes().map((node) => {
        const fixed = byId.get(node.id);
        return fixed && fixed.localPort !== node.localPort
          ? { ...node, localPort: fixed.localPort }
          : node;
      }),
      false,
    );
    store.setProxyAssets(
      store.getProxyAssets().map((asset) => {
        const fixed = byId.get(assetRuntimeNodeId(asset.id));
        return fixed && fixed.localPort !== asset.localPort
          ? { ...asset, localPort: fixed.localPort, updatedAt: Date.now() }
          : asset;
      }),
      false,
    );
    store.schedulePersist(500);
    invalidateRuntimeNodes();
  }
  await singbox.startBrowserCore(prepared.nodes);
  broadcastState();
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

function makeProfileId(): string {
  return `prof_${crypto.randomBytes(6).toString('hex')}`;
}

function normalizeProfileName(raw: unknown): string {
  const name = typeof raw === 'string' ? raw.trim() : '';
  return (name || '新环境').slice(0, 80);
}

function cookieToRecord(cookie: Electron.Cookie): ProfileCookieRecord {
  const domain = String(cookie.domain || '').replace(/^\./, '');
  const protocol = cookie.secure ? 'https' : 'http';
  const cookiePath = cookie.path || '/';
  return {
    url: `${protocol}://${domain}${cookiePath}`,
    name: cookie.name,
    value: cookie.value,
    ...(cookie.domain ? { domain: cookie.domain } : {}),
    ...(cookie.path ? { path: cookie.path } : {}),
    ...(cookie.secure ? { secure: true } : {}),
    ...(cookie.httpOnly ? { httpOnly: true } : {}),
    ...(cookie.sameSite ? { sameSite: cookie.sameSite } : {}),
    ...(typeof cookie.expirationDate === 'number'
      ? { expirationDate: cookie.expirationDate }
      : {}),
  };
}

function isCookieRecord(value: unknown): value is ProfileCookieRecord {
  if (!value || typeof value !== 'object') return false;
  const rec = value as Record<string, unknown>;
  return (
    typeof rec['url'] === 'string' &&
    /^https?:\/\//i.test(rec['url'].trim()) &&
    typeof rec['name'] === 'string' &&
    typeof rec['value'] === 'string' &&
    rec['url'].length < 2048 &&
    rec['name'].length < 256
  );
}

const FINGERPRINT_REPORT_SCRIPT = `(() => {
  const nav = navigator;
  const canvas = document.createElement('canvas');
  let canvasHash = 'unavailable';
  try {
    canvas.width = 220; canvas.height = 40;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.fillStyle = '#f60'; ctx.fillRect(0, 0, 220, 40);
      ctx.fillStyle = '#069'; ctx.font = '15px Arial';
      ctx.fillText('PrismX fingerprint probe', 4, 24);
      const data = ctx.getImageData(0, 0, 220, 40).data;
      let hash = 0;
      for (let i = 0; i < data.length; i += 97) hash = (hash * 31 + data[i]) | 0;
      canvasHash = String(hash);
    }
  } catch (err) { canvasHash = 'blocked'; }
  let webglVendor = '';
  let webglRenderer = '';
  try {
    const gl = document.createElement('canvas').getContext('webgl');
    if (gl) {
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      webglVendor = ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR);
      webglRenderer = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
    }
  } catch (err) {}
  return {
    userAgent: nav.userAgent,
    platform: nav.platform,
    languages: (nav.languages || []).join(','),
    hardwareConcurrency: nav.hardwareConcurrency,
    deviceMemory: nav.deviceMemory === undefined ? null : nav.deviceMemory,
    webdriver: Boolean(nav.webdriver),
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    webglVendor: String(webglVendor || ''),
    webglRenderer: String(webglRenderer || ''),
    screen: screen.width + 'x' + screen.height + '@' + (window.devicePixelRatio || 1),
    canvasHash,
    plugins: nav.plugins ? nav.plugins.length : 0,
    chromeRuntime: Boolean(window.chrome && window.chrome.runtime),
  };
})()`;

interface FingerprintReportRaw {
  userAgent?: string;
  platform?: string;
  languages?: string;
  hardwareConcurrency?: number;
  deviceMemory?: number | null;
  webdriver?: boolean;
  timezone?: string;
  webglVendor?: string;
  webglRenderer?: string;
  screen?: string;
  canvasHash?: string;
  plugins?: number;
  chromeRuntime?: boolean;
}

function buildFingerprintChecks(raw: FingerprintReportRaw): Array<{
  label: string;
  actual: string;
  expected?: string;
  ok: boolean;
}> {
  const ua = String(raw.userAgent || '');
  const renderer = String(raw.webglRenderer || '');
  const languages = String(raw.languages || '');
  return [
    {
      label: 'User-Agent 不含 Electron/Headless',
      actual: ua,
      ok: !/electron|headlesschrome|prismx/i.test(ua),
    },
    { label: 'navigator.webdriver = false', actual: String(Boolean(raw.webdriver)), ok: !raw.webdriver },
    { label: '插件列表非空（PDF 插件）', actual: String(raw.plugins ?? 0), ok: (raw.plugins ?? 0) > 0 },
    {
      label: 'WebGL 渲染器非软件模拟',
      actual: `${raw.webglVendor || '?'} / ${renderer || '?'}`,
      ok: Boolean(renderer) && !/swiftshader|software|angle \(google/i.test(renderer),
    },
    { label: '时区已设置（随出口 IP）', actual: String(raw.timezone || ''), ok: Boolean(raw.timezone) },
    {
      label: '语言列表与 Accept-Language 一致',
      actual: languages,
      ok: languages.split(',').filter(Boolean).length > 0,
    },
    {
      label: '硬件并发数合理 (2-32)',
      actual: String(raw.hardwareConcurrency ?? ''),
      ok: Number(raw.hardwareConcurrency) >= 2 && Number(raw.hardwareConcurrency) <= 32,
    },
    { label: 'window.chrome.runtime 存在', actual: String(Boolean(raw.chromeRuntime)), ok: Boolean(raw.chromeRuntime) },
    { label: 'Canvas 指纹可读（噪声已注入）', actual: String(raw.canvasHash || ''), ok: Boolean(raw.canvasHash) && raw.canvasHash !== 'blocked' },
  ];
}

function registerExtendedIpcHandlers(): void {
  // ----- Permissions -------------------------------------------------------
  ipcMain.handle('permissions:respond', (_event, id: string, allow: boolean, remember?: boolean) => {
    const pending = pendingPermissionPrompts.get(String(id));
    if (!pending) return;
    pendingPermissionPrompts.delete(String(id));
    pending.resolve(Boolean(allow), Boolean(remember));
  });

  // ----- Tabs: mute & fingerprint report ----------------------------------
  ipcMain.handle('tabs:setMuted', (event, tabId: string, muted: boolean) => {
    const ctx = getWindowContext(event);
    if (!ctx || typeof tabId !== 'string') return;
    ctx.tabManager.setTabMuted(tabId, Boolean(muted));
  });

  ipcMain.handle('tabs:fingerprintReport', async (event, tabId: string) => {
    const ctx = getWindowContext(event);
    if (!ctx) throw new Error('Browser window context not found');
    const { wc } = requireTabWebContents(tabId);
    const tab = ctx.tabManager.getTab(tabId);
    const raw = (await wc.executeJavaScript(FINGERPRINT_REPORT_SCRIPT)) as FingerprintReportRaw;
    const checks = buildFingerprintChecks(raw ?? {});
    const passed = checks.filter((check) => check.ok).length;
    const score = Math.round((passed / Math.max(1, checks.length)) * 100);
    return {
      url: tab?.url ?? wc.getURL(),
      checks,
      score,
      raw,
    };
  });

  // ----- History -----------------------------------------------------------
  ipcMain.handle('history:remove', (_event, idOrUrl: string) => {
    if (typeof idOrUrl !== 'string' || !idOrUrl) return;
    if (store.removeHistoryEntry(idOrUrl)) broadcastState();
  });

  // ----- Bookmark import / export ------------------------------------------
  ipcMain.handle('bookmarks:import', async (event) => {
    const win = getWindowContext(event)?.win ?? getFocusedOrAnyWindow();
    const options: Electron.OpenDialogOptions = {
      title: '导入书签 (Chrome / Edge / Firefox HTML)',
      properties: ['openFile'],
      filters: [
        { name: '书签 HTML', extensions: ['html', 'htm'] },
        { name: '所有文件', extensions: ['*'] },
      ],
    };
    const res = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    if (res.canceled || res.filePaths.length === 0) return { added: 0, canceled: true };
    let html = '';
    try {
      html = fs.readFileSync(res.filePaths[0], 'utf8');
    } catch (err) {
      throw new Error(`读取书签文件失败: ${err instanceof Error ? err.message : String(err)}`);
    }
    const parsed = parseBookmarksHtml(html);
    const existing = store.getBookmarks();
    const seen = new Set(existing.map((item) => item.url));
    const added: BookmarkItem[] = [];
    for (const item of parsed) {
      if (seen.has(item.url) || added.length >= 2000) continue;
      seen.add(item.url);
      added.push({
        id: `bm_${crypto.randomBytes(5).toString('hex')}`,
        title: item.title,
        url: item.url,
        createdAt: Date.now(),
      });
    }
    if (added.length > 0) {
      store.setBookmarks([...added, ...existing].slice(0, 5000));
      broadcastState();
      appendAppLog('info', `已导入 ${added.length} 个书签`);
    }
    return { added: added.length };
  });

  ipcMain.handle('bookmarks:export', async (event) => {
    const win = getWindowContext(event)?.win ?? getFocusedOrAnyWindow();
    const bookmarks = store.getBookmarks();
    if (bookmarks.length === 0) return { count: 0, canceled: true };
    const options: Electron.SaveDialogOptions = {
      title: '导出书签',
      defaultPath: `prismx-bookmarks-${new Date().toISOString().slice(0, 10)}.html`,
      filters: [{ name: '书签 HTML', extensions: ['html'] }],
    };
    const res = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options);
    if (res.canceled || !res.filePath) return { count: 0, canceled: true };
    fs.writeFileSync(res.filePath, serializeBookmarksHtml(bookmarks), 'utf8');
    return { count: bookmarks.length, savedPath: res.filePath };
  });

  // ----- Environments (profiles) ------------------------------------------
  ipcMain.handle('profiles:create', (_event, input: unknown) => {
    const rec = (input ?? {}) as Record<string, unknown>;
    const nodeId = typeof rec['nodeId'] === 'string' && rec['nodeId'].trim() ? rec['nodeId'].trim() : 'direct';
    const profile: BrowserProfile = {
      id: makeProfileId(),
      name: normalizeProfileName(rec['name']),
      ...(typeof rec['group'] === 'string' && rec['group'].trim()
        ? { group: rec['group'].trim().slice(0, 48) }
        : {}),
      ...(typeof rec['note'] === 'string' && rec['note'].trim()
        ? { note: rec['note'].trim().slice(0, 400) }
        : {}),
      nodeId,
      partition: '',
      fingerprintProtection: rec['fingerprintProtection'] === true,
      createdAt: Date.now(),
      runCount: 0,
    };
    profile.partition = `persist:tab-${profile.id.replace(/^prof_/, '')}`;
    store.setProfiles([profile, ...store.getProfiles()]);
    broadcastState();
    return profile;
  });

  ipcMain.handle('profiles:update', (_event, incoming: BrowserProfile) => {
    const profiles = store.getProfiles();
    const current = profiles.find((profile) => profile.id === incoming?.id);
    if (!current) throw new Error('未找到该环境');
    const next: BrowserProfile = {
      ...current,
      name: normalizeProfileName(incoming.name ?? current.name),
      nodeId:
        typeof incoming.nodeId === 'string' && incoming.nodeId.trim()
          ? incoming.nodeId.trim()
          : current.nodeId,
      fingerprintProtection:
        typeof incoming.fingerprintProtection === 'boolean'
          ? incoming.fingerprintProtection
          : current.fingerprintProtection,
      ...(typeof incoming.group === 'string' ? { group: incoming.group.trim().slice(0, 48) } : {}),
      ...(typeof incoming.note === 'string' ? { note: incoming.note.trim().slice(0, 400) } : {}),
      ...(typeof incoming.zoomFactor === 'number' && Number.isFinite(incoming.zoomFactor)
        ? { zoomFactor: Math.min(2, Math.max(0.5, Math.round(incoming.zoomFactor * 100) / 100)) }
        : {}),
      ...(incoming.fingerprint ? { fingerprint: incoming.fingerprint } : {}),
    };
    store.setProfiles(profiles.map((profile) => (profile.id === next.id ? next : profile)));
    broadcastState();
    return next;
  });

  ipcMain.handle('profiles:delete', (_event, profileId: string) => {
    const next = store.getProfiles().filter((profile) => profile.id !== profileId);
    if (next.length === store.getProfiles().length) return;
    store.setProfiles(next);
    broadcastState();
  });

  ipcMain.handle('profiles:launch', async (event, profileId: string, options?: { url?: string }) => {
    const ctx = getWindowContext(event) ?? firstWindowContext();
    if (!ctx) throw new Error('没有可用的浏览器窗口');
    const profile = resolveProfileForTab(profileId);
    if (!profile) throw new Error('未找到该环境');
    assertAssetConcurrency(profile.nodeId);
    const created = await ctx.tabManager.createTab({
      url: options?.url ? options.url : 'about:home',
      nodeId: profile.nodeId,
      partition: profile.partition,
      fingerprintProtection: profile.fingerprintProtection,
      ...(typeof profile.zoomFactor === 'number' ? { zoomFactor: profile.zoomFactor } : {}),
      ...(profile.fingerprint ? { fingerprint: profile.fingerprint } : {}),
      profileId: profile.id,
    });
    const updated: BrowserProfile = {
      ...profile,
      lastUsedAt: Date.now(),
      runCount: (profile.runCount ?? 0) + 1,
    };
    store.setProfiles(store.getProfiles().map((item) => (item.id === profile.id ? updated : item)));
    const boundAsset = findAssetByRuntimeId(profile.nodeId);
    if (boundAsset) {
      recordAssetAudit(boundAsset, 'bind', {
        profileId: profile.id,
        profileName: profile.name,
        tabId: created.id,
        detail: `环境「${profile.name}」使用该出口`,
      });
    }
    ensureTargetExitIpInBackground(profile.nodeId);
    broadcastState();
    return created;
  });

  ipcMain.handle('profiles:exportCookies', async (event, profileId: string): Promise<ProfileCookieTransferResult> => {
    const profile = resolveProfileForTab(profileId);
    if (!profile) throw new Error('未找到该环境');
    const win = getWindowContext(event)?.win ?? getFocusedOrAnyWindow();
    const ses = session.fromPartition(profile.partition);
    const cookies = await ses.cookies.get({});
    const records = cookies.map(cookieToRecord);
    const options: Electron.SaveDialogOptions = {
      title: `导出环境 Cookie · ${profile.name}`,
      defaultPath: `prismx-cookies-${profile.name.replace(/[\\/:*?"<>|]/g, '_')}.json`,
      filters: [{ name: 'JSON', extensions: ['json'] }],
    };
    const res = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options);
    if (res.canceled || !res.filePath) return { count: records.length, canceled: true };
    fs.writeFileSync(
      res.filePath,
      JSON.stringify({ file: 'prismx-cookies', version: 1, profile: profile.name, cookies: records }, null, 2),
      'utf8'
    );
    return { count: records.length, savedPath: res.filePath };
  });

  ipcMain.handle('profiles:importCookies', async (event, profileId: string): Promise<ProfileCookieTransferResult> => {
    const profile = resolveProfileForTab(profileId);
    if (!profile) throw new Error('未找到该环境');
    const win = getWindowContext(event)?.win ?? getFocusedOrAnyWindow();
    const options: Electron.OpenDialogOptions = {
      title: `导入环境 Cookie · ${profile.name}`,
      properties: ['openFile'],
      filters: [{ name: 'JSON', extensions: ['json'] }],
    };
    const res = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    if (res.canceled || res.filePaths.length === 0) return { count: 0, canceled: true };
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(res.filePaths[0], 'utf8'));
    } catch (err) {
      throw new Error(`Cookie 文件不是合法 JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
    const rawList = Array.isArray(parsed)
      ? parsed
      : Array.isArray((parsed as { cookies?: unknown[] })?.cookies)
        ? (parsed as { cookies: unknown[] }).cookies
        : [];
    const ses = session.fromPartition(profile.partition);
    let imported = 0;
    for (const entry of rawList) {
      if (!isCookieRecord(entry)) continue;
      try {
        await ses.cookies.set({
          url: entry.url,
          name: entry.name,
          value: entry.value,
          ...(entry.domain ? { domain: entry.domain } : {}),
          ...(entry.path ? { path: entry.path } : {}),
          ...(typeof entry.secure === 'boolean' ? { secure: entry.secure } : {}),
          ...(typeof entry.httpOnly === 'boolean' ? { httpOnly: entry.httpOnly } : {}),
          ...(entry.sameSite ? { sameSite: entry.sameSite } : {}),
          ...(typeof entry.expirationDate === 'number'
            ? { expirationDate: entry.expirationDate }
            : {}),
        });
        imported += 1;
      } catch {
        // A single rejected cookie must not abort the import.
      }
      if (imported >= 5000) break;
    }
    appendAppLog('info', `已向环境「${profile.name}」导入 ${imported} 条 Cookie`);
    return { count: imported };
  });

  ipcMain.handle('profiles:export', async (event) => {
    const win = getWindowContext(event)?.win ?? getFocusedOrAnyWindow();
    const profiles = store.getProfiles();
    const options: Electron.SaveDialogOptions = {
      title: '导出环境配置',
      defaultPath: `prismx-profiles-${new Date().toISOString().slice(0, 10)}.json`,
      filters: [{ name: 'JSON', extensions: ['json'] }],
    };
    const res = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options);
    if (res.canceled || !res.filePath) return { count: 0, canceled: true };
    fs.writeFileSync(
      res.filePath,
      JSON.stringify({ file: 'prismx-profiles', version: 1, exportedAt: Date.now(), profiles }, null, 2),
      'utf8'
    );
    return { count: profiles.length, savedPath: res.filePath };
  });

  ipcMain.handle('profiles:import', async (event, mode?: 'merge' | 'replace') => {
    const win = getWindowContext(event)?.win ?? getFocusedOrAnyWindow();
    const options: Electron.OpenDialogOptions = {
      title: '导入环境配置',
      properties: ['openFile'],
      filters: [{ name: 'JSON', extensions: ['json'] }],
    };
    const res = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    if (res.canceled || res.filePaths.length === 0) return { added: 0, updated: 0, canceled: true };
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(res.filePaths[0], 'utf8'));
    } catch (err) {
      throw new Error(`环境文件不是合法 JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
    const rawList: unknown[] = Array.isArray(parsed)
      ? parsed
      : Array.isArray((parsed as { profiles?: unknown[] })?.profiles)
        ? (parsed as { profiles: unknown[] }).profiles
        : [];
    const incoming: BrowserProfile[] = [];
    for (const entry of rawList) {
      if (!entry || typeof entry !== 'object') continue;
      const rec = entry as Partial<BrowserProfile>;
      const id = typeof rec.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(rec.id) ? rec.id : makeProfileId();
      incoming.push({
        id,
        name: normalizeProfileName(rec.name),
        ...(typeof rec.group === 'string' && rec.group.trim() ? { group: rec.group.trim().slice(0, 48) } : {}),
        ...(typeof rec.note === 'string' && rec.note.trim() ? { note: rec.note.trim().slice(0, 400) } : {}),
        nodeId: typeof rec.nodeId === 'string' && rec.nodeId.trim() ? rec.nodeId.trim() : 'direct',
        partition:
          typeof rec.partition === 'string' && /^persist:tab-[A-Za-z0-9_-]{1,80}$/.test(rec.partition)
            ? rec.partition
            : `persist:tab-${id.replace(/^prof_/, '')}`,
        fingerprintProtection: Boolean(rec.fingerprintProtection),
        ...(typeof rec.zoomFactor === 'number' ? { zoomFactor: rec.zoomFactor } : {}),
        ...(rec.fingerprint && typeof rec.fingerprint === 'object' ? { fingerprint: rec.fingerprint } : {}),
        createdAt: typeof rec.createdAt === 'number' ? rec.createdAt : Date.now(),
        ...(typeof rec.lastUsedAt === 'number' ? { lastUsedAt: rec.lastUsedAt } : {}),
        runCount: 0,
      });
      if (incoming.length >= 500) break;
    }
    const existing = mode === 'replace' ? [] : store.getProfiles();
    const byId = new Map(existing.map((profile) => [profile.id, profile]));
    let added = 0;
    let updated = 0;
    for (const profile of incoming) {
      if (byId.has(profile.id)) {
        byId.set(profile.id, { ...byId.get(profile.id)!, ...profile });
        updated += 1;
      } else {
        byId.set(profile.id, profile);
        added += 1;
      }
    }
    store.setProfiles([...byId.values()]);
    broadcastState();
    return { added, updated };
  });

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
      const existing = store.getProxyAssets();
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
        store.setProxyAssets([...existing, ...created], true);
        invalidateRuntimeNodes();
        if (singbox.getStatus().browserCoreRunning) {
          await syncBrowserCoreAndTabs();
        } else {
          broadcastState();
        }
        for (const asset of created.slice(0, 30)) {
          recordAssetAudit(asset, 'create', {
            silent: true,
            detail: `${asset.server}:${asset.port}`,
          });
        }
        broadcastState();
        appendAppLog('info', `已导入 ${created.length} 个代理资产`);
      } else {
        broadcastState();
      }
      return { added: created.length, skipped, errors: parsed.errors };
    }
  );

  ipcMain.handle('assets:update', (_event, incoming: ProxyAsset) => {
    const assets = store.getProxyAssets();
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
    store.setProxyAssets(assets.map((asset) => (asset.id === next.id ? next : asset)), true);
    if (current.status !== next.status) {
      if (next.status === 'paused') recordAssetAudit(next, 'pause');
      else if (next.status === 'active') recordAssetAudit(next, 'resume');
    }
    invalidateRuntimeNodes();
    if (singbox.getStatus().browserCoreRunning) {
      void syncBrowserCoreAndTabs().catch(() => {});
    } else {
      broadcastState();
    }
    return next;
  });

  ipcMain.handle('assets:delete', async (_event, assetId: string) => {
    const assets = store.getProxyAssets();
    const next = assets.filter((asset) => asset.id !== assetId);
    if (next.length === assets.length) return;
    const removedAsset = assets.find((asset) => asset.id === assetId);
    store.setProxyAssets(next, true);
    if (removedAsset) recordAssetAudit(removedAsset, 'delete', { detail: '资产已删除' });
    invalidateRuntimeNodes();
    const nodeId = assetRuntimeNodeId(assetId);
    for (const ctx of windows.values()) {
      for (const tab of ctx.tabManager.getTabsState().tabs) {
        if (tab.nodeId === nodeId) {
          await ctx.tabManager.setTabNode(tab.id, 'direct', false);
        }
      }
    }
    if (singbox.getStatus().browserCoreRunning) {
      await syncBrowserCoreAndTabs();
    } else {
      broadcastState();
    }
  });

  ipcMain.handle('assets:test', async (_event, assetId: string) => {
    const asset = store.getProxyAssets().find((item) => item.id === assetId);
    if (!asset) throw new Error('未找到该代理资产');
    invalidateRuntimeNodes();
    const nodes = getRuntimeNodes();
    const target = nodes.find((node) => node.id === assetRuntimeNodeId(asset.id));
    if (!target) {
      throw new Error(
        isAssetUsable(asset) ? '该资产当前不可用（节点配置无效）' : '该资产已暂停或过期，无法测试',
      );
    }
    if (!singbox.getStatus().browserCoreRunning) {
      await singbox.startBrowserCore(nodes);
    }
    const updated = await testProxyNode(target);
    const next = applyNodeHealthToAsset(asset, updated);
    store.setProxyAssets(
      store.getProxyAssets().map((item) => (item.id === asset.id ? next : item)),
      true,
    );
    invalidateRuntimeNodes();
    recordAssetAudit(next, 'test', {
      ok: !updated.testError,
      detail: updated.testError
        ? updated.testError
        : `${typeof updated.latencyMs === 'number' ? `${Math.round(updated.latencyMs)}ms` : 'ok'}${updated.exitIp ? ` · ${updated.exitIp}` : ''}`,
    });
    maybeRotateAfterFailure(next);
    broadcastState();
    return next;
  });

  ipcMain.handle('assets:testAll', async () => {
    invalidateRuntimeNodes();
    const nodes = getRuntimeNodes();
    const assetNodes = nodes.filter((node) => isAssetNodeId(node.id));
    if (assetNodes.length === 0) return { tested: 0, failed: 0 };
    if (!singbox.getStatus().browserCoreRunning) {
      await singbox.startBrowserCore(nodes);
    }
    broadcastTestProgress({ running: true, completed: 0, total: assetNodes.length });
    let completed = 0;
    const results = await testProxyNodes(assetNodes, {
      concurrency: 16,
      timeoutMs: 4500,
      exitIpTimeoutMs: 3000,
      lookupExitIp: true,
      onProgress: (_node, done) => {
        completed = done;
        broadcastTestProgress({ running: true, completed: done, total: assetNodes.length });
      },
    }).finally(() =>
      broadcastTestProgress({ running: false, completed, total: assetNodes.length }),
    );

    const byId = new Map(results.map((node) => [node.id, node]));
    updateAssetsFromNodeMap(byId);
    // Audit + failure-driven rotation only for assets that actually failed.
    for (const asset of store.getProxyAssets()) {
      const node = byId.get(assetRuntimeNodeId(asset.id));
      if (!node?.testError) continue;
      recordAssetAudit(asset, 'test', {
        ok: false,
        silent: true,
        detail: node.testError,
      });
      maybeRotateAfterFailure(asset);
    }
    store.schedulePersist(500);
    broadcastState();
    return {
      tested: results.length,
      failed: results.filter((node) => Boolean(node.testError)).length,
    };
  });

  ipcMain.handle('assets:rotate', async (_event, assetId: string) => {
    const rotated = await rotateAssetsAndRestart([assetId], 'manual');
    if (rotated.length === 0) {
      const asset = store.getProxyAssets().find((item) => item.id === assetId);
      throw new Error(asset ? '换 IP 失败，请查看审计日志' : '未找到该代理资产');
    }
    return rotated[0];
  });

  ipcMain.handle('assetAudit:clear', () => {
    store.clearAssetAudit();
    broadcastState();
  });

  ipcMain.handle(
    'profiles:launchBatch',
    async (event, profileIds: string[]): Promise<{ opened: number; errors: string[] }> => {
      const ctx = getWindowContext(event) ?? firstWindowContext();
      if (!ctx) throw new Error('没有可用的浏览器窗口');
      const ids = Array.isArray(profileIds)
        ? [...new Set(profileIds.filter((id) => typeof id === 'string' && id.trim()))].slice(0, 20)
        : [];
      if (ids.length === 0) return { opened: 0, errors: ['没有选择环境'] };

      let opened = 0;
      const errors: string[] = [];
      const touched = new Set<string>();

      for (const profileId of ids) {
        const profile = resolveProfileForTab(profileId);
        if (!profile) {
          errors.push(`未找到环境 ${profileId.slice(0, 24)}`);
          continue;
        }
        try {
          assertAssetConcurrency(profile.nodeId);
          const created = await ctx.tabManager.createTab({
            url: 'about:home',
            nodeId: profile.nodeId,
            partition: profile.partition,
            fingerprintProtection: profile.fingerprintProtection,
            ...(typeof profile.zoomFactor === 'number' ? { zoomFactor: profile.zoomFactor } : {}),
            ...(profile.fingerprint ? { fingerprint: profile.fingerprint } : {}),
            profileId: profile.id,
            background: true,
          });
          touched.add(profile.id);
          const boundAsset = findAssetByRuntimeId(profile.nodeId);
          if (boundAsset) {
            recordAssetAudit(boundAsset, 'bind', {
              silent: true,
              profileId: profile.id,
              profileName: profile.name,
              tabId: created.id,
              detail: '批量打开',
            });
          }
          opened += 1;
        } catch (error) {
          errors.push(
            `${profile.name}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }

      if (touched.size > 0) {
        store.setProfiles(
          store.getProfiles().map((item) =>
            touched.has(item.id)
              ? { ...item, lastUsedAt: Date.now(), runCount: (item.runCount ?? 0) + 1 }
              : item,
          ),
          true,
        );
      }
      broadcastState();
      if (opened > 0) {
        appendAppLog('info', `已批量打开 ${opened} 个环境`);
      }
      return { opened, errors };
    }
  );

  ipcMain.handle(
    'profiles:createBatch',
    (
      _event,
      input: {
        count: number;
        namePrefix: string;
        nodeId?: string;
        fingerprintProtection?: boolean;
        group?: string;
      }
    ) => {
      const count = Math.min(100, Math.max(1, Math.round(Number(input?.count) || 1)));
      const prefix = (typeof input?.namePrefix === 'string' && input.namePrefix.trim()
        ? input.namePrefix.trim()
        : '环境'
      ).slice(0, 60);
      const nodeId =
        typeof input?.nodeId === 'string' && input.nodeId.trim() ? input.nodeId.trim() : 'direct';
      const group =
        typeof input?.group === 'string' && input.group.trim()
          ? input.group.trim().slice(0, 48)
          : undefined;
      const now = Date.now();
      const created: BrowserProfile[] = [];
      for (let index = 1; index <= count; index += 1) {
        const id = makeProfileId();
        created.push({
          id,
          name: `${prefix}-${String(index).padStart(2, '0')}`,
          ...(group ? { group } : {}),
          nodeId,
          partition: `persist:tab-${id.replace(/^prof_/, '')}`,
          fingerprintProtection: Boolean(input?.fingerprintProtection),
          createdAt: now,
          runCount: 0,
        });
      }
      store.setProfiles([...created, ...store.getProfiles()]);
      broadcastState();
      appendAppLog('info', `已批量创建 ${created.length} 个环境（出口：${nodeId}）`);
      return { created: created.length, profiles: created };
    }
  );

  ipcMain.handle('assets:export', async (event) => {
    const win = getWindowContext(event)?.win ?? getFocusedOrAnyWindow();
    const assets = store.getProxyAssets();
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
}

function registerIpcHandlers(): void {
  ipcMain.handle('app:getState', () => buildSnapshot());
  ipcMain.handle('app:getLogs', () => singbox.getLogs());
  ipcMain.handle('app:clearLogs', () => {
    singbox.clearLogs();
  });
  ipcMain.handle('tun:getConfigPreview', () =>
    singbox.getTunConfigPreview(getRuntimeNodes(), store.getAppRules(), store.getTunSettings())
  );
  ipcMain.handle('core:restartBrowser', async () => {
    await startBrowserCoreSafely();
    return singbox.getStatus();
  });

  ipcMain.handle(
    'nodes:import',
    async (_event, input: string, defaultBareProtocol?: 'socks' | 'http') => {
      const existing = getRuntimeNodes();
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
          const payload = await fetchSubscriptionPayload(subUrl);
          const parsedSub = parseProxyInput(payload, usedPorts, subId, defaultBareProtocol || 'socks');
          sub.updatedAt = Date.now();
          sub.nodeCount = parsedSub.nodes.length;
          if (parsedSub.nodes.length === 0 && parsedSub.errors.length > 0) {
            sub.lastError = parsedSub.errors[0];
          }
          store.setSubscriptions([...store.getSubscriptions(), sub]);
          addedNodes.push(...parsedSub.nodes);
          errors.push(...parsedSub.errors);
          appendAppLog('info', `已从订阅 ${subName} 导入 ${parsedSub.nodes.length} 个节点`);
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
        store.setNodes([...store.getNodes(), ...addedNodes]);
        await syncBrowserCoreAndTabs();
        appendAppLog('info', `共导入 ${addedNodes.length} 个代理节点`);
      } else {
        broadcastState();
      }
      return {
        added: addedNodes,
        errors,
      };
    }
  );

  ipcMain.handle('nodes:delete', async (_event, nodeId: string) => {
    if (isAssetNodeId(nodeId)) {
      const asset = findAssetByRuntimeId(nodeId);
      if (asset) {
        store.setProxyAssets(store.getProxyAssets().filter((item) => item.id !== asset.id), true);
        invalidateRuntimeNodes();
        await syncBrowserCoreAndTabs();
      }
      return;
    }
    const nextNodes = store.getNodes().filter((n) => n.id !== nodeId);
    store.setNodes(nextNodes);

    const tun = store.getTunSettings();
    if (tun.defaultOutbound === nodeId) {
      store.setTunSettings({ defaultOutbound: 'direct' });
    }

    for (const ctx of windows.values()) {
      for (const tab of ctx.tabManager.getTabsState().tabs) {
        if (tab.nodeId === nodeId) {
          await ctx.tabManager.setTabNode(tab.id, 'direct', false);
        }
      }
    }

    await syncBrowserCoreAndTabs();
  });

  ipcMain.handle('nodes:clearAll', async () => {
    store.setNodes([]);
    store.setTunSettings({ defaultOutbound: 'direct' });
    for (const ctx of windows.values()) {
      for (const tab of ctx.tabManager.getTabsState().tabs) {
        if (tab.nodeId !== 'direct') {
          await ctx.tabManager.setTabNode(tab.id, 'direct', false);
        }
      }
    }
    await syncBrowserCoreAndTabs();
  });

  ipcMain.handle('nodes:testOne', async (_event, nodeId: string) => {
    const nodes = getRuntimeNodes();
    const target = nodes.find((n) => n.id === nodeId);
    if (!target) return null;

    if (!singbox.getStatus().browserCoreRunning && nodes.length > 0) {
      await singbox.startBrowserCore(nodes);
    }

    const tunSettings = store.getTunSettings();
    const appRules = store.getAppRules();
    const beforeTunSig = computeResolvedTunSignature(nodes, appRules, tunSettings.defaultOutbound);

    const updated = await testProxyNode(target);
    const asset = findAssetByRuntimeId(nodeId);
    let merged = store.getNodes();
    if (asset) {
      const nextAsset = applyNodeHealthToAsset(asset, updated);
      touchAsset(asset.id, { health: nextAsset.health, status: nextAsset.status });
      merged = getRuntimeNodes();
    } else {
      merged = store.getNodes().map((n) => (n.id === nodeId ? updated : n));
      store.setNodes(merged);
    }
    const afterTunSig = computeResolvedTunSignature(merged, appRules, tunSettings.defaultOutbound);
    for (const ctx of windows.values()) {
      await ctx.tabManager.refreshProxiesForNodes();
    }
    if (singbox.getStatus().tunRunning && afterTunSig !== beforeTunSig) {
      await singbox.reloadTun(merged, appRules, tunSettings).catch(() => {});
    }
    broadcastState();
    return updated;
  });

  ipcMain.handle('nodes:testSpeed', async (_event, nodeId: string) => {
    const nodes = getRuntimeNodes();
    const target = nodes.find((n) => n.id === nodeId);
    if (!target) return null;

    if (!singbox.getStatus().browserCoreRunning && nodes.length > 0) {
      await singbox.startBrowserCore(nodes);
    }

    const updated = await measureNodeDownloadSpeed(target);
    const asset = findAssetByRuntimeId(nodeId);
    if (asset) {
      const nextAsset = applyNodeHealthToAsset(asset, updated);
      touchAsset(asset.id, { health: nextAsset.health, status: nextAsset.status });
    } else {
      store.setNodes(store.getNodes().map((n) => (n.id === nodeId ? updated : n)));
    }
    for (const ctx of windows.values()) {
      await ctx.tabManager.refreshProxiesForNodes();
    }
    broadcastState();
    return updated;
  });

  ipcMain.handle('nodes:lookupExitIp', async (_event, nodeIdOrTarget: string) => {
    const resolved = resolveTargetNode(getRuntimeNodes(), nodeIdOrTarget);
    if (!resolved) return null;
    if (resolved.exitIp) return resolved;
    return await lookupNodeExitIpDeduped(resolved.id);
  });

  ipcMain.handle('nodes:testAll', async () => {
    const nodes = getRuntimeNodes();
    if (nodes.length === 0) return [];

    if (activeTestAbort) {
      activeTestAbort.abort();
      activeTestAbort = null;
    }

    if (!singbox.getStatus().browserCoreRunning) {
      await singbox.startBrowserCore(nodes);
    }

    const controller = new AbortController();
    activeTestAbort = controller;
    const total = nodes.length;
    broadcastTestProgress({ running: true, completed: 0, total });

    let lastBroadcastAt = 0;
    const nodeMap = new Map(nodes.map((n) => [n.id, n]));

    try {
      const results = await testProxyNodes(nodes, {
        concurrency: 24,
        timeoutMs: 4000,
        exitIpTimeoutMs: 2800,
        lookupExitIp: true,
        signal: controller.signal,
        onProgress: (updatedNode, completed) => {
          nodeMap.set(updatedNode.id, updatedNode);
          broadcastTestProgress({ running: true, completed, total });
          const now = Date.now();
          if (now - lastBroadcastAt >= 300 || completed === total) {
            lastBroadcastAt = now;
            const mergedSnapshot = store.getNodes().map((n) => nodeMap.get(n.id) ?? n);
            store.setNodes(mergedSnapshot, false);
            updateAssetsFromNodeMap(nodeMap);
            broadcastState();
          }
        },
      });

      const resultMap = new Map(results.map((r) => [r.id, r]));
      const merged = store.getNodes().map((n) => resultMap.get(n.id) ?? n);
      store.setNodes(merged, true);
      updateAssetsFromNodeMap(resultMap);
      store.schedulePersist(500);
      for (const ctx of windows.values()) {
        await ctx.tabManager.refreshProxiesForNodes();
      }
      broadcastState();
      return getRuntimeNodes();
    } finally {
      if (activeTestAbort === controller) {
        activeTestAbort = null;
      }
      broadcastTestProgress({ running: false, completed: total, total });
    }
  });

  ipcMain.handle('nodes:cancelTestAll', () => {
    if (activeTestAbort) {
      activeTestAbort.abort();
      activeTestAbort = null;
    }
  });

  ipcMain.handle('subs:add', async (_event, name: string, url: string) => {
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
      const payload = await fetchSubscriptionPayload(cleanUrl);
      const existing = getRuntimeNodes();
      const usedPorts = new Set(existing.map((n) => n.localPort));
      const parsed = parseProxyInput(payload, usedPorts, subId);

      sub.updatedAt = Date.now();
      sub.nodeCount = parsed.nodes.length;
      if (parsed.nodes.length === 0 && parsed.errors.length > 0) {
        sub.lastError = parsed.errors[0];
      }

      store.setSubscriptions([...store.getSubscriptions(), sub]);
      if (parsed.nodes.length > 0) {
        store.setNodes([...store.getNodes(), ...parsed.nodes]);
        await syncBrowserCoreAndTabs();
      } else {
        broadcastState();
      }
      return { subscription: sub, added: parsed.nodes.length, errors: parsed.errors };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      sub.lastError = msg;
      store.setSubscriptions([...store.getSubscriptions(), sub]);
      broadcastState();
      return { subscription: sub, added: 0, errors: [msg] };
    }
  });

  ipcMain.handle('subs:refresh', async (_event, subId: string) => {
    const res = await refreshSingleSubscription(subId, false);
    return { subscription: res.subscription, added: res.added, errors: res.errors };
  });

  ipcMain.handle('subs:refreshAll', async () => {
    const subs = store.getSubscriptions();
    const notices: SubscriptionRefreshNotice[] = [];
    for (const sub of subs) {
      try {
        const res = await refreshSingleSubscription(sub.id, false);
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
    store.setSubscriptions(store.getSubscriptions().filter((s) => s.id !== subId));
    if (deleteNodes) {
      store.setNodes(store.getNodes().filter((n) => n.subscriptionId !== subId));
      await syncBrowserCoreAndTabs();
    } else {
      broadcastState();
    }
  });

  // Browser Tabs & Edge Tools (scoped per BrowserWindow)
  ipcMain.on('stealth:getTabScript', (event) => {
    for (const ctx of windows.values()) {
      if (ctx.win.isDestroyed()) continue;
      const script = ctx.tabManager.getInjectionScriptForWebContents(event.sender.id);
      if (script !== null) {
        event.returnValue = script;
        return;
      }
    }
    event.returnValue = null;
  });
  ipcMain.handle('tabs:getAll', (event) => {
    const ctx = getWindowContext(event);
    return ctx ? ctx.tabManager.getTabsState() : { tabs: [], activeTabId: null, splitTabId: null };
  });
  ipcMain.handle(
    'tabs:create',
    async (
      event,
      options?: {
        url?: string;
        nodeId?: string;
        incognito?: boolean;
        partition?: string;
        background?: boolean;
        fingerprintProtection?: boolean;
        zoomFactor?: number;
        inheritFromTabId?: string;
        insertAfterTabId?: string;
        profileId?: string;
      }
    ) => {
      const ctx = getWindowContext(event);
      if (!ctx) throw new Error('Browser window context not found');
      const rawPartition = typeof options?.partition === 'string' ? options.partition.trim() : '';
      const safePartition =
        /^persist:tab-[a-zA-Z0-9_-]{1,80}$/.test(rawPartition) && !options?.incognito
          ? rawPartition
          : undefined;
      const safeZoom =
        typeof options?.zoomFactor === 'number' && Number.isFinite(options.zoomFactor)
          ? Math.min(3, Math.max(0.25, Math.round(options.zoomFactor * 100) / 100))
          : undefined;
      const safeInheritId =
        typeof options?.inheritFromTabId === 'string' &&
        /^[a-zA-Z0-9_-]{1,64}$/.test(options.inheritFromTabId.trim())
          ? options.inheritFromTabId.trim()
          : undefined;
      const safeInsertAfterId =
        typeof options?.insertAfterTabId === 'string' &&
        /^[a-zA-Z0-9_-]{1,64}$/.test(options.insertAfterTabId.trim())
          ? options.insertAfterTabId.trim()
          : undefined;
      const safeProfileId =
        typeof options?.profileId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(options.profileId.trim())
          ? options.profileId.trim()
          : undefined;
      const profile = resolveProfileForTab(safeProfileId);
      assertAssetConcurrency(options?.nodeId ?? profile?.nodeId);
      const created = await ctx.tabManager.createTab({
        url: options?.url,
        nodeId: options?.nodeId,
        ...(typeof options?.incognito === 'boolean' ? { incognito: options.incognito } : {}),
        ...(typeof options?.background === 'boolean' ? { background: options.background } : {}),
        ...(safePartition ? { partition: safePartition } : {}),
        ...(typeof options?.fingerprintProtection === 'boolean'
          ? { fingerprintProtection: options.fingerprintProtection }
          : {}),
        ...(typeof safeZoom === 'number' ? { zoomFactor: safeZoom } : {}),
        ...(safeInheritId ? { inheritFromTabId: safeInheritId } : {}),
        ...(safeInsertAfterId ? { insertAfterTabId: safeInsertAfterId } : {}),
        ...(profile ? { profileId: profile.id } : {}),
        ...(profile?.fingerprint ? { fingerprint: profile.fingerprint } : {}),
      });
      ensureTargetExitIpInBackground(created.nodeId);
      ensureTargetFreshInBackground(created.nodeId);
      return created;
    }
  );
  ipcMain.handle('tabs:close', (event, tabId: string) => {
    const ctx = getWindowContext(event);
    if (!ctx) return;
    closeTabInContext(ctx, tabId);
  });
  ipcMain.handle('tabs:reopenClosed', async (event) => {
    const ctx = getWindowContext(event);
    if (!ctx) return null;
    const reopened = await ctx.tabManager.reopenLastClosedTab();
    if (reopened) {
      ensureTargetExitIpInBackground(reopened.nodeId);
    }
    return reopened;
  });
  ipcMain.handle('tabs:activate', (event, tabId: string) => {
    const ctx = getWindowContext(event);
    if (!ctx) return;
    ctx.tabManager.activateTab(tabId);
    const active = ctx.tabManager.getTabsState().tabs.find((t) => t.id === tabId);
    ensureTargetExitIpInBackground(active?.nodeId);
  });
  ipcMain.handle('tabs:navigate', (event, tabId: string, urlOrQuery: string) =>
    getWindowContext(event)?.tabManager.navigate(tabId, urlOrQuery)
  );
  ipcMain.handle('tabs:goBack', (event, tabId: string) => {
    getWindowContext(event)?.tabManager.goBack(tabId);
  });
  ipcMain.handle('tabs:goForward', (event, tabId: string) => {
    getWindowContext(event)?.tabManager.goForward(tabId);
  });
  ipcMain.handle('tabs:reload', (event, tabId: string, ignoreCache?: boolean) => {
    getWindowContext(event)?.tabManager.reload(tabId, Boolean(ignoreCache));
  });
  ipcMain.handle('tabs:stop', (event, tabId: string) => {
    getWindowContext(event)?.tabManager.stop(tabId);
  });
  ipcMain.handle(
    'tabs:setNode',
    async (event, tabId: string, nodeId: string, reloadAfter?: boolean) => {
      await getWindowContext(event)?.tabManager.setTabNode(tabId, nodeId, reloadAfter);
      ensureTargetExitIpInBackground(nodeId);
      ensureTargetFreshInBackground(nodeId);
    }
  );
  ipcMain.handle(
    'tabs:setFingerprint',
    async (event, tabId: string, enabled: boolean, reloadAfter?: boolean) => {
      await getWindowContext(event)?.tabManager.setTabFingerprint(tabId, enabled, reloadAfter);
    }
  );
  ipcMain.handle('tabs:clearData', (event, tabId: string) =>
    getWindowContext(event)?.tabManager.clearTabData(tabId)
  );
  ipcMain.handle('tabs:openDevTools', (event, tabId: string) => {
    getWindowContext(event)?.tabManager.openDevTools(tabId);
  });
  ipcMain.handle('tabs:setZoom', (event, tabId: string, zoomFactor: number) =>
    getWindowContext(event)?.tabManager.setTabZoom(tabId, zoomFactor) ?? 1
  );
  ipcMain.handle(
    'tabs:findInPage',
    (event, tabId: string, text: string, options?: { forward?: boolean; findNext?: boolean }) => {
      getWindowContext(event)?.tabManager.findInPage(tabId, text, options);
    }
  );
  ipcMain.handle('tabs:stopFindInPage', (event, tabId: string) => {
    getWindowContext(event)?.tabManager.stopFindInPage(tabId);
  });
  ipcMain.handle('tabs:print', (event, tabId: string) => {
    getWindowContext(event)?.tabManager.printTab(tabId);
  });
  ipcMain.handle('tabs:screenshot', async (event, tabId: string) => {
    const ctx = getWindowContext(event);
    if (!ctx) return { copied: false };
    const img = await ctx.tabManager.captureScreenshot(tabId);
    if (!img) return { copied: false };
    clipboard.writeImage(img);
    const res = await dialog.showSaveDialog(ctx.win, {
      title: '保存网页截图',
      defaultPath: `screenshot-${Date.now()}.png`,
      filters: [{ name: 'PNG 图片', extensions: ['png'] }],
    });
    if (!res.canceled && res.filePath) {
      fs.writeFileSync(res.filePath, img.toPNG());
      return { savedPath: res.filePath, copied: true };
    }
    return { copied: true };
  });
  ipcMain.handle('tabs:setSplit', (event, tabId: string | null) => {
    getWindowContext(event)?.tabManager.setSplitTab(tabId);
  });
  ipcMain.handle('tabs:setSplitBounds', (event, left: ViewportBounds, right: ViewportBounds) => {
    getWindowContext(event)?.tabManager.setSplitBounds(left, right);
  });
  ipcMain.handle('tabs:setBounds', (event, bounds: ViewportBounds) => {
    getWindowContext(event)?.tabManager.setViewportBounds(bounds);
  });
  ipcMain.handle('tabs:setVisible', (event, visible: boolean) => {
    getWindowContext(event)?.tabManager.setBrowserVisible(visible);
  });
  ipcMain.handle('tabs:reorder', (event, fromIndex: number, toIndex: number) => {
    getWindowContext(event)?.tabManager.reorderTabs(fromIndex, toIndex);
  });
  ipcMain.handle('tabs:dragMove', (event, dragging: boolean) => {
    const srcCtx = getWindowContext(event);
    if (!dragging || !srcCtx) {
      sendToAllWindows('events:tabDropHighlight', false);
      return;
    }

    const pt = screen.getCursorScreenPoint();
    for (const targetCtx of windows.values()) {
      if (targetCtx === srcCtx || targetCtx.win.isDestroyed()) {
        safeSend(targetCtx.win, 'events:tabDropHighlight', false);
        continue;
      }
      const b = targetCtx.win.getBounds();
      const hit =
        pt.x >= b.x && pt.x <= b.x + b.width && pt.y >= b.y - 24 && pt.y <= b.y + 96;
      safeSend(targetCtx.win, 'events:tabDropHighlight', hit);
    }
  });
  ipcMain.handle(
    'tabs:detachToWindow',
    async (event, tabId: string, screenX?: number, screenY?: number) => {
      sendToAllWindows('events:tabDropHighlight', false);

      const srcCtx = getWindowContext(event);
      if (!srcCtx) return;

      const hasPointerDrop = typeof screenX === 'number' && typeof screenY === 'number';
      const cursorPt = hasPointerDrop ? screen.getCursorScreenPoint() : null;

      // Check if cursor landed inside another window's top bar to dock/merge into it
      if (cursorPt) {
        for (const targetCtx of windows.values()) {
          if (targetCtx === srcCtx || targetCtx.win.isDestroyed()) continue;
          const b = targetCtx.win.getBounds();
          if (
            cursorPt.x >= b.x &&
            cursorPt.x <= b.x + b.width &&
            cursorPt.y >= b.y - 24 &&
            cursorPt.y <= b.y + 96
          ) {
            const detached = srcCtx.tabManager.detachTab(tabId);
            if (!detached) return;
            targetCtx.tabManager.adoptTab(detached, true);
            if (targetCtx.win.isMinimized()) targetCtx.win.restore();
            targetCtx.win.focus();
            if (srcCtx.tabManager.getTabsState().tabs.length === 0) {
              srcCtx.win.close();
            }
            return;
          }
        }
      }

      // Tear off into a brand-new standalone BrowserWindow
      await detachTabToStandaloneWindow(srcCtx, tabId, cursorPt);
    }
  );
  ipcMain.handle('tabs:showContextMenu', (event, tabId: string) => {
    const ctx = getWindowContext(event);
    if (!ctx) return;
    const state = ctx.tabManager.getTabsState();
    const tab = state.tabs.find((t) => t.id === tabId);
    if (!tab) return;

    const otherWindows = [...windows.values()].filter(
      (candidate) => candidate !== ctx && !candidate.win.isDestroyed()
    );
    const isEn = store.getBrowserSettings().uiLanguage === 'en-US';

    const template: Electron.MenuItemConstructorOptions[] = [
      {
        label: isEn ? 'Move to New Window' : '移至新窗口',
        enabled: state.tabs.length > 1,
        click: () => {
          const detached = ctx.tabManager.detachTab(tabId);
          if (detached) {
            const b = ctx.win.getBounds();
            void createBrowserWindow({
              x: b.x + 36,
              y: b.y + 36,
              initialDetachedTab: detached,
            });
          }
        },
      },
      ...otherWindows.map((targetCtx, idx) => ({
        label: isEn
          ? `Move to Window #${targetCtx.id || idx + 1}`
          : `移至窗口 #${targetCtx.id || idx + 1}`,
        click: () => {
          const detached = ctx.tabManager.detachTab(tabId);
          if (!detached) return;
          targetCtx.tabManager.adoptTab(detached, true);
          if (targetCtx.win.isMinimized()) targetCtx.win.restore();
          targetCtx.win.focus();
          if (ctx.tabManager.getTabsState().tabs.length === 0) {
            ctx.win.close();
          }
        },
      })),
      {
        label: isEn ? 'Duplicate Tab' : '复制标签页',
        click: () => {
          void ctx.tabManager.createTab({
            url: tab.url,
            nodeId: tab.nodeId,
            incognito: tab.incognito,
          });
        },
      },
      {
        label: isEn ? 'Reload' : '重新加载',
        enabled: tab.url !== 'about:home',
        click: () => {
          ctx.tabManager.reload(tabId);
        },
      },
      {
        label: isEn ? 'Split View' : '分屏显示',
        enabled: state.tabs.length > 1,
        click: () => {
          if (state.activeTabId === tabId) {
            const other = state.tabs.find((t) => t.id !== tabId);
            if (other) ctx.tabManager.setSplitTab(other.id);
          } else {
            ctx.tabManager.setSplitTab(tabId);
          }
        },
      },
      { type: 'separator' },
      {
        label: isEn ? 'Close Tab' : '关闭标签页',
        click: () => {
          ctx.tabManager.closeTab(tabId);
          if (ctx.tabManager.getTabsState().tabs.length === 0 && windows.size > 1) {
            ctx.win.close();
          }
        },
      },
      {
        label: isEn ? 'Close Other Tabs' : '关闭其他标签页',
        enabled: state.tabs.length > 1,
        click: () => {
          for (const t of state.tabs) {
            if (t.id !== tabId) ctx.tabManager.closeTab(t.id);
          }
        },
      },
    ];
    const menu = Menu.buildFromTemplate(template);
    menu.popup({ window: ctx.win });
  });

  // Chrome / Zip Extensions
  ipcMain.handle('extensions:installZip', async (event, zipPath?: string) => {
    let targetPath = zipPath?.trim();
    if (!targetPath) {
      const parentWin = getWindowContext(event)?.win ?? getFocusedOrAnyWindow();
      const res = parentWin
        ? await dialog.showOpenDialog(parentWin, {
            title: '选择 Chrome 扩展包 (.zip / .crx)',
            properties: ['openFile'],
            filters: [{ name: 'Chrome 扩展包 (.zip, .crx)', extensions: ['zip', 'crx'] }],
          })
        : await dialog.showOpenDialog({
            title: '选择 Chrome 扩展包 (.zip / .crx)',
            properties: ['openFile'],
            filters: [{ name: 'Chrome 扩展包 (.zip, .crx)', extensions: ['zip', 'crx'] }],
          });
      if (res.canceled || res.filePaths.length === 0) return null;
      targetPath = res.filePaths[0];
    }

    const installed = await extensionManager.installFromZip(targetPath);
    store.setExtensions([installed, ...store.getExtensions()]);
    await syncAllSessionsExtensions();
    broadcastState();
    return store.getExtensions().find((e) => e.id === installed.id) ?? installed;
  });

  ipcMain.handle('extensions:installFolder', async (event) => {
    const parentWin = getWindowContext(event)?.win ?? getFocusedOrAnyWindow();
    const res = parentWin
      ? await dialog.showOpenDialog(parentWin, {
          title: '选择已解压的扩展文件夹（含 manifest.json）',
          properties: ['openDirectory'],
        })
      : await dialog.showOpenDialog({
          title: '选择已解压的扩展文件夹（含 manifest.json）',
          properties: ['openDirectory'],
        });
    if (res.canceled || res.filePaths.length === 0) return null;

    const installed = extensionManager.installFromFolder(res.filePaths[0]);
    store.setExtensions([installed, ...store.getExtensions()]);
    await syncAllSessionsExtensions();
    broadcastState();
    return store.getExtensions().find((e) => e.id === installed.id) ?? installed;
  });

  ipcMain.handle('extensions:toggle', async (_event, extId: string, enabled: boolean) => {
    const list = store.getExtensions();
    const target = list.find((e) => e.id === extId);
    if (!target) return null;
    const updatedList = list.map((e) => (e.id === extId ? { ...e, enabled } : e));
    store.setExtensions(updatedList);
    await syncAllSessionsExtensions();
    broadcastState();
    return store.getExtensions().find((e) => e.id === extId) ?? null;
  });

  ipcMain.handle('extensions:reload', async (_event, extId: string) => {
    const list = store.getExtensions();
    const target = list.find((e) => e.id === extId);
    if (!target) return null;
    const refreshed = extensionManager.reloadExtensionMetadata(target);
    // Clear chromeId temporarily so syncSessionExtensions reloads from disk if needed
    for (const ctx of windows.values()) {
      for (const ses of ctx.tabManager.getAllSessions()) {
        if (refreshed.chromeId) {
          try {
            const anySes = ses as unknown as {
              removeExtension?: (id: string) => void;
              extensions?: { removeExtension?: (id: string) => void };
            };
            if (anySes.extensions?.removeExtension) {
              anySes.extensions.removeExtension(refreshed.chromeId);
            } else {
              anySes.removeExtension?.(refreshed.chromeId);
            }
          } catch {}
        }
      }
    }
    const nextList = list.map((e) => (e.id === extId ? { ...refreshed, chromeId: undefined } : e));
    store.setExtensions(nextList);
    await syncAllSessionsExtensions();
    broadcastState();
    return store.getExtensions().find((e) => e.id === extId) ?? null;
  });

  ipcMain.handle('extensions:remove', async (_event, extId: string) => {
    const list = store.getExtensions();
    const target = list.find((e) => e.id === extId);
    if (target) {
      extensionManager.deleteExtensionFiles(target);
    }
    store.setExtensions(list.filter((e) => e.id !== extId));
    await syncAllSessionsExtensions();
    broadcastState();
  });

  ipcMain.handle('extensions:openPage', async (event, extId: string, page: 'popup' | 'options') => {
    const ctx = getWindowContext(event);
    if (!ctx) return;
    await syncAllSessionsExtensions();
    const ext = store.getExtensions().find((e) => e.id === extId);
    if (!ext) throw new Error('未找到指定扩展');
    if (!ext.enabled) throw new Error('请先启用该扩展');
    if (!ext.chromeId) {
      throw new Error(ext.lastError ? `扩展加载失败：${ext.lastError}` : '扩展尚未在当前会话完成加载');
    }
    const relPath = page === 'popup' ? ext.popupPath : ext.optionsPath;
    if (!relPath) {
      throw new Error(page === 'popup' ? '该扩展未提供弹窗界面' : '该扩展未提供设置选项页');
    }

    const tabsState = ctx.tabManager.getTabsState();
    const activeTab = tabsState.tabs.find((t) => t.id === tabsState.activeTabId);
    const url = `chrome-extension://${ext.chromeId}/${relPath.replace(/^\/+/, '')}`;
    await ctx.tabManager.createTab({
      url,
      nodeId: activeTab?.nodeId,
      partition: activeTab?.partition,
      incognito: activeTab?.incognito,
    });
  });

  ipcMain.handle('extensions:openPopupWindow', async (event, extId: string) => {
    const ctx = getWindowContext(event);
    if (!ctx) return;
    await syncAllSessionsExtensions();
    const ext = store.getExtensions().find((e) => e.id === extId);
    if (!ext) throw new Error('未找到指定扩展');
    if (!ext.enabled) throw new Error('请先启用该扩展');
    if (!ext.chromeId) {
      throw new Error(ext.lastError ? `扩展加载失败：${ext.lastError}` : '扩展尚未在当前会话完成加载');
    }
    const relPath = ext.popupPath || ext.optionsPath;
    if (!relPath) {
      throw new Error('该扩展未声明弹窗或选项界面');
    }

    const tabsState = ctx.tabManager.getTabsState();
    const activeTab = tabsState.tabs.find((t) => t.id === tabsState.activeTabId);
    const partition =
      activeTab && !activeTab.incognito ? activeTab.partition : 'persist:ext-default';
    const ses = session.fromPartition(partition);
    await extensionManager.syncSessionExtensions(ses, store.getExtensions());

    if (extensionPopupWin && !extensionPopupWin.isDestroyed()) {
      extensionPopupWin.close();
      extensionPopupWin = null;
    }

    const parentBounds = ctx.win.getBounds();
    const popupWin = new BrowserWindow({
      width: 420,
      height: 580,
      x: Math.max(0, parentBounds.x + parentBounds.width - 440),
      y: Math.max(0, parentBounds.y + 84),
      parent: ctx.win,
      title: ext.name,
      autoHideMenuBar: true,
      resizable: true,
      webPreferences: {
        partition,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
      },
    });
    extensionPopupWin = popupWin;
    popupWin.on('closed', () => {
      if (extensionPopupWin === popupWin) extensionPopupWin = null;
    });
    popupWin.webContents.on('before-input-event', (_e, input) => {
      if (input.key === 'Escape' && !popupWin.isDestroyed()) {
        popupWin.close();
      }
    });
    const url = `chrome-extension://${ext.chromeId}/${relPath.replace(/^\/+/, '')}`;
    await popupWin.loadURL(url);
  });

  ipcMain.handle('extensions:openFolder', async (_event, extId: string) => {
    const ext = store.getExtensions().find((e) => e.id === extId);
    if (!ext) throw new Error('未找到指定扩展');
    await shell.openPath(ext.dirPath);
  });

  // AI Agent Control & MCP
  ipcMain.handle('ai:updateSettings', async (_event, patch: Partial<AiAgentSettings>) => {
    const next = store.setAiSettings(patch);
    if (agentServer) {
      await agentServer.reconfigure(next);
    }
    broadcastState();
    return next;
  });
  ipcMain.handle('ai:getLogs', () => agentServer?.getLogs() ?? []);
  ipcMain.handle('ai:clearLogs', () => {
    agentServer?.clearLogs();
  });
  ipcMain.handle('ai:setPaused', (_event, paused: boolean) => {
    const status = agentServer ? agentServer.setPaused(Boolean(paused)) : buildDefaultAgentStatus();
    broadcastState();
    return status;
  });
  ipcMain.handle('ai:previewSnapshot', async (event, tabId: string) => {
    const ctx = getWindowContext(event);
    if (!ctx) throw new Error('Browser window context not found');
    const tab = ctx.tabManager.getTab(tabId);
    if (!tab) throw new Error('未找到指定标签页');
    if (tab.url === HOME_URL) return buildHomeSnapshot(tabId);
    const wc = ctx.tabManager.getTabWebContents(tabId);
    if (!wc) throw new Error('标签页尚未就绪');
    const snap = await extractPageSnapshot(wc, tabId, { maxElements: 120, maxTextChars: 6000 });
    const m = computeSnapshotTokenMetrics(
      snap.rawHtmlChars ?? snap.markdown.length * 4,
      snap.markdown.length
    );
    store.addAiUsage({
      totalActions: 1,
      tokensSaved: m.tokensSaved,
      tokensUsed: m.tokensUsed,
      secondsSaved: 5,
    });
    broadcastState();
    return snap;
  });
  ipcMain.handle('ai:getMcpInfo', (): McpServerInfo => {
    const ai = store.getAiSettings();
    const status = agentServer ? agentServer.getStatus() : buildDefaultAgentStatus();
    return {
      serverScriptPath: resolveMcpServerScriptPath(),
      // Reuse the Electron binary as a Node runtime: the packaged app does not
      // ship `node`, and end users normally do not have it installed.
      nodePath: process.execPath,
      env: { ELECTRON_RUN_AS_NODE: '1' },
      apiUrl: status.url,
      requireAuth: ai.requireAuth,
      authToken: ai.authToken,
      cdpUrl: status.cdpUrl,
    };
  });
  ipcMain.handle(
    'ai:saveSkill',
    (_event, skill: Omit<AiSkill, 'id' | 'createdAt' | 'runCount'> & { id?: string }) =>
      saveAiSkillItem(skill)
  );
  ipcMain.handle('ai:deleteSkill', (_event, skillId: string) => {
    deleteAiSkillItem(skillId);
  });
  ipcMain.handle(
    'ai:runSkill',
    async (_event, skillId: string, targets: string[], vars?: Record<string, string>) =>
      await runSkillAcrossTargets(skillId, targets, vars)
  );
  ipcMain.handle('ai:makeSkillFromTask', (_event, taskId: string, name?: string) =>
    makeSkillFromTaskRecord(taskId, name)
  );
  ipcMain.handle('ai:clearTasks', () => {
    store.clearAiTasks();
    broadcastState();
  });

  // Bookmarks, History, Downloads & Clear Data
  ipcMain.handle('bookmarks:add', (_event, title: string, url: string) => {
    const existing = store.getBookmarks();
    const cleanUrl = url.trim();
    const existingItem = existing.find((b) => b.url === cleanUrl);
    if (existingItem) return existingItem;
    const item: BookmarkItem = {
      id: `bm_${crypto.randomBytes(5).toString('hex')}`,
      title: title.trim() || cleanUrl,
      url: cleanUrl,
      createdAt: Date.now(),
    };
    store.setBookmarks([item, ...existing]);
    broadcastState();
    return item;
  });
  ipcMain.handle('bookmarks:remove', (_event, idOrUrl: string) => {
    store.setBookmarks(store.getBookmarks().filter((b) => b.id !== idOrUrl && b.url !== idOrUrl));
    broadcastState();
  });
  ipcMain.handle('history:clear', () => {
    store.clearHistory();
    broadcastState();
  });
  ipcMain.handle('downloads:get', () => downloadsList);
  ipcMain.handle('downloads:open', async (_event, id: string) => {
    const found = downloadsList.find((d) => d.id === id);
    if (found?.state === 'completed' && found.savePath && fs.existsSync(found.savePath)) {
      const errMsg = await shell.openPath(found.savePath);
      if (errMsg) {
        throw new Error(errMsg);
      }
    }
  });
  ipcMain.handle('downloads:show', (_event, id: string) => {
    const found = downloadsList.find((d) => d.id === id);
    if (found?.savePath && fs.existsSync(found.savePath)) {
      shell.showItemInFolder(found.savePath);
    }
  });
  ipcMain.handle('downloads:pause', (_event, id: string) => {
    for (const ctx of windows.values()) {
      if (ctx.tabManager.pauseDownload(id)) break;
    }
  });
  ipcMain.handle('downloads:resume', (_event, id: string) => {
    for (const ctx of windows.values()) {
      if (ctx.tabManager.resumeDownload(id)) break;
    }
  });
  ipcMain.handle('downloads:cancel', (_event, id: string) => {
    for (const ctx of windows.values()) {
      if (ctx.tabManager.cancelDownload(id)) break;
    }
  });
  ipcMain.handle('downloads:clear', () => {
    downloadsList = downloadsList.filter((d) => d.state === 'progressing');
    broadcastDownloads();
  });
  ipcMain.handle('updater:getStatus', () => appUpdater?.getStatus() ?? defaultIdleUpdateStatus());
  ipcMain.handle('updater:check', async () => {
    if (!appUpdater) return defaultIdleUpdateStatus();
    return appUpdater.checkForUpdates({ silent: false });
  });
  ipcMain.handle('updater:download', async () => {
    if (!appUpdater) return defaultIdleUpdateStatus();
    return appUpdater.downloadUpdate();
  });
  ipcMain.handle('updater:cancel', () => appUpdater?.cancelDownload() ?? defaultIdleUpdateStatus());
  ipcMain.handle('updater:install', async () => {
    if (!appUpdater) throw new Error('更新服务尚未初始化');
    return appUpdater.installUpdate();
  });
  ipcMain.handle('updater:openReleasePage', async () => {
    const targetUrl =
      appUpdater?.getStatus().releaseUrl || 'https://github.com/zzm1234560621-prog/PrismX/releases/latest';
    if (!/^https:\/\/github\.com\//i.test(targetUrl)) return;
    await shell.openExternal(targetUrl);
  });
  ipcMain.handle('updater:showDownloaded', () => {
    const filePath = appUpdater?.getStatus().downloadedPath;
    if (filePath && fs.existsSync(filePath)) {
      shell.showItemInFolder(filePath);
    }
  });
  ipcMain.handle(
    'data:clearAll',
    async (_event, opts: { cache?: boolean; cookies?: boolean; history?: boolean; downloads?: boolean }) => {
      for (const ctx of windows.values()) {
        await ctx.tabManager.clearAllSessionsData({ cache: opts.cache, cookies: opts.cookies });
      }
      if (opts.cache || opts.cookies) {
        const partitions = new Set<string>();
        for (const h of store.getHistory()) {
          if (h.partition && /^persist:tab-[a-zA-Z0-9_-]{1,80}$/.test(h.partition)) {
            partitions.add(h.partition);
          }
        }
        for (const profile of store.getProfiles()) {
          if (profile.partition && /^persist:tab-[a-zA-Z0-9_-]{1,80}$/.test(profile.partition)) {
            partitions.add(profile.partition);
          }
        }
        for (const tab of store.getSession()?.tabs ?? []) {
          if (tab.partition && /^persist:tab-[a-zA-Z0-9_-]{1,80}$/.test(tab.partition)) {
            partitions.add(tab.partition);
          }
        }
        await Promise.all(
          [...partitions].map(async (partition) => {
            try {
              const ses = session.fromPartition(partition);
              if (opts.cache) await ses.clearCache().catch(() => {});
              if (opts.cookies) await ses.clearStorageData().catch(() => {});
            } catch {}
          }),
        );
      }
      if (opts.history) store.clearHistory();
      if (opts.downloads) {
        downloadsList = [];
        broadcastDownloads();
      }
      broadcastState();
    }
  );

  // App Routing & TUN
  ipcMain.handle('apps:listProcesses', () => listRunningProcesses());
  ipcMain.handle('apps:scanInstalled', (_event, forceRefresh?: boolean) =>
    getInstalledApps(Boolean(forceRefresh))
  );
  ipcMain.handle('apps:pickExe', async (event) => {
    const parentWin = getWindowContext(event)?.win ?? getFocusedOrAnyWindow();
    const dialogOpts: Electron.OpenDialogOptions =
      process.platform === 'win32'
        ? {
            title: '选择要分流的应用程序 (.exe)',
            properties: ['openFile'],
            filters: [
              { name: 'Windows 可执行程序', extensions: ['exe'] },
              { name: '所有文件', extensions: ['*'] },
            ],
          }
        : process.platform === 'darwin'
          ? {
              title: '选择要分流的应用程序 (.app 或可执行文件)',
              properties: ['openFile'],
              filters: [{ name: 'macOS 应用 / 可执行文件', extensions: ['app', '*'] }],
            }
          : {
              title: '选择要分流的可执行程序',
              properties: ['openFile'],
              filters: [{ name: '所有文件', extensions: ['*'] }],
            };

    const res = parentWin
      ? await dialog.showOpenDialog(parentWin, dialogOpts)
      : await dialog.showOpenDialog(dialogOpts);
    if (res.canceled || res.filePaths.length === 0) return null;
    let exePath = res.filePaths[0];
    let displayName = path.basename(exePath);

    if (process.platform === 'darwin' && exePath.toLowerCase().endsWith('.app')) {
      try {
        if (fs.statSync(exePath).isDirectory()) {
          const macOsDir = path.join(exePath, 'Contents', 'MacOS');
          const plistPath = path.join(exePath, 'Contents', 'Info.plist');
          let execName = '';
          if (fs.existsSync(plistPath)) {
            const plistRaw = fs.readFileSync(plistPath, 'utf8');
            const m = /<key>\s*CFBundleExecutable\s*<\/key>\s*<string>\s*([^<]+?)\s*<\/string>/i.exec(plistRaw);
            if (m?.[1]) execName = m[1].trim();
          }
          if (!execName && fs.existsSync(macOsDir)) {
            execName = fs.readdirSync(macOsDir)[0] ?? '';
          }
          const candidate = execName ? path.join(macOsDir, execName) : '';
          if (candidate && fs.existsSync(candidate)) {
            displayName = path.basename(exePath, '.app');
            exePath = candidate;
          }
        }
      } catch {
        // Keep selected path if .app inspection fails
      }
    }

    return {
      name: displayName,
      path: exePath,
    };
  });

  ipcMain.handle('apps:addRule', async (_event, rule: Omit<AppRouteRule, 'id'>) => {
    const newRule: AppRouteRule = {
      ...rule,
      id: `rule_${crypto.randomBytes(5).toString('hex')}`,
    };
    store.setAppRules([...store.getAppRules(), newRule]);
    if (singbox.getStatus().tunRunning) {
      await singbox.reloadTun(getRuntimeNodes(), store.getAppRules(), store.getTunSettings());
    }
    ensureTargetFreshInBackground(newRule.targetNodeId);
    broadcastState();
    return newRule;
  });

  ipcMain.handle('apps:updateRule', async (_event, rule: AppRouteRule) => {
    store.setAppRules(store.getAppRules().map((r) => (r.id === rule.id ? rule : r)));
    if (singbox.getStatus().tunRunning) {
      await singbox.reloadTun(getRuntimeNodes(), store.getAppRules(), store.getTunSettings());
    }
    ensureTargetFreshInBackground(rule.targetNodeId);
    broadcastState();
  });

  ipcMain.handle('apps:deleteRule', async (_event, ruleId: string) => {
    store.setAppRules(store.getAppRules().filter((r) => r.id !== ruleId));
    if (singbox.getStatus().tunRunning) {
      await singbox.reloadTun(getRuntimeNodes(), store.getAppRules(), store.getTunSettings());
    }
    broadcastState();
  });

  ipcMain.handle('apps:exportRules', async (event) => {
    const win = getWindowContext(event)?.win ?? getFocusedOrAnyWindow();
    const rules = store.getAppRules();
    const nodes = getRuntimeNodes();
    const dialogOpts: Electron.SaveDialogOptions = {
      title: '导出软件分流规则',
      defaultPath: `prismx-app-rules-${new Date().toISOString().slice(0, 10)}.json`,
      filters: [{ name: 'JSON 规则文件', extensions: ['json'] }],
    };
    const res = win
      ? await dialog.showSaveDialog(win, dialogOpts)
      : await dialog.showSaveDialog(dialogOpts);
    if (res.canceled || !res.filePath) {
      return { canceled: true, count: 0 };
    }
    fs.writeFileSync(res.filePath, serializeAppRules(rules, nodes), 'utf8');
    appendAppLog('info', `已导出 ${rules.length} 条软件分流规则至 ${res.filePath}`);
    return { savedPath: res.filePath, count: rules.length };
  });

  ipcMain.handle('apps:importRules', async (event, mode: 'merge' | 'replace' = 'merge') => {
    const win = getWindowContext(event)?.win ?? getFocusedOrAnyWindow();
    const dialogOpts: Electron.OpenDialogOptions = {
      title: '导入软件分流规则',
      properties: ['openFile'],
      filters: [{ name: 'JSON 规则文件', extensions: ['json'] }],
    };
    const res = win
      ? await dialog.showOpenDialog(win, dialogOpts)
      : await dialog.showOpenDialog(dialogOpts);
    if (res.canceled || !res.filePaths[0]) {
      return { canceled: true, added: 0, updated: 0, skipped: 0, warnings: [] };
    }
    const rawJson = fs.readFileSync(res.filePaths[0], 'utf8');
    const merged = parseAndMergeAppRules(rawJson, store.getAppRules(), getRuntimeNodes(), mode);
    store.setAppRules(merged.rules);
    if (singbox.getStatus().tunRunning) {
      await singbox.reloadTun(getRuntimeNodes(), store.getAppRules(), store.getTunSettings());
    }
    broadcastState();
    appendAppLog(
      'info',
      `导入软件规则：新增 ${merged.added}，更新 ${merged.updated}，跳过 ${merged.skipped}`
    );
    return {
      added: merged.added,
      updated: merged.updated,
      skipped: merged.skipped,
      warnings: merged.warnings,
    };
  });

  ipcMain.handle('traffic:getSnapshot', async () => {
    if (!clashApiClient) {
      clashApiClient = new ClashApiClient();
    }
    return await clashApiClient.fetchSnapshot(
      singbox.getClashApiEndpoints(),
      store.getAppRules(),
      getRuntimeNodes()
    );
  });

  ipcMain.handle(
    'traffic:closeConnection',
    async (_event, source: 'browser' | 'tun', connId?: string) => {
      if (!clashApiClient) {
        clashApiClient = new ClashApiClient();
      }
      const endpoints = singbox.getClashApiEndpoints();
      const target = source === 'tun' ? endpoints.tun : endpoints.browser;
      await clashApiClient.closeConnection(target, connId);
    }
  );

  ipcMain.handle('tun:updateSettings', async (_event, patch: Partial<TunSettings>) => {
    const next = store.setTunSettings(patch);
    if (patch.autoHealthCheckMinutes !== undefined) {
      healthMonitor?.updateInterval(next.autoHealthCheckMinutes ?? 5);
    }
    if (patch.defaultOutbound) {
      ensureTargetFreshInBackground(patch.defaultOutbound);
    }
    if (singbox.getStatus().tunRunning) {
      await singbox.reloadTun(getRuntimeNodes(), store.getAppRules(), next);
    }
    broadcastState();
    return next;
  });

  ipcMain.handle('tun:start', () => startTunRouting());
  ipcMain.handle('tun:stop', () => stopTunRouting());

  ipcMain.handle('tun:reload', async () => {
    const adoptCandidatePorts = await collectAdoptableProxyPorts();
    const status = await singbox.reloadTun(
      getRuntimeNodes(),
      store.getAppRules(),
      store.getTunSettings(),
      { adoptCandidatePorts }
    );
    broadcastState();
    return status;
  });

  ipcMain.handle('systemProxy:status', () => getSystemProxyStatus());
  ipcMain.handle('systemProxy:disable', () => disableSystemProxy());
  ipcMain.handle('systemProxy:restore', () => restoreSystemProxy());
  ipcMain.handle('systemProxy:clearEnv', () => clearProxyEnvVars());
  ipcMain.handle('browser:updateSettings', async (_event, patch: Partial<BrowserSettings>) => {
    const prevAutoLaunch = Boolean(store.getBrowserSettings().autoLaunch);
    const next = store.setBrowserSettings(patch);
    if (patch.autoLaunch !== undefined || patch.autoLaunchMinimized !== undefined) {
      const res = applyAutoLaunchSetting(app, {
        enabled: Boolean(next.autoLaunch),
        minimized: Boolean(next.autoLaunchMinimized),
        systemVersion: process.getSystemVersion?.() ?? '',
      });
      if (!res.ok) {
        if (patch.autoLaunch !== undefined) {
          store.setBrowserSettings({ autoLaunch: prevAutoLaunch });
        }
        appendAppLog('warn', `更新开机自启设置失败: ${res.error || '未知错误'}`);
        broadcastState();
        throw new Error(res.error || '更新开机自启设置失败');
      }
      if (res.warning) {
        appendAppLog('warn', res.warning);
      }
      if (patch.autoLaunch !== undefined) {
        appendAppLog('info', next.autoLaunch ? '已开启开机自动启动' : '已关闭开机自动启动');
      }
    }
    if (patch.subscriptionAutoRefreshMinutes !== undefined) {
      subAutoRefresher?.updateInterval(next.subscriptionAutoRefreshMinutes ?? 0);
    }
    if (patch.ultimateStealthMode !== undefined) {
      appendAppLog(
        'info',
        next.ultimateStealthMode
          ? `已开启顶级伪装模式（OS 策略: ${next.stealthOsProfile ?? 'auto'}）`
          : '已关闭顶级伪装模式'
      );
    }
    // Broadcast updated settings immediately so renderer UI updates with zero lag.
    broadcastState();
    await Promise.all(
      [...windows.values()]
        .filter((ctx) => !ctx.win.isDestroyed())
        .map((ctx) => ctx.tabManager.refreshLocaleAlignment()),
    );
    return next;
  });

  // Frameless Edge/Chrome window controls (scoped per window + new window)
  ipcMain.handle(
    'window:createNew',
    async (_event, options?: { url?: string; nodeId?: string; incognito?: boolean }) => {
      await createBrowserWindow({ initialTab: options });
    }
  );
  ipcMain.handle('window:minimize', (event) => {
    getWindowContext(event)?.win.minimize();
  });
  ipcMain.handle('window:toggleMaximize', (event) => {
    const win = getWindowContext(event)?.win;
    if (!win) return false;
    if (win.isMaximized()) {
      win.unmaximize();
      return false;
    }
    win.maximize();
    return true;
  });
  ipcMain.handle('window:toggleFullscreen', (event) => {
    const win = getWindowContext(event)?.win;
    if (!win) return false;
    const next = !win.isFullScreen();
    win.setFullScreen(next);
    return next;
  });
  ipcMain.handle('window:close', (event) => {
    getWindowContext(event)?.win.close();
  });
  ipcMain.handle('window:isMaximized', (event) =>
    Boolean(getWindowContext(event)?.win.isMaximized())
  );
  ipcMain.handle('window:isFullscreen', (event) =>
    Boolean(getWindowContext(event)?.win.isFullScreen())
  );
  ipcMain.handle('window:setTheme', (event, theme: 'light' | 'dark') => {
    getWindowContext(event)?.tabManager.setThemeBackground(theme === 'dark' ? 'dark' : 'light');
  });
  ipcMain.handle('window:setActiveView', (event, view: string) => {
    const ctx = getWindowContext(event);
    if (!ctx) return;
    if (view === 'browser' || view === 'ai' || view === 'routing' || view === 'settings') {
      ctx.activeView = view;
    }
  });
  ipcMain.handle('app:quit', () => {
    isForceQuitting = true;
    app.quit();
  });

  registerExtendedIpcHandlers();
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

    const smokeTabs = new TabManager(win, () => getRuntimeNodes(), () => {});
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
    const smokeTabs2 = new TabManager(win2, () => getRuntimeNodes(), () => {});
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
        listNodes: () => getRuntimeNodes(),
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

async function collectAdoptableProxyPorts(
  sysProxyBefore?: SystemProxyStatus | null,
): Promise<number[]> {
  const sysProxy = sysProxyBefore ?? (await getSystemProxyStatus().catch(() => null));
  const ai = store.getAiSettings();
  return extractLoopbackProxyPorts(
    [sysProxy?.server, ...(sysProxy?.envProxies ?? []).map((entry) => entry.value)],
    [ai.apiPort, ai.cdpPort],
  );
}

async function startTunRouting(): Promise<ReturnType<SingboxManager['getStatus']>> {
  const sysProxyBefore = await getSystemProxyStatus().catch(() => null);
  let pausedSystemProxy = false;
  if (sysProxyBefore?.enabled) {
    try {
      await disableSystemProxy();
      pausedSystemProxy = true;
      appendAppLog(
        'info',
        `开启 TUN 前已自动暂停系统代理 (${sysProxyBefore.server || 'System Proxy'})，停止 TUN 后将自动恢复`,
      );
    } catch (err) {
      appendAppLog(
        'warn',
        `尝试暂停系统代理失败: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const adoptCandidatePorts = await collectAdoptableProxyPorts(sysProxyBefore);
  const settings = store.setTunSettings({ enabled: true });
  try {
    const status = await singbox.startTun(getRuntimeNodes(), store.getAppRules(), settings, {
      adoptCandidatePorts,
    });
    broadcastState();
    if (healthMonitor) {
      void healthMonitor.checkNow('tun-start').catch(() => {});
    }
    return status;
  } catch (err) {
    store.setTunSettings({ enabled: false });
    if (pausedSystemProxy) {
      await restoreSystemProxy().catch(() => {});
    }
    broadcastState();
    throw err;
  }
}

async function stopTunRouting(): Promise<ReturnType<SingboxManager['getStatus']>> {
  store.setTunSettings({ enabled: false });
  const status = await singbox.stopTun();
  await restoreSystemProxy().catch(() => {});
  broadcastState();
  return status;
}

async function toggleTunFromTray(): Promise<void> {
  if (!singbox || !store) return;
  try {
    if (singbox.getStatus().tunRunning) {
      await stopTunRouting();
    } else {
      await startTunRouting();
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

function closeTabInContext(ctx: WindowContext, tabId: string): void {
  ctx.tabManager.closeTab(tabId);
  if (ctx.tabManager.getTabsState().tabs.length === 0 && windows.size > 1) {
    ctx.win.close();
  }
}

async function detachTabToStandaloneWindow(
  srcCtx: WindowContext,
  tabId: string,
  cursorPt?: Electron.Point | null,
): Promise<void> {
  if (srcCtx.tabManager.getTabsState().tabs.length <= 1) return;
  const detached = srcCtx.tabManager.detachTab(tabId);
  if (!detached) return;
  const srcBounds = srcCtx.win.getBounds();
  await createBrowserWindow({
    x: cursorPt ? cursorPt.x - 160 : srcBounds.x + 36,
    y: cursorPt ? cursorPt.y - 18 : srcBounds.y + 36,
    initialDetachedTab: detached,
  });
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
      if (activeId) closeTabInContext(ctx, activeId);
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
      if (activeId) void detachTabToStandaloneWindow(ctx, activeId);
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

  const tm = new TabManager(win, () => getRuntimeNodes(), {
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
    adapter: buildAgentHostAdapter(),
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

  clashApiClient = new ClashApiClient();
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
  expireAssets();
  if (getRuntimeNodes().length > 0) {
    bootCoreTask = startBrowserCoreSafely().catch((err) => {
      appendAppLog('error', `浏览器内核启动失败: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  const mainCtx = await createBrowserWindow({
    show: !startMinimized,
    initialTab: { url: 'about:home', nodeId: 'direct' },
    restoreSession: restoredSession,
  });
  if (startMinimized && !mainCtx.win.isDestroyed()) {
    mainCtx.win.minimize();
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

  initHealthMonitor();
  initSubscriptionAutoRefresher();
  startAssetAutoRotation();
  initAppUpdater(userDataDir);
  if (!isSmokeTest && !capturePreviewDir) {
    const runScheduledCheck = () => {
      if (isShuttingDown || !appUpdater) return;
      const settings = store.getBrowserSettings();
      if (settings.autoCheckUpdates === false) return;
      void appUpdater.checkForUpdates({
        silent: true,
        autoDownload: Boolean(settings.autoDownloadUpdates),
      });
    };
    updateStartupTimer = setTimeout(runScheduledCheck, 12_000);
    updateStartupTimer.unref();
    updatePeriodicTimer = setInterval(runScheduledCheck, 6 * 60 * 60 * 1000);
    updatePeriodicTimer.unref();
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
      if (startupHealthTimer) {
        clearTimeout(startupHealthTimer);
        startupHealthTimer = null;
      }
      if (updateStartupTimer) {
        clearTimeout(updateStartupTimer);
        updateStartupTimer = null;
      }
      if (updatePeriodicTimer) {
        clearInterval(updatePeriodicTimer);
        updatePeriodicTimer = null;
      }
      appUpdater?.dispose();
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
