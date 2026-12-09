import crypto from 'node:crypto';
import fs from 'node:fs';
import { BrowserWindow, app, dialog, ipcMain, session, shell } from 'electron';
import type { AppUpdateStatus, BrowserProfile, ProfileCookieRecord, ProfileCookieTransferResult, ProxyNode } from '../../shared/types';
import type { MainCtx } from './context';
import { restoreSystemProxy } from '../core/systemProxy';
import { AppUpdater } from '../system/appUpdater';

let mainCtx: MainCtx;

let extensionPopupWin: BrowserWindow | null = null;
let appUpdater: AppUpdater | null = null;
let updateStartupTimer: NodeJS.Timeout | null = null;
let updatePeriodicTimer: NodeJS.Timeout | null = null;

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

export async function syncAllSessionsExtensions(mainCtx: MainCtx): Promise<void> {
  if (!mainCtx.extensionManager) return;
  const exts = mainCtx.store.getExtensions();
  let changed = false;
  for (const ctx of mainCtx.windows.values()) {
    for (const ses of ctx.tabManager.getAllSessions()) {
      const didChange = await mainCtx.extensionManager.syncSessionExtensions(ses, exts);
      if (didChange) changed = true;
    }
  }
  if (changed) {
    mainCtx.store.setExtensions(exts, true);
    mainCtx.broadcastState();
  }
}

export function initAppUpdater(mainCtx: MainCtx, userDataDir: string): void {
  appUpdater = new AppUpdater({
    currentVersion: app.getVersion(),
    userDataDir,
    isPackaged: app.isPackaged,
    execPath: process.execPath,
    platform: process.platform,
    arch: process.arch,
    fetchUrl: (url, init) => fetchWithBestProxy(mainCtx, url, init),
    onStatusChange: (status) => {
      broadcastUpdateStatus(mainCtx, status);
    },
    onLog: (level, message) => {
      mainCtx.appendAppLog(level, message);
    },
    onPrepareInstall: async () => {
      mainCtx.healthMonitor?.stop();
      mainCtx.subAutoRefresher?.stop();
      await mainCtx.agentServer?.stop().catch(() => {});
      await mainCtx.singbox?.shutdown().catch(() => {});
      await restoreSystemProxy().catch(() => {});
    },
    onRevealFile: (filePath) => {
      if (filePath && fs.existsSync(filePath)) {
        shell.showItemInFolder(filePath);
      }
    },
    onQuitApp: () => {
      mainCtx.isForceQuitting = true;
      app.quit();
    },
  });
}

