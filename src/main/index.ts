import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app, BrowserWindow, clipboard, dialog, ipcMain, net, session, shell } from 'electron';

import { resolveTargetNode } from '../shared/countryGroups';
import type {
  AppRouteRule,
  AppStateSnapshot,
  BatchTestProgress,
  BookmarkItem,
  DownloadItem,
  InstalledAppInfo,
  LogEntry,
  ProxyNode,
  Subscription,
  TunSettings,
  ViewportBounds,
} from '../shared/types';
import { TabManager } from './browser/tabManager';
import { lookupNodeExitIp, testProxyNode, testProxyNodes } from './core/nodeTester';
import { SingboxManager } from './core/singboxManager';
import { parseProxyInput } from './parsers/proxyParser';
import { StateStore } from './storage/store';
import { listRunningProcesses, scanInstalledApps } from './system/processScanner';

app.commandLine.appendSwitch('force-webrtc-ip-handling-policy', 'disable_non_proxied_udp');

const isSmokeTest =
  process.argv.includes('--smoke-test') || process.env.MULTIROUTE_SMOKE_TEST === '1';

const captureArg = process.argv.find((a) => a.startsWith('--capture-preview='));
const capturePreviewDir = captureArg ? captureArg.slice('--capture-preview='.length) : null;

let mainWindow: BrowserWindow | null = null;
let store: StateStore;
let singbox: SingboxManager;
let tabManager: TabManager;
let isShuttingDown = false;
let activeTestAbort: AbortController | null = null;
let cachedInstalledApps: InstalledAppInfo[] | null = null;
let pendingAppScan: Promise<InstalledAppInfo[]> | null = null;
const pendingExitLookups = new Map<string, Promise<ProxyNode | null>>();
let downloadsList: DownloadItem[] = [];

function buildSnapshot(): AppStateSnapshot {
  const persisted = store.getSnapshot();
  return {
    ...persisted,
    coreStatus: singbox.getStatus(),
  };
}

function broadcastState(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send('events:stateUpdated', buildSnapshot());
}

function broadcastLog(entry: LogEntry): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send('events:logAppended', entry);
}

function broadcastTestProgress(progress: BatchTestProgress): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send('events:testProgress', progress);
}

function broadcastDownloads(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send('events:downloadsUpdated', downloadsList);
}

