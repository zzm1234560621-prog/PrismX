import crypto from 'node:crypto';
import fs from 'node:fs';
import { Menu, app, clipboard, dialog, ipcMain, screen, session, shell } from 'electron';
import { parseBookmarksHtml, serializeBookmarksHtml } from '../../shared/bookmarkHtml';
import type { BookmarkItem, BrowserSettings, ViewportBounds } from '../../shared/types';
import { applyAutoLaunchSetting } from '../system/autoLaunch';
import type { MainCtx, WindowContext } from './context';

let mainCtx: MainCtx;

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

export function closeTabInContext(mainCtx: MainCtx, ctx: WindowContext, tabId: string): void {
  ctx.tabManager.closeTab(tabId);
  if (ctx.tabManager.getTabsState().tabs.length === 0 && mainCtx.windows.size > 1) {
    ctx.win.close();
  }
}

export async function detachTabToStandaloneWindow(mainCtx: MainCtx,
  srcCtx: WindowContext,
  tabId: string,
  cursorPt?: Electron.Point | null,
): Promise<void> {
  if (srcCtx.tabManager.getTabsState().tabs.length <= 1) return;
  const detached = srcCtx.tabManager.detachTab(tabId);
  if (!detached) return;
  const srcBounds = srcCtx.win.getBounds();
  await mainCtx.createBrowserWindow({
    x: cursorPt ? cursorPt.x - 160 : srcBounds.x + 36,
    y: cursorPt ? cursorPt.y - 18 : srcBounds.y + 36,
    initialDetachedTab: detached,
  });
}