async function fetchWithBestProxy(mainCtx: MainCtx,
  url: string,
  init: { headers?: Record<string, string>; signal?: AbortSignal },
): Promise<{ response: Response; viaProxy?: string }> {
  const ses = session.fromPartition('prismx-updater', { cache: false });
  const node = pickBestUpdateProxyNode(mainCtx);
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

function pickBestUpdateProxyNode(mainCtx: MainCtx): ProxyNode | null {
  if (!mainCtx.store || !mainCtx.singbox || !mainCtx.singbox.getStatus().browserCoreRunning) return null;
  const healthy = mainCtx.store
    .getNodes()
    .filter((n) => !n.testError && typeof n.latencyMs === 'number' && n.latencyMs > 0 && n.localPort > 0)
    .sort((a, b) => (a.latencyMs ?? 999999) - (b.latencyMs ?? 999999));
  return healthy[0] ?? null;
}

function broadcastUpdateStatus(mainCtx: MainCtx, status: AppUpdateStatus): void {
  mainCtx.sendToAllWindows('events:updateStatus', status);
}

function defaultIdleUpdateStatus(): AppUpdateStatus {
  return {
    stage: 'idle',
    currentVersion: app.getVersion(),
    canAutoInstall: false,
  };
}

export function startUpdateScheduler(): void {
  const runScheduledCheck = () => {
    if (mainCtx.isShuttingDown || !appUpdater) return;
    const settings = mainCtx.store.getBrowserSettings();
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

export function disposeAppUpdater(): void {
  if (updateStartupTimer) {
    clearTimeout(updateStartupTimer);
    updateStartupTimer = null;
  }
  if (updatePeriodicTimer) {
    clearInterval(updatePeriodicTimer);
    updatePeriodicTimer = null;
  }
  appUpdater?.dispose();
}

export function registerSystemIpc(ctx: MainCtx): void {
  mainCtx = ctx;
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
    mainCtx.store.setProfiles([profile, ...mainCtx.store.getProfiles()]);
    mainCtx.broadcastState();
    return profile;
  });

  ipcMain.handle('profiles:update', (_event, incoming: BrowserProfile) => {
    const profiles = mainCtx.store.getProfiles();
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
    mainCtx.store.setProfiles(profiles.map((profile) => (profile.id === next.id ? next : profile)));
    mainCtx.broadcastState();
    return next;
  });

  ipcMain.handle('profiles:delete', (_event, profileId: string) => {
    const next = mainCtx.store.getProfiles().filter((profile) => profile.id !== profileId);
    if (next.length === mainCtx.store.getProfiles().length) return;
    mainCtx.store.setProfiles(next);
    mainCtx.broadcastState();
  });

  ipcMain.handle('profiles:launch', async (event, profileId: string, options?: { url?: string }) => {
    const ctx = mainCtx.getWindowContext(event) ?? mainCtx.firstWindowContext();
    if (!ctx) throw new Error('没有可用的浏览器窗口');
    const profile = mainCtx.resolveProfileForTab(profileId);
    if (!profile) throw new Error('未找到该环境');
    mainCtx.assertAssetConcurrency(profile.nodeId);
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
    mainCtx.store.setProfiles(mainCtx.store.getProfiles().map((item) => (item.id === profile.id ? updated : item)));
    const boundAsset = mainCtx.findAssetByRuntimeId(profile.nodeId);
    if (boundAsset) {
      mainCtx.recordAssetAudit(boundAsset, 'bind', {
        profileId: profile.id,
        profileName: profile.name,
        tabId: created.id,
        detail: `环境「${profile.name}」使用该出口`,
      });
    }
    mainCtx.ensureTargetExitIpInBackground(profile.nodeId);
    mainCtx.broadcastState();
    return created;
  });

  ipcMain.handle('profiles:exportCookies', async (event, profileId: string): Promise<ProfileCookieTransferResult> => {
    const profile = mainCtx.resolveProfileForTab(profileId);
    if (!profile) throw new Error('未找到该环境');
    const win = mainCtx.getWindowContext(event)?.win ?? mainCtx.getFocusedOrAnyWindow();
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
    const profile = mainCtx.resolveProfileForTab(profileId);
    if (!profile) throw new Error('未找到该环境');
    const win = mainCtx.getWindowContext(event)?.win ?? mainCtx.getFocusedOrAnyWindow();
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
    mainCtx.appendAppLog('info', `已向环境「${profile.name}」导入 ${imported} 条 Cookie`);
    return { count: imported };
  });

  ipcMain.handle('profiles:export', async (event) => {
    const win = mainCtx.getWindowContext(event)?.win ?? mainCtx.getFocusedOrAnyWindow();
    const profiles = mainCtx.store.getProfiles();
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
    const win = mainCtx.getWindowContext(event)?.win ?? mainCtx.getFocusedOrAnyWindow();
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
    const existing = mode === 'replace' ? [] : mainCtx.store.getProfiles();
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
    mainCtx.store.setProfiles([...byId.values()]);
    mainCtx.broadcastState();
    return { added, updated };
  });

  ipcMain.handle(
    'profiles:launchBatch',
    async (event, profileIds: string[]): Promise<{ opened: number; errors: string[] }> => {
      const ctx = mainCtx.getWindowContext(event) ?? mainCtx.firstWindowContext();
      if (!ctx) throw new Error('没有可用的浏览器窗口');
      const ids = Array.isArray(profileIds)
        ? [...new Set(profileIds.filter((id) => typeof id === 'string' && id.trim()))].slice(0, 20)
        : [];
      if (ids.length === 0) return { opened: 0, errors: ['没有选择环境'] };

      let opened = 0;
      const errors: string[] = [];
      const touched = new Set<string>();

      for (const profileId of ids) {
        const profile = mainCtx.resolveProfileForTab(profileId);
        if (!profile) {
          errors.push(`未找到环境 ${profileId.slice(0, 24)}`);
          continue;
        }
        try {
          mainCtx.assertAssetConcurrency(profile.nodeId);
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
          const boundAsset = mainCtx.findAssetByRuntimeId(profile.nodeId);
          if (boundAsset) {
            mainCtx.recordAssetAudit(boundAsset, 'bind', {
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
        mainCtx.store.setProfiles(
          mainCtx.store.getProfiles().map((item) =>
            touched.has(item.id)
              ? { ...item, lastUsedAt: Date.now(), runCount: (item.runCount ?? 0) + 1 }
              : item,
          ),
          true,
        );
      }
      mainCtx.broadcastState();
      if (opened > 0) {
        mainCtx.appendAppLog('info', `已批量打开 ${opened} 个环境`);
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
      mainCtx.store.setProfiles([...created, ...mainCtx.store.getProfiles()]);
      mainCtx.broadcastState();
      mainCtx.appendAppLog('info', `已批量创建 ${created.length} 个环境（出口：${nodeId}）`);
      return { created: created.length, profiles: created };
    }
  );

  ipcMain.handle('app:getState', () => mainCtx.buildSnapshot());

  ipcMain.handle('app:getLogs', () => mainCtx.singbox.getLogs());

  ipcMain.handle('app:clearLogs', () => {
    mainCtx.singbox.clearLogs();
  });

  // Chrome / Zip Extensions
  ipcMain.handle('extensions:installZip', async (event, zipPath?: string) => {
    let targetPath = zipPath?.trim();
    if (!targetPath) {
      const parentWin = mainCtx.getWindowContext(event)?.win ?? mainCtx.getFocusedOrAnyWindow();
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

    const installed = await mainCtx.extensionManager.installFromZip(targetPath);
    mainCtx.store.setExtensions([installed, ...mainCtx.store.getExtensions()]);
    await syncAllSessionsExtensions(mainCtx);
    mainCtx.broadcastState();
    return mainCtx.store.getExtensions().find((e) => e.id === installed.id) ?? installed;
  });

  ipcMain.handle('extensions:installFolder', async (event) => {
    const parentWin = mainCtx.getWindowContext(event)?.win ?? mainCtx.getFocusedOrAnyWindow();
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

    const installed = mainCtx.extensionManager.installFromFolder(res.filePaths[0]);
    mainCtx.store.setExtensions([installed, ...mainCtx.store.getExtensions()]);
    await syncAllSessionsExtensions(mainCtx);
    mainCtx.broadcastState();
    return mainCtx.store.getExtensions().find((e) => e.id === installed.id) ?? installed;
  });

  ipcMain.handle('extensions:toggle', async (_event, extId: string, enabled: boolean) => {
    const list = mainCtx.store.getExtensions();
    const target = list.find((e) => e.id === extId);
    if (!target) return null;
    const updatedList = list.map((e) => (e.id === extId ? { ...e, enabled } : e));
    mainCtx.store.setExtensions(updatedList);
    await syncAllSessionsExtensions(mainCtx);
    mainCtx.broadcastState();
    return mainCtx.store.getExtensions().find((e) => e.id === extId) ?? null;
  });

  ipcMain.handle('extensions:reload', async (_event, extId: string) => {
    const list = mainCtx.store.getExtensions();
    const target = list.find((e) => e.id === extId);
    if (!target) return null;
    const refreshed = mainCtx.extensionManager.reloadExtensionMetadata(target);
    // Clear chromeId temporarily so syncSessionExtensions reloads from disk if needed
    for (const ctx of mainCtx.windows.values()) {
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
          } catch { /* extension may not be loaded in this session; sessions re-sync below */ }
        }
      }
    }
    const nextList = list.map((e) => (e.id === extId ? { ...refreshed, chromeId: undefined } : e));
    mainCtx.store.setExtensions(nextList);
    await syncAllSessionsExtensions(mainCtx);
    mainCtx.broadcastState();
    return mainCtx.store.getExtensions().find((e) => e.id === extId) ?? null;
  });

  ipcMain.handle('extensions:remove', async (_event, extId: string) => {
    const list = mainCtx.store.getExtensions();
    const target = list.find((e) => e.id === extId);
    if (target) {
      mainCtx.extensionManager.deleteExtensionFiles(target);
    }
    mainCtx.store.setExtensions(list.filter((e) => e.id !== extId));
    await syncAllSessionsExtensions(mainCtx);
    mainCtx.broadcastState();
  });

  ipcMain.handle('extensions:openPage', async (event, extId: string, page: 'popup' | 'options') => {
    const ctx = mainCtx.getWindowContext(event);
    if (!ctx) return;
    await syncAllSessionsExtensions(mainCtx);
    const ext = mainCtx.store.getExtensions().find((e) => e.id === extId);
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
    const ctx = mainCtx.getWindowContext(event);
    if (!ctx) return;
    await syncAllSessionsExtensions(mainCtx);
    const ext = mainCtx.store.getExtensions().find((e) => e.id === extId);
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
    await mainCtx.extensionManager.syncSessionExtensions(ses, mainCtx.store.getExtensions());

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
    const ext = mainCtx.store.getExtensions().find((e) => e.id === extId);
    if (!ext) throw new Error('未找到指定扩展');
    await shell.openPath(ext.dirPath);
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

  ipcMain.handle('app:quit', () => {
    mainCtx.isForceQuitting = true;
    app.quit();
  });
}