async function lookupNodeExitIpDeduped(nodeId: string): Promise<ProxyNode | null> {
  const existingTask = pendingExitLookups.get(nodeId);
  if (existingTask) return existingTask;

  const task = (async () => {
    const nodes = store.getNodes();
    const target = nodes.find((n) => n.id === nodeId);
    if (!target) return null;
    if (!singbox.getStatus().browserCoreRunning && nodes.length > 0) {
      await singbox.startBrowserCore(nodes).catch(() => {});
    }
    const updated = await lookupNodeExitIp(target, 3500);
    if (updated.exitIp) {
      const merged = store.getNodes().map((n) => (n.id === nodeId ? { ...n, ...updated } : n));
      store.setNodes(merged, true);
      broadcastState();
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
  const resolved = resolveTargetNode(store.getNodes(), targetId);
  if (resolved && !resolved.exitIp) {
    void lookupNodeExitIpDeduped(resolved.id).catch(() => {});
  }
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
  return new Promise((resolve, reject) => {
    execFile(
      'curl.exe',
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
        'User-Agent': 'clash-verge/v1.7.7 sing-box MultiRouteBrowser/1.0',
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
  const nodes = store.getNodes();
  await singbox.startBrowserCore(nodes);
  if (tabManager) {
    await tabManager.refreshProxiesForNodes();
  }
  if (singbox.getStatus().tunRunning) {
    await singbox.reloadTun(nodes, store.getAppRules(), store.getTunSettings());
  }
  broadcastState();
}

function registerIpcHandlers(): void {
  ipcMain.handle('app:getState', () => buildSnapshot());
  ipcMain.handle('app:getLogs', () => singbox.getLogs());
  ipcMain.handle('app:clearLogs', () => {
    singbox.clearLogs();
  });
  ipcMain.handle('tun:getConfigPreview', () =>
    singbox.getTunConfigPreview(store.getNodes(), store.getAppRules(), store.getTunSettings())
  );
  ipcMain.handle('core:restartBrowser', async () => {
    await singbox.startBrowserCore(store.getNodes());
    broadcastState();
    return singbox.getStatus();
  });

  ipcMain.handle(
    'nodes:import',
    async (_event, input: string, defaultBareProtocol?: 'socks' | 'http') => {
      const existing = store.getNodes();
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
        store.setNodes([...existing, ...addedNodes]);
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
    const nextNodes = store.getNodes().filter((n) => n.id !== nodeId);
    store.setNodes(nextNodes);

    const tun = store.getTunSettings();
    if (tun.defaultOutbound === nodeId) {
      store.setTunSettings({ defaultOutbound: 'direct' });
    }

    const tabs = tabManager.getTabsState().tabs;
    for (const tab of tabs) {
      if (tab.nodeId === nodeId) {
        await tabManager.setTabNode(tab.id, 'direct', false);
      }
    }

    await syncBrowserCoreAndTabs();
  });

  ipcMain.handle('nodes:clearAll', async () => {
    store.setNodes([]);
    store.setTunSettings({ defaultOutbound: 'direct' });
    const tabs = tabManager.getTabsState().tabs;
    for (const tab of tabs) {
      if (tab.nodeId !== 'direct') {
        await tabManager.setTabNode(tab.id, 'direct', false);
      }
    }
    await syncBrowserCoreAndTabs();
  });

  ipcMain.handle('nodes:testOne', async (_event, nodeId: string) => {
    const nodes = store.getNodes();
    const target = nodes.find((n) => n.id === nodeId);
    if (!target) return null;

    if (!singbox.getStatus().browserCoreRunning && nodes.length > 0) {
      await singbox.startBrowserCore(nodes);
    }

    const updated = await testProxyNode(target);
    const merged = store.getNodes().map((n) => (n.id === nodeId ? updated : n));
    store.setNodes(merged);
    await tabManager?.refreshProxiesForNodes();
    broadcastState();
    return updated;
  });

  ipcMain.handle('nodes:lookupExitIp', async (_event, nodeIdOrTarget: string) => {
    const resolved = resolveTargetNode(store.getNodes(), nodeIdOrTarget);
    if (!resolved) return null;
    if (resolved.exitIp) return resolved;
    return await lookupNodeExitIpDeduped(resolved.id);
  });

  ipcMain.handle('nodes:testAll', async () => {
    const nodes = store.getNodes();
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
            broadcastState();
          }
        },
      });

      const resultMap = new Map(results.map((r) => [r.id, r]));
      const merged = store.getNodes().map((n) => resultMap.get(n.id) ?? n);
      store.setNodes(merged, true);
      await tabManager?.refreshProxiesForNodes();
      broadcastState();
      return merged;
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
      const existing = store.getNodes();
      const usedPorts = new Set(existing.map((n) => n.localPort));
      const parsed = parseProxyInput(payload, usedPorts, subId);

      sub.updatedAt = Date.now();
      sub.nodeCount = parsed.nodes.length;
      if (parsed.nodes.length === 0 && parsed.errors.length > 0) {
        sub.lastError = parsed.errors[0];
      }

      store.setSubscriptions([...store.getSubscriptions(), sub]);
      if (parsed.nodes.length > 0) {
        store.setNodes([...existing, ...parsed.nodes]);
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
    const subs = store.getSubscriptions();
    const sub = subs.find((s) => s.id === subId);
    if (!sub) {
      throw new Error('订阅不存在');
    }

    try {
      const payload = await fetchSubscriptionPayload(sub.url);
      const keptNodes = store.getNodes().filter((n) => n.subscriptionId !== subId);
      const usedPorts = new Set(keptNodes.map((n) => n.localPort));
      const parsed = parseProxyInput(payload, usedPorts, subId);

      const updatedSub: Subscription = {
        ...sub,
        updatedAt: Date.now(),
        nodeCount: parsed.nodes.length,
        lastError: parsed.nodes.length === 0 && parsed.errors.length > 0 ? parsed.errors[0] : undefined,
      };

      store.setSubscriptions(subs.map((s) => (s.id === subId ? updatedSub : s)));
      store.setNodes([...keptNodes, ...parsed.nodes]);
      await syncBrowserCoreAndTabs();

      return { subscription: updatedSub, added: parsed.nodes.length, errors: parsed.errors };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const updatedSub: Subscription = { ...sub, lastError: msg };
      store.setSubscriptions(subs.map((s) => (s.id === subId ? updatedSub : s)));
      broadcastState();
      return { subscription: updatedSub, added: 0, errors: [msg] };
    }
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

  // Browser Tabs & Edge Tools
  ipcMain.handle('tabs:getAll', () => tabManager.getTabsState());
  ipcMain.handle(
    'tabs:create',
    async (_event, options?: { url?: string; nodeId?: string; incognito?: boolean }) => {
      const created = await tabManager.createTab(options);
      ensureTargetExitIpInBackground(created.nodeId);
      return created;
    }
  );
  ipcMain.handle('tabs:close', (_event, tabId: string) => {
    tabManager.closeTab(tabId);
  });
  ipcMain.handle('tabs:activate', (_event, tabId: string) => {
    tabManager.activateTab(tabId);
    const active = tabManager.getTabsState().tabs.find((t) => t.id === tabId);
    ensureTargetExitIpInBackground(active?.nodeId);
  });
  ipcMain.handle('tabs:navigate', (_event, tabId: string, urlOrQuery: string) =>
    tabManager.navigate(tabId, urlOrQuery)
  );
  ipcMain.handle('tabs:goBack', (_event, tabId: string) => {
    tabManager.goBack(tabId);
  });
  ipcMain.handle('tabs:goForward', (_event, tabId: string) => {
    tabManager.goForward(tabId);
  });
  ipcMain.handle('tabs:reload', (_event, tabId: string) => {
    tabManager.reload(tabId);
  });
  ipcMain.handle('tabs:stop', (_event, tabId: string) => {
    tabManager.stop(tabId);
  });
  ipcMain.handle(
    'tabs:setNode',
    async (_event, tabId: string, nodeId: string, reloadAfter?: boolean) => {
      await tabManager.setTabNode(tabId, nodeId, reloadAfter);
      ensureTargetExitIpInBackground(nodeId);
    }
  );
  ipcMain.handle('tabs:clearData', (_event, tabId: string) => tabManager.clearTabData(tabId));
  ipcMain.handle('tabs:openDevTools', (_event, tabId: string) => {
    tabManager.openDevTools(tabId);
  });
  ipcMain.handle('tabs:setZoom', (_event, tabId: string, zoomFactor: number) =>
    tabManager.setTabZoom(tabId, zoomFactor)
  );
  ipcMain.handle(
    'tabs:findInPage',
    (_event, tabId: string, text: string, options?: { forward?: boolean; findNext?: boolean }) => {
      tabManager.findInPage(tabId, text, options);
    }
  );
  ipcMain.handle('tabs:stopFindInPage', (_event, tabId: string) => {
    tabManager.stopFindInPage(tabId);
  });
  ipcMain.handle('tabs:print', (_event, tabId: string) => {
    tabManager.printTab(tabId);
  });
  ipcMain.handle('tabs:screenshot', async (_event, tabId: string) => {
    const img = await tabManager.captureScreenshot(tabId);
    if (!img) return { copied: false };
    clipboard.writeImage(img);
    if (!mainWindow) return { copied: true };
    const res = await dialog.showSaveDialog(mainWindow, {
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
  ipcMain.handle('tabs:setSplit', (_event, tabId: string | null) => {
    tabManager.setSplitTab(tabId);
  });
  ipcMain.handle('tabs:setSplitBounds', (_event, left: ViewportBounds, right: ViewportBounds) => {
    tabManager.setSplitBounds(left, right);
  });
  ipcMain.handle('tabs:setBounds', (_event, bounds: ViewportBounds) => {
    tabManager.setViewportBounds(bounds);
  });
  ipcMain.handle('tabs:setVisible', (_event, visible: boolean) => {
    tabManager.setBrowserVisible(visible);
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
    if (found?.savePath && fs.existsSync(found.savePath)) {
      await shell.openPath(found.savePath);
    }
  });
  ipcMain.handle('downloads:show', (_event, id: string) => {
    const found = downloadsList.find((d) => d.id === id);
    if (found?.savePath && fs.existsSync(found.savePath)) {
      shell.showItemInFolder(found.savePath);
    }
  });
  ipcMain.handle('downloads:clear', () => {
    downloadsList = [];
    broadcastDownloads();
  });
  ipcMain.handle(
    'data:clearAll',
    async (_event, opts: { cache?: boolean; cookies?: boolean; history?: boolean; downloads?: boolean }) => {
      await tabManager.clearAllSessionsData({ cache: opts.cache, cookies: opts.cookies });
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
  ipcMain.handle('apps:pickExe', async () => {
    if (!mainWindow) return null;
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择要分流的应用程序 (.exe)',
      properties: ['openFile'],
      filters: [
        { name: 'Windows 可执行程序', extensions: ['exe'] },
        { name: '所有文件', extensions: ['*'] },
      ],
    });
    if (res.canceled || res.filePaths.length === 0) return null;
    const exePath = res.filePaths[0];
    return {
      name: path.basename(exePath),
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
      await singbox.reloadTun(store.getNodes(), store.getAppRules(), store.getTunSettings());
    }
    broadcastState();
    return newRule;
  });

  ipcMain.handle('apps:updateRule', async (_event, rule: AppRouteRule) => {
    store.setAppRules(store.getAppRules().map((r) => (r.id === rule.id ? rule : r)));
    if (singbox.getStatus().tunRunning) {
      await singbox.reloadTun(store.getNodes(), store.getAppRules(), store.getTunSettings());
    }
    broadcastState();
  });

  ipcMain.handle('apps:deleteRule', async (_event, ruleId: string) => {
    store.setAppRules(store.getAppRules().filter((r) => r.id !== ruleId));
    if (singbox.getStatus().tunRunning) {
      await singbox.reloadTun(store.getNodes(), store.getAppRules(), store.getTunSettings());
    }
    broadcastState();
  });

  ipcMain.handle('tun:updateSettings', async (_event, patch: Partial<TunSettings>) => {
    const next = store.setTunSettings(patch);
    if (singbox.getStatus().tunRunning) {
      await singbox.reloadTun(store.getNodes(), store.getAppRules(), next);
    }
    broadcastState();
    return next;
  });

  ipcMain.handle('tun:start', async () => {
    const settings = store.setTunSettings({ enabled: true });
    const status = await singbox.startTun(store.getNodes(), store.getAppRules(), settings);
    broadcastState();
    return status;
  });

  ipcMain.handle('tun:stop', async () => {
    store.setTunSettings({ enabled: false });
    const status = await singbox.stopTun();
    broadcastState();
    return status;
  });

  ipcMain.handle('tun:reload', async () => {
    const status = await singbox.reloadTun(
      store.getNodes(),
      store.getAppRules(),
      store.getTunSettings()
    );
    broadcastState();
    return status;
  });

  // Frameless Edge/Chrome window controls
  ipcMain.handle('window:minimize', () => {
    mainWindow?.minimize();
  });
  ipcMain.handle('window:toggleMaximize', () => {
    if (!mainWindow) return false;
    if (mainWindow.isMaximized()) {
      mainWindow.unmaximize();
      return false;
    }
    mainWindow.maximize();
    return true;
  });
  ipcMain.handle('window:toggleFullscreen', () => {
    if (!mainWindow) return false;
    const next = !mainWindow.isFullScreen();
    mainWindow.setFullScreen(next);
    return next;
  });
  ipcMain.handle('window:close', () => {
    mainWindow?.close();
  });
  ipcMain.handle('window:isMaximized', () => Boolean(mainWindow?.isMaximized()));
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
    mainWindow = win;

    tabManager = new TabManager(win, () => store.getNodes(), () => {});
    const rendererHtml = resolveRendererHtml();
    assert.equal(fs.existsSync(rendererHtml), true, `Renderer HTML missing at ${rendererHtml}`);
    await win.loadFile(rendererHtml);

    const tabA = await tabManager.createTab({ nodeId: parsed.nodes[0].id });
    const tabB = await tabManager.createTab({ nodeId: parsed.nodes[1].id });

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

    tabManager.destroy();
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

async function createMainWindow(): Promise<void> {
  const userDataDir = app.getPath('userData');
  store = new StateStore(userDataDir, {
    onWarn: (msg) => appendAppLog('warn', msg),
  });
  store.load();

  singbox = new SingboxManager({
    userDataDir,
    onLog: (entry) => broadcastLog(entry),
    onStatusChange: () => broadcastState(),
  });
  await singbox.init();

  const win = new BrowserWindow({
    width: 1380,
    height: 860,
    minWidth: 980,
    minHeight: 620,
    frame: false,
    backgroundColor: '#e8eaed',
    title: 'MultiRoute Browser',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.resolve(__dirname, '..', 'preload', 'index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  mainWindow = win;

  win.on('maximize', () => {
    if (!win.isDestroyed()) win.webContents.send('events:windowMaximized', true);
  });
  win.on('unmaximize', () => {
    if (!win.isDestroyed()) win.webContents.send('events:windowMaximized', false);
  });

  tabManager = new TabManager(win, () => store.getNodes(), {
    onTabsChanged: (payload) => {
      if (!win.isDestroyed()) {
        win.webContents.send('events:tabsUpdated', payload);
      }
    },
    onFindResult: (result) => {
      if (!win.isDestroyed()) {
        win.webContents.send('events:findResult', result);
      }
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
    onHistoryVisit: ({ url, title, nodeId }) => {
      store.addHistoryEntry({
        id: `hist_${crypto.randomBytes(5).toString('hex')}`,
        url,
        title,
        nodeId,
        visitedAt: Date.now(),
      });
      broadcastState();
    },
  });

  registerIpcHandlers();

  win.on('closed', () => {
    if (mainWindow === win) {
      mainWindow = null;
    }
  });

  await win.loadFile(resolveRendererHtml());

  if (store.getNodes().length > 0) {
    await singbox.startBrowserCore(store.getNodes());
  }

  if (tabManager.getTabsState().tabs.length === 0) {
    await tabManager.createTab({ url: 'about:home', nodeId: 'direct' });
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

    const win = new BrowserWindow({
      width: 1380,
      height: 860,
      show: false,
      frame: false,
      backgroundColor: '#e8eaed',
      webPreferences: {
        preload: path.resolve(__dirname, '..', 'preload', 'index.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
      },
    });
    mainWindow = win;
    tabManager = new TabManager(win, () => store.getNodes(), (payload) => {
      if (!win.isDestroyed()) win.webContents.send('events:tabsUpdated', payload);
    });
    registerIpcHandlers();

    await win.loadFile(resolveRendererHtml());
    await tabManager.createTab({ url: 'about:home', nodeId: 'country:US' });
    await tabManager.createTab({ url: 'about:home', nodeId: 'country:JP' });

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

    tabManager.destroy();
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

app.whenReady().then(async () => {
  if (isSmokeTest) {
    await runSmokeTest();
    return;
  }
  if (capturePreviewDir) {
    await runPreviewCapture(capturePreviewDir);
    return;
  }
  await createMainWindow();
});

app.on('before-quit', (event) => {
  if (isSmokeTest || isShuttingDown) return;
  isShuttingDown = true;
  event.preventDefault();
  void (async () => {
    try {
      tabManager?.destroy();
      await singbox?.shutdown();
    } catch {
      // ignore
    } finally {
      app.exit(0);
    }
  })();
});

app.on('window-all-closed', () => {
  if (!isSmokeTest && process.platform !== 'darwin') {
    app.quit();
  }
});
