import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { dialog, ipcMain } from 'electron';
import { parseAndMergeAppRules, serializeAppRules } from '../../shared/appRulesCodec';
import type { AppRouteRule, InstalledAppInfo } from '../../shared/types';
import type { MainCtx } from './context';
import { listRunningProcesses, scanInstalledApps } from '../system/processScanner';

let mainCtx: MainCtx;

let cachedInstalledApps: InstalledAppInfo[] | null = null;
let pendingAppScan: Promise<InstalledAppInfo[]> | null = null;

/** Coalesce bursts of rule edits into a single TUN restart. */
const TUN_REBUILD_DEBOUNCE_MS = 600;
let tunRebuildTimer: NodeJS.Timeout | null = null;

/**
 * Rebuilds the tunnel after a routing-rule change without making the caller wait.
 *
 * Every add/edit/delete has to restart the TUN core (sing-box has no hot reload
 * for TUN), which takes several seconds and drops every connection. Awaiting
 * that inside the IPC handler is what made "delete a rule" feel like a hang: the
 * list only refreshed after the whole restart finished. Kick it off in the
 * background, broadcast the new state immediately, and let the UI move on while
 * the tunnel catches up.
 *
 * Bursts of changes (e.g. importing or editing several rules in a row) are
 * debounced so they collapse into one restart instead of back-to-back TUN
 * teardowns, each of which drops every connection while the tunnel is down.
 */
function rebuildTunAfterRuleChange(ctx: MainCtx): void {
  if (!ctx.singbox.getStatus().tunRunning) return;
  ctx.singbox.setTunReloadPending(true);
  if (tunRebuildTimer) {
    clearTimeout(tunRebuildTimer);
  }
  tunRebuildTimer = setTimeout(() => {
    tunRebuildTimer = null;
    // TUN may have been stopped while the debounce window was pending.
    if (!ctx.singbox.getStatus().tunRunning) {
      ctx.singbox.setTunReloadPending(false);
      return;
    }
    const runtimeNodes = ctx.getRuntimeNodes();
    const appRules = ctx.store.getAppRules();
    const tunSettings = ctx.store.getTunSettings();
    void ctx.singbox
      .reloadTun(runtimeNodes, appRules, tunSettings)
      .then(() => {
        ctx.healthMonitor?.syncTunState(runtimeNodes, appRules, tunSettings.defaultOutbound);
      })
      .catch((err) => {
        ctx.appendAppLog(
          'warn',
          `规则变更后重建 TUN 失败: ${err instanceof Error ? err.message : String(err)}`,
        );
      })
      .finally(() => {
        ctx.singbox.setTunReloadPending(false);
        ctx.broadcastState();
      });
  }, TUN_REBUILD_DEBOUNCE_MS);
}

export async function getInstalledApps(forceRefresh = false): Promise<InstalledAppInfo[]> {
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

export function registerAppsIpc(ctx: MainCtx): void {
  mainCtx = ctx;
  // App Routing & TUN
  ipcMain.handle('apps:listProcesses', () => listRunningProcesses());

  ipcMain.handle('apps:scanInstalled', (_event, forceRefresh?: boolean) =>
    getInstalledApps(Boolean(forceRefresh))
  );

  ipcMain.handle('apps:pickExe', async (event) => {
    const parentWin = mainCtx.getWindowContext(event)?.win ?? mainCtx.getFocusedOrAnyWindow();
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
    mainCtx.store.setAppRules([...mainCtx.store.getAppRules(), newRule]);
    mainCtx.ensureTargetFreshInBackground(newRule.targetNodeId);
    mainCtx.broadcastState();
    rebuildTunAfterRuleChange(mainCtx);
    return newRule;
  });

  ipcMain.handle('apps:updateRule', async (_event, rule: AppRouteRule) => {
    mainCtx.store.setAppRules(mainCtx.store.getAppRules().map((r) => (r.id === rule.id ? rule : r)));
    mainCtx.ensureTargetFreshInBackground(rule.targetNodeId);
    mainCtx.broadcastState();
    rebuildTunAfterRuleChange(mainCtx);
  });

  ipcMain.handle('apps:deleteRule', async (_event, ruleId: string) => {
    mainCtx.store.setAppRules(mainCtx.store.getAppRules().filter((r) => r.id !== ruleId));
    mainCtx.broadcastState();
    rebuildTunAfterRuleChange(mainCtx);
  });

  ipcMain.handle('apps:exportRules', async (event) => {
    const win = mainCtx.getWindowContext(event)?.win ?? mainCtx.getFocusedOrAnyWindow();
    const rules = mainCtx.store.getAppRules();
    const nodes = mainCtx.getRuntimeNodes();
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
    mainCtx.appendAppLog('info', `已导出 ${rules.length} 条软件分流规则至 ${res.filePath}`);
    return { savedPath: res.filePath, count: rules.length };
  });

  ipcMain.handle('apps:importRules', async (event, mode: 'merge' | 'replace' = 'merge') => {
    const win = mainCtx.getWindowContext(event)?.win ?? mainCtx.getFocusedOrAnyWindow();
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
    const merged = parseAndMergeAppRules(rawJson, mainCtx.store.getAppRules(), mainCtx.getRuntimeNodes(), mode);
    mainCtx.store.setAppRules(merged.rules);
    mainCtx.broadcastState();
    rebuildTunAfterRuleChange(mainCtx);
    mainCtx.appendAppLog(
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

  // Frameless Edge/Chrome window controls (scoped per window + new window)
  ipcMain.handle(
    'window:createNew',
    async (_event, options?: { url?: string; nodeId?: string; incognito?: boolean }) => {
      await mainCtx.createBrowserWindow({ initialTab: options });
    }
  );

  ipcMain.handle('window:minimize', (event) => {
    mainCtx.getWindowContext(event)?.win.minimize();
  });

  ipcMain.handle('window:toggleMaximize', (event) => {
    const win = mainCtx.getWindowContext(event)?.win;
    if (!win) return false;
    if (win.isMaximized()) {
      win.unmaximize();
      return false;
    }
    win.maximize();
    return true;
  });

  ipcMain.handle('window:toggleFullscreen', (event) => {
    const win = mainCtx.getWindowContext(event)?.win;
    if (!win) return false;
    const next = !win.isFullScreen();
    win.setFullScreen(next);
    return next;
  });

  ipcMain.handle('window:close', (event) => {
    mainCtx.getWindowContext(event)?.win.close();
  });

  ipcMain.handle('window:isMaximized', (event) =>
    Boolean(mainCtx.getWindowContext(event)?.win.isMaximized())
  );

  ipcMain.handle('window:isFullscreen', (event) =>
    Boolean(mainCtx.getWindowContext(event)?.win.isFullScreen())
  );

  ipcMain.handle('window:setTheme', (event, theme: 'light' | 'dark') => {
    mainCtx.getWindowContext(event)?.tabManager.setThemeBackground(theme === 'dark' ? 'dark' : 'light');
  });

  ipcMain.handle('window:setActiveView', (event, view: string) => {
    const ctx = mainCtx.getWindowContext(event);
    if (!ctx) return;
    if (view === 'browser' || view === 'ai' || view === 'routing' || view === 'settings') {
      ctx.activeView = view;
    }
  });
}