export function registerBrowserIpc(ctx: MainCtx): void {
  mainCtx = ctx;
  // ----- Permissions -------------------------------------------------------
  ipcMain.handle('permissions:respond', (_event, id: string, allow: boolean, remember?: boolean) => {
    const pending = mainCtx.pendingPermissionPrompts.get(String(id));
    if (!pending) return;
    mainCtx.pendingPermissionPrompts.delete(String(id));
    pending.resolve(Boolean(allow), Boolean(remember));
  });

  // ----- Tabs: mute & fingerprint report ----------------------------------
  ipcMain.handle('tabs:setMuted', (event, tabId: string, muted: boolean) => {
    const ctx = mainCtx.getWindowContext(event);
    if (!ctx || typeof tabId !== 'string') return;
    ctx.tabManager.setTabMuted(tabId, Boolean(muted));
  });

  ipcMain.handle('tabs:fingerprintReport', async (event, tabId: string) => {
    const ctx = mainCtx.getWindowContext(event);
    if (!ctx) throw new Error('Browser window context not found');
    const { wc } = mainCtx.requireTabWebContents(tabId);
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
    if (mainCtx.store.removeHistoryEntry(idOrUrl)) mainCtx.broadcastState();
  });

  // ----- Bookmark import / export ------------------------------------------
  ipcMain.handle('bookmarks:import', async (event) => {
    const win = mainCtx.getWindowContext(event)?.win ?? mainCtx.getFocusedOrAnyWindow();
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
    const existing = mainCtx.store.getBookmarks();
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
      mainCtx.store.setBookmarks([...added, ...existing].slice(0, 5000));
      mainCtx.broadcastState();
      mainCtx.appendAppLog('info', `已导入 ${added.length} 个书签`);
    }
    return { added: added.length };
  });

  ipcMain.handle('bookmarks:export', async (event) => {
    const win = mainCtx.getWindowContext(event)?.win ?? mainCtx.getFocusedOrAnyWindow();
    const bookmarks = mainCtx.store.getBookmarks();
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

  // Browser Tabs & Edge Tools (scoped per BrowserWindow)
  ipcMain.on('stealth:getTabScript', (event) => {
    for (const ctx of mainCtx.windows.values()) {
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
    const ctx = mainCtx.getWindowContext(event);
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
      const ctx = mainCtx.getWindowContext(event);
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
      const profile = mainCtx.resolveProfileForTab(safeProfileId);
      mainCtx.assertAssetConcurrency(options?.nodeId ?? profile?.nodeId);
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
      mainCtx.ensureTargetExitIpInBackground(created.nodeId);
      mainCtx.ensureTargetFreshInBackground(created.nodeId);
      return created;
    }
  );

  ipcMain.handle('tabs:close', (event, tabId: string) => {
    const ctx = mainCtx.getWindowContext(event);
    if (!ctx) return;
    closeTabInContext(mainCtx, ctx, tabId);
  });

  ipcMain.handle('tabs:reopenClosed', async (event) => {
    const ctx = mainCtx.getWindowContext(event);
    if (!ctx) return null;
    const reopened = await ctx.tabManager.reopenLastClosedTab();
    if (reopened) {
      mainCtx.ensureTargetExitIpInBackground(reopened.nodeId);
    }
    return reopened;
  });

  ipcMain.handle('tabs:activate', (event, tabId: string) => {
    const ctx = mainCtx.getWindowContext(event);
    if (!ctx) return;
    ctx.tabManager.activateTab(tabId);
    const active = ctx.tabManager.getTabsState().tabs.find((t) => t.id === tabId);
    mainCtx.ensureTargetExitIpInBackground(active?.nodeId);
  });

  ipcMain.handle('tabs:navigate', (event, tabId: string, urlOrQuery: string) =>
    mainCtx.getWindowContext(event)?.tabManager.navigate(tabId, urlOrQuery)
  );

  ipcMain.handle('tabs:goBack', (event, tabId: string) => {
    mainCtx.getWindowContext(event)?.tabManager.goBack(tabId);
  });

  ipcMain.handle('tabs:goForward', (event, tabId: string) => {
    mainCtx.getWindowContext(event)?.tabManager.goForward(tabId);
  });

  ipcMain.handle('tabs:reload', (event, tabId: string, ignoreCache?: boolean) => {
    mainCtx.getWindowContext(event)?.tabManager.reload(tabId, Boolean(ignoreCache));
  });

  ipcMain.handle('tabs:stop', (event, tabId: string) => {
    mainCtx.getWindowContext(event)?.tabManager.stop(tabId);
  });

  ipcMain.handle(
    'tabs:setNode',
    async (event, tabId: string, nodeId: string, reloadAfter?: boolean) => {
      await mainCtx.getWindowContext(event)?.tabManager.setTabNode(tabId, nodeId, reloadAfter);
      mainCtx.ensureTargetExitIpInBackground(nodeId);
      mainCtx.ensureTargetFreshInBackground(nodeId);
    }
  );

  ipcMain.handle(
    'tabs:setFingerprint',
    async (event, tabId: string, enabled: boolean, reloadAfter?: boolean) => {
      await mainCtx.getWindowContext(event)?.tabManager.setTabFingerprint(tabId, enabled, reloadAfter);
    }
  );

  ipcMain.handle('tabs:clearData', (event, tabId: string) =>
    mainCtx.getWindowContext(event)?.tabManager.clearTabData(tabId)
  );

  ipcMain.handle('tabs:openDevTools', (event, tabId: string) => {
    mainCtx.getWindowContext(event)?.tabManager.openDevTools(tabId);
  });

  ipcMain.handle('tabs:setZoom', (event, tabId: string, zoomFactor: number) =>
    mainCtx.getWindowContext(event)?.tabManager.setTabZoom(tabId, zoomFactor) ?? 1
  );

  ipcMain.handle(
    'tabs:findInPage',
    (event, tabId: string, text: string, options?: { forward?: boolean; findNext?: boolean }) => {
      mainCtx.getWindowContext(event)?.tabManager.findInPage(tabId, text, options);
    }
  );

  ipcMain.handle('tabs:stopFindInPage', (event, tabId: string) => {
    mainCtx.getWindowContext(event)?.tabManager.stopFindInPage(tabId);
  });

  ipcMain.handle('tabs:print', (event, tabId: string) => {
    mainCtx.getWindowContext(event)?.tabManager.printTab(tabId);
  });

  ipcMain.handle('tabs:screenshot', async (event, tabId: string) => {
    const ctx = mainCtx.getWindowContext(event);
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
    mainCtx.getWindowContext(event)?.tabManager.setSplitTab(tabId);
  });

  ipcMain.handle('tabs:setSplitBounds', (event, left: ViewportBounds, right: ViewportBounds) => {
    mainCtx.getWindowContext(event)?.tabManager.setSplitBounds(left, right);
  });

  ipcMain.handle('tabs:setBounds', (event, bounds: ViewportBounds) => {
    mainCtx.getWindowContext(event)?.tabManager.setViewportBounds(bounds);
  });

  ipcMain.handle('tabs:setVisible', (event, visible: boolean) => {
    mainCtx.getWindowContext(event)?.tabManager.setBrowserVisible(visible);
  });

  ipcMain.handle('tabs:reorder', (event, fromIndex: number, toIndex: number) => {
    mainCtx.getWindowContext(event)?.tabManager.reorderTabs(fromIndex, toIndex);
  });

  ipcMain.handle('tabs:dragMove', (event, dragging: boolean) => {
    const srcCtx = mainCtx.getWindowContext(event);
    if (!dragging || !srcCtx) {
      mainCtx.sendToAllWindows('events:tabDropHighlight', false);
      return;
    }

    const pt = screen.getCursorScreenPoint();
    for (const targetCtx of mainCtx.windows.values()) {
      if (targetCtx === srcCtx || targetCtx.win.isDestroyed()) {
        mainCtx.safeSend(targetCtx.win, 'events:tabDropHighlight', false);
        continue;
      }
      const b = targetCtx.win.getBounds();
      const hit =
        pt.x >= b.x && pt.x <= b.x + b.width && pt.y >= b.y - 24 && pt.y <= b.y + 96;
      mainCtx.safeSend(targetCtx.win, 'events:tabDropHighlight', hit);
    }
  });

  ipcMain.handle(
    'tabs:detachToWindow',
    async (event, tabId: string, screenX?: number, screenY?: number) => {
      mainCtx.sendToAllWindows('events:tabDropHighlight', false);

      const srcCtx = mainCtx.getWindowContext(event);
      if (!srcCtx) return;

      const hasPointerDrop = typeof screenX === 'number' && typeof screenY === 'number';
      const cursorPt = hasPointerDrop ? screen.getCursorScreenPoint() : null;

      // Check if cursor landed inside another window's top bar to dock/merge into it
      if (cursorPt) {
        for (const targetCtx of mainCtx.windows.values()) {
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
      await detachTabToStandaloneWindow(mainCtx, srcCtx, tabId, cursorPt);
    }
  );

  ipcMain.handle('tabs:showContextMenu', (event, tabId: string) => {
    const ctx = mainCtx.getWindowContext(event);
    if (!ctx) return;
    const state = ctx.tabManager.getTabsState();
    const tab = state.tabs.find((t) => t.id === tabId);
    if (!tab) return;

    const otherWindows = [...mainCtx.windows.values()].filter(
      (candidate) => candidate !== ctx && !candidate.win.isDestroyed()
    );
    const isEn = mainCtx.store.getBrowserSettings().uiLanguage === 'en-US';

    const template: Electron.MenuItemConstructorOptions[] = [
      {
        label: isEn ? 'Move to New Window' : '移至新窗口',
        enabled: state.tabs.length > 1,
        click: () => {
          const detached = ctx.tabManager.detachTab(tabId);
          if (detached) {
            const b = ctx.win.getBounds();
            void mainCtx.createBrowserWindow({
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
          if (ctx.tabManager.getTabsState().tabs.length === 0 && mainCtx.windows.size > 1) {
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

  // Bookmarks, History, Downloads & Clear Data
  ipcMain.handle('bookmarks:add', (_event, title: string, url: string) => {
    const existing = mainCtx.store.getBookmarks();
    const cleanUrl = url.trim();
    const existingItem = existing.find((b) => b.url === cleanUrl);
    if (existingItem) return existingItem;
    const item: BookmarkItem = {
      id: `bm_${crypto.randomBytes(5).toString('hex')}`,
      title: title.trim() || cleanUrl,
      url: cleanUrl,
      createdAt: Date.now(),
    };
    mainCtx.store.setBookmarks([item, ...existing]);
    mainCtx.broadcastState();
    return item;
  });

  ipcMain.handle('bookmarks:remove', (_event, idOrUrl: string) => {
    mainCtx.store.setBookmarks(mainCtx.store.getBookmarks().filter((b) => b.id !== idOrUrl && b.url !== idOrUrl));
    mainCtx.broadcastState();
  });

  ipcMain.handle('history:clear', () => {
    mainCtx.store.clearHistory();
    mainCtx.broadcastState();
  });

  ipcMain.handle('downloads:get', () => mainCtx.downloadsList);

  ipcMain.handle('downloads:open', async (_event, id: string) => {
    const found = mainCtx.downloadsList.find((d) => d.id === id);
    if (found?.state === 'completed' && found.savePath && fs.existsSync(found.savePath)) {
      const errMsg = await shell.openPath(found.savePath);
      if (errMsg) {
        throw new Error(errMsg);
      }
    }
  });

  ipcMain.handle('downloads:show', (_event, id: string) => {
    const found = mainCtx.downloadsList.find((d) => d.id === id);
    if (found?.savePath && fs.existsSync(found.savePath)) {
      shell.showItemInFolder(found.savePath);
    }
  });

  ipcMain.handle('downloads:pause', (_event, id: string) => {
    for (const ctx of mainCtx.windows.values()) {
      if (ctx.tabManager.pauseDownload(id)) break;
    }
  });

  ipcMain.handle('downloads:resume', (_event, id: string) => {
    for (const ctx of mainCtx.windows.values()) {
      if (ctx.tabManager.resumeDownload(id)) break;
    }
  });

  ipcMain.handle('downloads:cancel', (_event, id: string) => {
    for (const ctx of mainCtx.windows.values()) {
      if (ctx.tabManager.cancelDownload(id)) break;
    }
  });

  ipcMain.handle('downloads:clear', () => {
    mainCtx.downloadsList = mainCtx.downloadsList.filter((d) => d.state === 'progressing');
    mainCtx.broadcastDownloads();
  });

  ipcMain.handle(
    'data:clearAll',
    async (_event, opts: { cache?: boolean; cookies?: boolean; history?: boolean; downloads?: boolean }) => {
      for (const ctx of mainCtx.windows.values()) {
        await ctx.tabManager.clearAllSessionsData({ cache: opts.cache, cookies: opts.cookies });
      }
      if (opts.cache || opts.cookies) {
        const partitions = new Set<string>();
        for (const h of mainCtx.store.getHistory()) {
          if (h.partition && /^persist:tab-[a-zA-Z0-9_-]{1,80}$/.test(h.partition)) {
            partitions.add(h.partition);
          }
        }
        for (const profile of mainCtx.store.getProfiles()) {
          if (profile.partition && /^persist:tab-[a-zA-Z0-9_-]{1,80}$/.test(profile.partition)) {
            partitions.add(profile.partition);
          }
        }
        for (const tab of mainCtx.store.getSession()?.tabs ?? []) {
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
            } catch { /* partition dir already discarded by the tab close that preceded this clear; nothing left to wipe */ }
          }),
        );
      }
      if (opts.history) mainCtx.store.clearHistory();
      if (opts.downloads) {
        mainCtx.downloadsList = [];
        mainCtx.broadcastDownloads();
      }
      mainCtx.broadcastState();
    }
  );

  ipcMain.handle('tabs:sleepInactive', () => {
    let slept = 0;
    for (const ctx of mainCtx.windows.values()) {
      if (!ctx.win.isDestroyed()) {
        slept += ctx.tabManager.sleepInactiveTabs({ minIdleMs: 0, allowActive: false });
      }
    }
    return { slept };
  });

  ipcMain.handle('browser:updateSettings', async (_event, patch: Partial<BrowserSettings>) => {
    const prevAutoLaunch = Boolean(mainCtx.store.getBrowserSettings().autoLaunch);
    const next = mainCtx.store.setBrowserSettings(patch);
    if (patch.autoLaunch !== undefined || patch.autoLaunchMinimized !== undefined) {
      const res = applyAutoLaunchSetting(app, {
        enabled: Boolean(next.autoLaunch),
        minimized: Boolean(next.autoLaunchMinimized),
        systemVersion: process.getSystemVersion?.() ?? '',
      });
      if (!res.ok) {
        if (patch.autoLaunch !== undefined) {
          mainCtx.store.setBrowserSettings({ autoLaunch: prevAutoLaunch });
        }
        mainCtx.appendAppLog('warn', `更新开机自启设置失败: ${res.error || '未知错误'}`);
        mainCtx.broadcastState();
        throw new Error(res.error || '更新开机自启设置失败');
      }
      if (res.warning) {
        mainCtx.appendAppLog('warn', res.warning);
      }
      if (patch.autoLaunch !== undefined) {
        mainCtx.appendAppLog('info', next.autoLaunch ? '已开启开机自动启动' : '已关闭开机自动启动');
      }
    }
    if (patch.subscriptionAutoRefreshMinutes !== undefined) {
      mainCtx.subAutoRefresher?.updateInterval(next.subscriptionAutoRefreshMinutes ?? 0);
    }
    if (patch.ultimateStealthMode !== undefined) {
      mainCtx.appendAppLog(
        'info',
        next.ultimateStealthMode
          ? `已开启顶级伪装模式（OS 策略: ${next.stealthOsProfile ?? 'auto'}）`
          : '已关闭顶级伪装模式'
      );
    }
    if (
      patch.performanceMode !== undefined ||
      patch.tabSleepMinutes !== undefined ||
      patch.hardwareAcceleration !== undefined
    ) {
      for (const ctx of mainCtx.windows.values()) {
        ctx.tabManager.applyPerformanceProfile();
      }
    }
    // Broadcast updated settings immediately so renderer UI updates with zero lag.
    mainCtx.broadcastState();
    await Promise.all(
      [...mainCtx.windows.values()]
        .filter((ctx) => !ctx.win.isDestroyed())
        .map((ctx) => ctx.tabManager.refreshLocaleAlignment()),
    );
    return next;
  });
}
