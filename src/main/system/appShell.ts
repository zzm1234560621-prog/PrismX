import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { BrowserWindow, Menu, Tray, app, nativeImage, screen } from 'electron';
import { matchShortcutInput } from '../../shared/shortcuts';
import type { ShortcutAction } from '../../shared/shortcuts';
import type { SessionSnapshot, SessionTabRecord } from '../../shared/types';
import { HOME_URL, TabManager } from '../browser/tabManager';
import type { DetachedTab } from '../browser/tabManager';
import { collectKeepPartitions, planPartitionGc } from '../storage/partitionGc';
import { shouldDestroyHiddenWindowInTray } from '../../shared/performanceProfile';
import { createTrayIconRgba, decideCloseShortcutBehavior, shouldHideLastWindowToBackground } from './backgroundMode';
import type { WindowViewId } from '../system/backgroundMode';
import { closeTabInContext, detachTabToStandaloneWindow } from '../ipc/browser';
import type { MainCtx, WindowContext } from '../ipc/context';
import { getRuntimeNodes, startTunRouting, stopTunRouting, triggerBrowserCountryFailover } from '../ipc/router';

let appTray: Tray | null = null;
let lastTrayState: { tunRunning: boolean; keepRunningInBackground: boolean } | null = null;
let windowSeq = 0;
let hasLoggedBackgroundHide = false;
let sessionPersistTimer: NodeJS.Timeout | null = null;
/** In-session tab snapshot captured right before releasing a hidden tray window. */
let trayReleasedSession: SessionSnapshot | null = null;
const lastShortcutByWindow = new Map<number, { action: ShortcutAction; at: number }>();

export function hasTray(): boolean {
  return appTray !== null;
}

export function destroyTray(): void {
  if (appTray) {
    try {
      appTray.destroy();
    } catch {
      // Tray may already be gone during shutdown.
    }
    appTray = null;
  }
  lastTrayState = null;
}

export function resolveRendererHtml(): string {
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

export function persistSessionSnapshot(mainCtx: MainCtx): void {
  if (!mainCtx.store) return;
  const snapshot = buildSessionSnapshot(mainCtx.firstWindowContext());
  mainCtx.store.setSession(snapshot, 'debounced');
}

function scheduleSessionSnapshot(mainCtx: MainCtx): void {
  if (sessionPersistTimer) return;
  sessionPersistTimer = setTimeout(() => {
    sessionPersistTimer = null;
    persistSessionSnapshot(mainCtx);
  }, 1200);
  sessionPersistTimer.unref?.();
}

/** Deletes Chromium partitions no longer referenced by session / history / environments. */
export async function pruneStalePartitions(mainCtx: MainCtx): Promise<void> {
  try {
    const userDataDir = app.getPath('userData');
    const partitionRoot = path.join(userDataDir, 'Partitions');
    const session = mainCtx.store.getSession();
    const keep = collectKeepPartitions({
      history: mainCtx.store.getHistory(),
      profiles: mainCtx.store.getProfiles(),
      sessionPartitions: (session?.tabs ?? []).map((tab) => tab.partition),
    });
    const plan = planPartitionGc({ partitionRoot, keep });
    if (plan.remove.length === 0) return;

    // Deleting thousands of cache files blocks the main process, so yield to the
    // event loop between batches instead of freezing the UI on startup.
    let removed = 0;
    for (let index = 0; index < plan.remove.length; index += 1) {
      try {
        await fs.promises.rm(path.join(partitionRoot, plan.remove[index]), { recursive: true, force: true });
        removed += 1;
      } catch {
        // A partition may be locked by a just-closed tab; it is retried next boot.
      }
      if (index % 4 === 3) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
    }
    if (removed > 0) {
      mainCtx.appendAppLog(
        'info',
        `已清理 ${removed} 个未使用的标签页分区，释放约 ${(plan.reclaimBytes / 1024 / 1024).toFixed(1)} MB 磁盘空间`
      );
      mainCtx.broadcastState();
    }
  } catch (err) {
    mainCtx.appendAppLog('warn', `清理标签页分区失败: ${err instanceof Error ? err.message : String(err)}`);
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

export function restoreOrCreateMainWindow(mainCtx: MainCtx, targetView?: WindowViewId): void {
  const existing = [...mainCtx.windows.values()].find((ctx) => !ctx.win.isDestroyed());
  if (existing) {
    if (existing.win.isMinimized()) existing.win.restore();
    existing.win.show();
    existing.win.focus();
    if (existing.tabManager.getTabsState().tabs.length === 0) {
      void existing.tabManager.createTab({ url: 'about:home', nodeId: 'direct' }).then((tab) => {
        mainCtx.ensureTargetExitIpInBackground(tab.nodeId);
      });
    }
    if (targetView === 'routing') {
      mainCtx.safeSend(existing.win, 'events:shortcutAction', 'open-routing');
    } else if (targetView === 'settings') {
      mainCtx.safeSend(existing.win, 'events:shortcutAction', 'open-settings');
    }
    return;
  }
  if (app.isReady() && mainCtx.store) {
    const restoreSession =
      trayReleasedSession ??
      (mainCtx.store.getBrowserSettings().startupBehavior === 'new-tab' ? null : mainCtx.store.getSession());
    trayReleasedSession = null;
    void createBrowserWindow(mainCtx, {
      initialTab: { url: 'about:home', nodeId: 'direct' },
      restoreSession,
    }).then((ctx) => {
      if (targetView === 'routing') {
        mainCtx.safeSend(ctx.win, 'events:shortcutAction', 'open-routing');
      } else if (targetView === 'settings') {
        mainCtx.safeSend(ctx.win, 'events:shortcutAction', 'open-settings');
      }
    });
  }
}

async function toggleTunFromTray(mainCtx: MainCtx): Promise<void> {
  if (!mainCtx.singbox || !mainCtx.store) return;
  try {
    if (mainCtx.singbox.getStatus().tunRunning) {
      await stopTunRouting(mainCtx);
    } else {
      await startTunRouting(mainCtx);
    }
  } catch (err) {
    mainCtx.appendAppLog('error', `托盘切换 TUN 失败: ${err instanceof Error ? err.message : String(err)}`);
    restoreOrCreateMainWindow(mainCtx, 'routing');
  }
}

export function refreshSystemTray(mainCtx: MainCtx): void {
  if (!appTray || mainCtx.isShuttingDown) return;
  const tunRunning = Boolean(mainCtx.singbox?.getStatus().tunRunning);
  const keepBg = mainCtx.store ? mainCtx.store.getBrowserSettings().keepRunningInBackground !== false : true;
  appTray.setToolTip(tunRunning ? 'PrismX — 软件分流 (TUN) 后台运行中' : 'PrismX');

  // Rebuilding the native menu on every state broadcast is wasteful (and can
  // briefly close an open tray menu); only rebuild when the visible state changed.
  const stateChanged =
    !lastTrayState ||
    lastTrayState.tunRunning !== tunRunning ||
    lastTrayState.keepRunningInBackground !== keepBg;
  if (!stateChanged) return;
  lastTrayState = { tunRunning, keepRunningInBackground: keepBg };

  const menu = Menu.buildFromTemplate([
    { label: `PrismX v${app.getVersion()}`, enabled: false },
    {
      label: tunRunning ? '● 软件分流 (TUN)：运行中' : '○ 软件分流 (TUN)：未启动',
      enabled: false,
    },
    { type: 'separator' },
    { label: '显示主窗口', click: () => restoreOrCreateMainWindow(mainCtx) },
    { label: '打开软件分流', click: () => restoreOrCreateMainWindow(mainCtx, 'routing') },
    {
      label: tunRunning ? '停止软件分流 (TUN)' : '启动软件分流 (TUN)',
      click: () => void toggleTunFromTray(mainCtx),
    },
    { type: 'separator' },
    {
      label: '关闭窗口时保持后台运行',
      type: 'checkbox',
      checked: keepBg,
      click: (item) => {
        if (!mainCtx.store) return;
        mainCtx.store.setBrowserSettings({ keepRunningInBackground: Boolean(item.checked) });
        mainCtx.broadcastState();
      },
    },
    { type: 'separator' },
    {
      label: '彻底退出 PrismX',
      click: () => {
        mainCtx.isForceQuitting = true;
        app.quit();
      },
    },
  ]);
  appTray.setContextMenu(menu);
}

export function initSystemTray(mainCtx: MainCtx): void {
  if (mainCtx.isSmokeTest || mainCtx.capturePreviewDir || appTray) return;
  try {
    appTray = new Tray(createTrayNativeImage());
    if (process.platform !== 'darwin') {
      appTray.on('click', () => restoreOrCreateMainWindow(mainCtx));
    }
    lastTrayState = null;
    refreshSystemTray(mainCtx);
  } catch (err) {
    mainCtx.appendAppLog('warn', `创建系统托盘图标失败: ${err instanceof Error ? err.message : String(err)}`);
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

function dispatchWindowShortcut(mainCtx: MainCtx, ctx: WindowContext | undefined, action: ShortcutAction): void {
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
      mainCtx.safeSend(ctx.win, 'events:shortcutAction', 'show-browser-view');
      return;
    case 'reopen-closed-tab':
      void ctx.tabManager.reopenLastClosedTab().then((tab) => {
        if (tab) {
          mainCtx.ensureTargetExitIpInBackground(tab.nodeId);
          mainCtx.safeSend(ctx.win, 'events:shortcutAction', 'show-browser-view');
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
      void createBrowserWindow(mainCtx, { initialTab: { url: 'about:home', nodeId: 'direct' } });
      return;
    case 'new-incognito-tab':
      void ctx.tabManager.createTab({ incognito: true });
      mainCtx.safeSend(ctx.win, 'events:shortcutAction', 'show-browser-view');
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
      mainCtx.safeSend(ctx.win, 'events:shortcutAction', 'show-browser-view');
      return;
    case 'prev-tab':
      ctx.tabManager.switchTabByOffset(-1);
      mainCtx.safeSend(ctx.win, 'events:shortcutAction', 'show-browser-view');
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
      mainCtx.safeSend(ctx.win, 'events:shortcutAction', 'show-browser-view');
      return;
    }
    case 'select-last-tab':
      ctx.tabManager.activateTabByIndex(9);
      mainCtx.safeSend(ctx.win, 'events:shortcutAction', 'show-browser-view');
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
      mainCtx.safeSend(ctx.win, 'events:shortcutAction', action);
      return;
    default:
      mainCtx.safeSend(ctx.win, 'events:shortcutAction', action);
  }
}

export function setupApplicationMenu(mainCtx: MainCtx): void {
  if (process.platform !== 'darwin') {
    Menu.setApplicationMenu(null);
    return;
  }

  const dispatchActive = (action: ShortcutAction) => {
    dispatchWindowShortcut(mainCtx, mainCtx.getPreferredWindowContext(), action);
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

export async function createBrowserWindow(mainCtx: MainCtx, options?: {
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
      sandbox: true,
      backgroundThrottling: true,
    },
  });

  win.on('maximize', () => {
    mainCtx.safeSend(win, 'events:windowMaximized', true);
  });
  win.on('unmaximize', () => {
    mainCtx.safeSend(win, 'events:windowMaximized', false);
  });
  win.on('enter-full-screen', () => {
    tm.setWindowFullscreen(true);
    mainCtx.safeSend(win, 'events:windowFullscreen', true);
  });
  win.on('leave-full-screen', () => {
    tm.setWindowFullscreen(false);
    mainCtx.safeSend(win, 'events:windowFullscreen', false);
  });

  let historyBroadcastTimer: NodeJS.Timeout | null = null;
  const scheduleHistoryBroadcast = () => {
    if (historyBroadcastTimer) clearTimeout(historyBroadcastTimer);
    historyBroadcastTimer = setTimeout(() => {
      historyBroadcastTimer = null;
      mainCtx.broadcastState();
    }, 600);
    historyBroadcastTimer.unref?.();
  };

  /** Permission prompts raised by this window; rejected when the window closes. */
  const pendingPermissionIds = new Set<string>();

  const tm = new TabManager(win, () => getRuntimeNodes(mainCtx), {
    enableSpareTab: !mainCtx.isSmokeTest && mainCtx.getPerformanceProfile().enableSpareTab,
    getBrowserSettings: () => mainCtx.store.getBrowserSettings(),
    getPerformanceProfile: () => mainCtx.getPerformanceProfile(),
    ensureProxyCoreReady: () => mainCtx.ensureBrowserCoreRunning(),
    onCountryLoadFailure: (countryCode) => triggerBrowserCountryFailover(countryCode),
    onProxyFallbackWarning: (requestedTargetId) => {
      mainCtx.appendAppLog(
        'warn',
        `代理节点不可用 (${requestedTargetId})，该标签页已临时回退直连，请注意检查出口 IP`
      );
    },
    onShortcut: (action) => {
      dispatchWindowShortcut(mainCtx, ctx, action);
    },
    onTabsChanged: (payload) => {
      mainCtx.safeSend(win, 'events:tabsUpdated', payload);
      scheduleSessionSnapshot(mainCtx);
    },
    onPermissionRequest: (handle) => {
      mainCtx.pendingPermissionPrompts.set(handle.payload.id, handle);
      pendingPermissionIds.add(handle.payload.id);
      mainCtx.safeSend(win, 'events:permissionRequest', handle.payload);
      if (!win.isFocused()) {
        mainCtx.appendAppLog('info', `网页请求权限：${handle.payload.origin} (${handle.payload.permission})`);
      }
    },
    onSiteZoomChange: (origin, zoomFactor) => {
      if (!mainCtx.store) return;
      const current = mainCtx.store.getBrowserSettings();
      mainCtx.store.setBrowserSettings({
        siteZoom: { ...(current.siteZoom ?? {}), [origin]: zoomFactor },
      });
    },
    onFullscreenChanged: (fullscreen) => {
      mainCtx.safeSend(win, 'events:windowFullscreen', fullscreen);
    },
    onFindResult: (result) => {
      mainCtx.safeSend(win, 'events:findResult', result);
    },
    onDownloadUpdate: (item) => {
      const idx = mainCtx.downloadsList.findIndex((d) => d.id === item.id);
      if (idx >= 0) {
        mainCtx.downloadsList[idx] = item;
      } else {
        mainCtx.downloadsList = [item, ...mainCtx.downloadsList].slice(0, 100);
      }
      mainCtx.broadcastDownloads();
    },
    onHistoryVisit: ({ url, title, nodeId, partition, fingerprintProtection, zoomFactor }) => {
      mainCtx.store.addHistoryEntry(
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
      mainCtx.store.schedulePersist(2000);
      scheduleHistoryBroadcast();
    },
    onHistoryTitleUpdate: ({ url, partition, title }) => {
      if (mainCtx.store.updateHistoryTitle(url, partition, title)) {
        mainCtx.store.schedulePersist(2000);
        scheduleHistoryBroadcast();
      }
    },
    onSessionCreated: async (ses) => {
      if (!mainCtx.extensionManager) return;
      const exts = mainCtx.store.getExtensions();
      const changed = await mainCtx.extensionManager.syncSessionExtensions(ses, exts);
      if (changed) {
        mainCtx.store.setExtensions(exts, true);
        mainCtx.broadcastState();
      }
    },
  });

  windowSeq += 1;
  const ctx: WindowContext = { id: windowSeq, win, tabManager: tm, activeView: 'browser' };
  const wcId = win.webContents.id;
  mainCtx.windows.set(wcId, ctx);

  // Release offscreen GPU compositor surfaces & spare renderers when minimized
  // or hidden to tray, and destroy the hidden tray window after a grace period
  // to reclaim the entire UI renderer + GPU process (~150-300 MB RAM).
  let trayDestroyTimer: NodeJS.Timeout | null = null;
  const clearTrayDestroyTimer = () => {
    if (trayDestroyTimer) {
      clearTimeout(trayDestroyTimer);
      trayDestroyTimer = null;
    }
  };
  const scheduleTrayWindowRelease = (delayMs?: number) => {
    clearTrayDestroyTimer();
    if (mainCtx.isSmokeTest || Boolean(mainCtx.capturePreviewDir) || !appTray) return;
    const waitMs = Math.max(
      10_000,
      delayMs ?? mainCtx.getPerformanceProfile().trayDestroyWindowDelayMs,
    );
    trayDestroyTimer = setTimeout(() => {
      trayDestroyTimer = null;
      if (win.isDestroyed()) return;
      const settings = mainCtx.store?.getBrowserSettings();
      const mediaState = tm.hasActiveMediaOrDownloads();
      const recentAgentCutoff = Date.now() - 120_000;
      const hasRecentAgentActivity = Boolean(
        mainCtx.agentServer
          ?.getConnectedAgents()
          .some((agent) => agent.lastSeenAt >= recentAgentCutoff),
      );
      const canDestroy = shouldDestroyHiddenWindowInTray({
        enabled: settings?.releaseWindowInTray !== false,
        keepRunningInBackground: settings?.keepRunningInBackground !== false,
        hasTray: Boolean(appTray),
        isAutomatedRun: mainCtx.isSmokeTest || Boolean(mainCtx.capturePreviewDir),
        isForceQuitting: mainCtx.isForceQuitting,
        isVisible: win.isVisible(),
        hasAudibleTab: mediaState.hasAudibleTab,
        hasActiveDownload: mediaState.hasActiveDownload,
        hasRecentAgentActivity,
      });
      if (!canDestroy) {
        // Still hidden in tray, just protected by active audio/download/AI: re-check later.
        if (
          !win.isVisible() &&
          settings?.releaseWindowInTray !== false &&
          settings?.keepRunningInBackground !== false &&
          Boolean(appTray) &&
          !mainCtx.isForceQuitting
        ) {
          scheduleTrayWindowRelease(60_000);
        }
        return;
      }
      // Capture in-session tabs before tearing down the BrowserWindow so clicking
      // the tray icon brings every tab back seamlessly (as 0-RAM sleeping tabs).
      trayReleasedSession = buildSessionSnapshot(ctx);
      persistSessionSnapshot(mainCtx);
      mainCtx.store?.flush();
      mainCtx.appendAppLog(
        'info',
        '窗口已在托盘闲置超时，已自动释放界面与 GPU 内存（软件分流保持后台运行，点击托盘图标随时恢复）',
      );
      win.destroy();
    }, waitMs);
    trayDestroyTimer.unref?.();
  };

  const handleWindowHidden = () => {
    tm.onWindowHidden();
    mainCtx.syncWindowVisibility();
    // Only schedule full window destruction when hidden to system tray (not taskbar minimize).
    if (!win.isDestroyed() && !win.isVisible()) {
      scheduleTrayWindowRelease();
    }
  };
  const handleWindowMinimized = () => {
    tm.onWindowHidden();
    mainCtx.syncWindowVisibility();
  };
  const handleWindowShown = () => {
    clearTrayDestroyTimer();
    tm.onWindowShown(ctx.activeView === 'browser');
    mainCtx.flushWindowOnVisible(ctx);
  };
  win.on('hide', handleWindowHidden);
  win.on('minimize', handleWindowMinimized);
  win.on('show', handleWindowShown);
  win.on('restore', handleWindowShown);
  if (options?.show === false) {
    tm.onWindowHidden();
    if (appTray) {
      scheduleTrayWindowRelease();
    }
  }
  mainCtx.syncWindowVisibility();

  win.webContents.on('before-input-event', (event, input) => {
    const action = matchShortcutInput(input, process.platform);
    if (!action) return;
    event.preventDefault();
    dispatchWindowShortcut(mainCtx, ctx, action);
  });

  win.on('close', (event) => {
    const keepBg = mainCtx.store ? mainCtx.store.getBrowserSettings().keepRunningInBackground !== false : true;
    const hideToTray = shouldHideLastWindowToBackground({
      isForceQuitting: mainCtx.isForceQuitting,
      isAutomatedRun: mainCtx.isSmokeTest || Boolean(mainCtx.capturePreviewDir),
      openWindowCount: mainCtx.windows.size,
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
      mainCtx.appendAppLog('info', '主窗口已隐藏到系统托盘 / 菜单栏继续后台运行（软件分流保持开启，可通过托盘或 Cmd+Q 彻底退出）');
    }
  });

  win.on('closed', () => {
    clearTrayDestroyTimer();
    if (historyBroadcastTimer) {
      clearTimeout(historyBroadcastTimer);
      historyBroadcastTimer = null;
    }
    // The renderer that owns these prompts is gone: deny instead of leaking a
    // pending promise (and the tab's WebContents) forever.
    for (const id of pendingPermissionIds) {
      const pending = mainCtx.pendingPermissionPrompts.get(id);
      if (!pending) continue;
      mainCtx.pendingPermissionPrompts.delete(id);
      try {
        pending.resolve(false);
      } catch {
        // A prompt already settled during teardown.
      }
    }
    pendingPermissionIds.clear();
    lastShortcutByWindow.delete(ctx.id);
    tm.destroy();
    mainCtx.windows.delete(wcId);
    mainCtx.syncWindowVisibility();
    mainCtx.scheduleBrowserCoreIdleCheck(15_000);
  });

  await win.loadFile(resolveRendererHtml());
  if (win.isDestroyed()) return ctx;
  if (options?.initialDetachedTab) {
    tm.adoptTab(options.initialDetachedTab, true);
    mainCtx.ensureTargetExitIpInBackground(options.initialDetachedTab.state.nodeId);
  } else if (tm.getTabsState().tabs.length === 0 && (options?.restoreSession?.tabs.length ?? 0) > 0) {
    // Restore the previous session (also covers crash recovery).
    if (mainCtx.bootCoreTask) await mainCtx.bootCoreTask.catch(() => {});
    const session = options!.restoreSession!;
    const activeIndex = Math.min(Math.max(0, session.activeIndex), session.tabs.length - 1);
    const startHidden = options?.show === false;
    let activeId: string | null = null;
    // Count restored tabs per profile and update the store once after the loop:
    // rewriting the whole profile list for every tab is wasteful during restore.
    const profileUsage = new Map<string, number>();
    for (let index = 0; index < session.tabs.length; index += 1) {
      const record = session.tabs[index];
      const profile = mainCtx.resolveProfileForTab(record.profileId);
      const isBackground = index !== activeIndex;
      try {
        // Lazy session restore: only materialize the active tab on a visible
        // window; background tabs (and all tabs when launching minimized to
        // tray) stay sleeping at 0 MB RAM until clicked.
        const created = await tm.createTab({
          url: record.url,
          title: record.title,
          nodeId: record.nodeId,
          ...(record.partition ? { partition: record.partition } : {}),
          ...(typeof record.fingerprintProtection === 'boolean'
            ? { fingerprintProtection: record.fingerprintProtection }
            : {}),
          ...(typeof record.zoomFactor === 'number' ? { zoomFactor: record.zoomFactor } : {}),
          ...(profile?.fingerprint ? { fingerprint: profile.fingerprint } : {}),
          ...(record.profileId ? { profileId: record.profileId } : {}),
          background: isBackground,
          lazy: startHidden || isBackground,
        });
        if (record.profileId) {
          profileUsage.set(record.profileId, (profileUsage.get(record.profileId) ?? 0) + 1);
        }
        if (index === activeIndex) activeId = created.id;
      } catch (err) {
        mainCtx.appendAppLog(
          'warn',
          `恢复标签页失败 (${record.url}): ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
    if (activeId && !startHidden) tm.activateTab(activeId);
    if (profileUsage.size > 0) {
      const now = Date.now();
      mainCtx.store.setProfiles(
        mainCtx.store.getProfiles().map((item) => {
          const runs = profileUsage.get(item.id);
          return runs
            ? { ...item, lastUsedAt: now, runCount: (item.runCount ?? 0) + runs }
            : item;
        }),
        false,
      );
    }
    if (session.tabs.length > 0) {
      mainCtx.appendAppLog('info', `已恢复上次会话的 ${session.tabs.length} 个标签页`);
      mainCtx.store.setProfiles(mainCtx.store.getProfiles(), true);
    }
  } else if (tm.getTabsState().tabs.length === 0) {
    const initial = options?.initialTab ?? { url: 'about:home', nodeId: 'direct' };
    const created = await tm.createTab(initial);
    mainCtx.ensureTargetExitIpInBackground(created.nodeId);
  }

  return ctx;
}
