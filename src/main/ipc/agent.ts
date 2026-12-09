import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { app, ipcMain } from 'electron';
import { resolveTargetNode } from '../../shared/countryGroups';
import type { AgentPageSnapshot, AiAgentSettings, AiSkill, AiTaskRecord, McpServerInfo, SkillRunResult, SkillRunTargetResult } from '../../shared/types';
import type { AgentHostAdapter, AgentTabInfo } from '.././agent/agentServer';
import { captureTabScreenshotBase64, extractPageSnapshot, extractPageText, formatSnapshotAsMarkdown, performClick, performEval, performPress, performScroll, performSelect, performType, performWait } from '.././agent/pageBridge';
import { HOME_URL } from '.././browser/tabManager';
import type { MainCtx } from './context';
import { testProxyNode } from '.././core/nodeTester';

let mainCtx: MainCtx;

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

export function buildHomeSnapshot(tabId: string): AgentPageSnapshot {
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

function saveAiSkillItem(mainCtx: MainCtx,
  input: Omit<AiSkill, 'id' | 'createdAt' | 'runCount'> & { id?: string }
): AiSkill {
  const existing = mainCtx.store.getAiSkills();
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
  mainCtx.store.setAiSkills(next);
  mainCtx.broadcastState();
  return saved;
}

function deleteAiSkillItem(mainCtx: MainCtx, skillId: string): boolean {
  const existing = mainCtx.store.getAiSkills();
  const next = existing.filter((s) => s.id !== skillId);
  if (next.length === existing.length) return false;
  mainCtx.store.setAiSkills(next);
  mainCtx.broadcastState();
  return true;
}

async function runSkillAcrossTargets(mainCtx: MainCtx,
  skillId: string,
  rawTargets: string[],
  vars: Record<string, string> = {},
  clientName = 'AI 工作台'
): Promise<SkillRunResult> {
  const skill = mainCtx.store.getAiSkills().find((s) => s.id === skillId);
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
  const ctx = mainCtx.getPreferredWindowContext();
  if (!ctx) throw new Error('没有可用的浏览器窗口');

  const nodes = mainCtx.getRuntimeNodes();
  if (nodes.length > 0 && !mainCtx.singbox.getStatus().browserCoreRunning) {
    await mainCtx.startBrowserCoreSafely().catch(() => {});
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
                highlight: mainCtx.store.getAiSettings().highlightActions,
                preferDomClick: !ctx.tabManager.isTabAttachedAndVisible(tabId),
              });
            } else if (step.type === 'type') {
              await performType(wc, {
                ref: step.ref,
                selector: applyTemplateVars(step.selector, mergedVars) || undefined,
                text: applyTemplateVars(step.text, mergedVars),
                highlight: mainCtx.store.getAiSettings().highlightActions,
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

  mainCtx.store.setAiSkills(
    mainCtx.store.getAiSkills().map((s) =>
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
  mainCtx.store.addAiTask(taskRecord);
  mainCtx.store.addAiUsage({
    totalTasks: 1,
    totalActions: skill.steps.length * results.length,
    tokensSaved: totalSaved,
    tokensUsed: totalUsed,
    secondsSaved: Math.max(8, Math.round(skill.steps.length * results.length * 12)),
  });
  mainCtx.broadcastState();

  return {
    skillId: skill.id,
    skillName: skill.name,
    startedAt,
    durationMs,
    results,
    taskRecord,
  };
}

function makeSkillFromTaskRecord(mainCtx: MainCtx, taskId: string, customName?: string): AiSkill {
  const task = mainCtx.store.getAiTasks().find((t) => t.id === taskId);
  if (!task) throw new Error('未找到对应的任务记录');
  const steps =
    task.steps.length > 0
      ? task.steps
      : task.url
        ? [{ type: 'navigate' as const, url: task.url }, { type: 'snapshot' as const }]
        : [{ type: 'snapshot' as const }];
  return saveAiSkillItem(mainCtx, {
    name: customName?.trim() || task.title.replace(/\s*\(\d+\/\d+.*\)$/, ''),
    description: `由任务记录保存 (${task.clientName})`,
    defaultTargets: task.targets && task.targets.length > 0 ? task.targets : task.nodeId ? [task.nodeId] : ['direct'],
    steps,
  });
}

export function buildAgentHostAdapter(mainCtx: MainCtx): AgentHostAdapter {
  return {
    getWindows: () =>
      [...mainCtx.windows.values()]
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
      for (const ctx of mainCtx.windows.values()) {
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
    getTab: (tabId: string) => mainCtx.findTabContext(tabId)?.tab,
    getActiveTabId: () => {
      const ctx = mainCtx.getPreferredWindowContext();
      return ctx?.tabManager.getTabsState().activeTabId ?? null;
    },
    createTab: async (opts) => {
      const ctx = mainCtx.getPreferredWindowContext(opts?.windowId);
      if (!ctx) throw new Error('没有可用的浏览器窗口');
      mainCtx.assertAssetConcurrency(opts?.nodeId);
      const created = await ctx.tabManager.createTab({
        url: opts?.url,
        nodeId: opts?.nodeId,
        incognito: opts?.incognito,
      });
      mainCtx.ensureTargetExitIpInBackground(created.nodeId);
      return created;
    },
    closeTab: async (tabId: string) => {
      const located = mainCtx.findTabContext(tabId);
      if (!located) return false;
      located.ctx.tabManager.closeTab(tabId);
      if (located.ctx.tabManager.getTabsState().tabs.length === 0 && mainCtx.windows.size > 1) {
        located.ctx.win.close();
      }
      return true;
    },
    activateTab: async (tabId: string) => {
      const located = mainCtx.findTabContext(tabId);
      if (!located) return false;
      located.ctx.tabManager.activateTab(tabId);
      if (located.ctx.win.isMinimized()) located.ctx.win.restore();
      located.ctx.win.focus();
      mainCtx.ensureTargetExitIpInBackground(located.tab.nodeId);
      return true;
    },
    detachTab: async (tabId: string, opts) => {
      const located = mainCtx.findTabContext(tabId);
      if (!located) return null;
      if (located.ctx.tabManager.getTabsState().tabs.length <= 1) {
        return { windowId: located.ctx.id, tab: located.tab };
      }
      const detached = located.ctx.tabManager.detachTab(tabId);
      if (!detached) return null;
      const b = located.ctx.win.getBounds();
      const newCtx = await mainCtx.createBrowserWindow({
        x: typeof opts?.x === 'number' ? opts.x : b.x + 36,
        y: typeof opts?.y === 'number' ? opts.y : b.y + 36,
        initialDetachedTab: detached,
      });
      return { windowId: newCtx.id, tab: detached.state };
    },
    setTabNode: async (tabId: string, nodeId: string, reloadAfter = false) => {
      const located = mainCtx.findTabContext(tabId);
      if (!located) return null;
      await located.ctx.tabManager.setTabNode(tabId, nodeId, reloadAfter);
      mainCtx.ensureTargetExitIpInBackground(nodeId);
      return located.ctx.tabManager.getTab(tabId) ?? null;
    },
    clearTabData: async (tabId: string) => {
      const located = mainCtx.findTabContext(tabId);
      if (!located) return false;
      await located.ctx.tabManager.clearTabData(tabId);
      return true;
    },
    navigateTab: async (tabId: string, urlOrQuery: string, waitUntilLoad = false) => {
      const located = mainCtx.findTabContext(tabId);
      if (!located) return null;
      await located.ctx.tabManager.navigate(tabId, urlOrQuery);
      if (waitUntilLoad) {
        await located.ctx.tabManager.waitForTabLoad(tabId, 15000);
      }
      return located.ctx.tabManager.getTab(tabId) ?? null;
    },
    goBack: async (tabId: string) => {
      const located = mainCtx.findTabContext(tabId);
      if (!located) return false;
      located.ctx.tabManager.goBack(tabId);
      return true;
    },
    goForward: async (tabId: string) => {
      const located = mainCtx.findTabContext(tabId);
      if (!located) return false;
      located.ctx.tabManager.goForward(tabId);
      return true;
    },
    reloadTab: async (tabId: string) => {
      const located = mainCtx.findTabContext(tabId);
      if (!located) return false;
      located.ctx.tabManager.reload(tabId);
      return true;
    },
    stopTab: async (tabId: string) => {
      const located = mainCtx.findTabContext(tabId);
      if (!located) return false;
      located.ctx.tabManager.stop(tabId);
      return true;
    },
    getSnapshot: async (tabId: string, opts) => {
      const { wc, isHome } = mainCtx.requireTabWebContents(tabId);
      if (isHome) return buildHomeSnapshot(tabId);
      return await extractPageSnapshot(wc, tabId, opts);
    },
    getText: async (tabId: string, maxChars?: number) => {
      const { wc, isHome } = mainCtx.requireTabWebContents(tabId);
      if (isHome) return buildHomeSnapshot(tabId).readableText;
      return await extractPageText(wc, maxChars);
    },
    getScreenshot: async (tabId: string, opts) => {
      const { ctx, wc, isHome } = mainCtx.requireTabWebContents(tabId);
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
      const located = mainCtx.findTabContext(tabId);
      return located ? located.ctx.tabManager.getTabConsoleLogs(tabId) : [];
    },
    click: async (tabId: string, params) => {
      const { ctx, wc, isHome } = mainCtx.requireTabWebContents(tabId);
      if (isHome) throw new Error('新标签页不支持 DOM 点击，请先导航到网页');
      return await performClick(wc, {
        ...params,
        preferDomClick: !ctx.tabManager.isTabAttachedAndVisible(tabId),
      });
    },
    type: async (tabId: string, params) => {
      const { wc, isHome } = mainCtx.requireTabWebContents(tabId);
      if (isHome) throw new Error('新标签页不支持 DOM 输入，请先导航到网页');
      return await performType(wc, params);
    },
    press: async (tabId: string, params) => {
      const { wc } = mainCtx.requireTabWebContents(tabId);
      return await performPress(wc, params);
    },
    select: async (tabId: string, params) => {
      const { wc, isHome } = mainCtx.requireTabWebContents(tabId);
      if (isHome) throw new Error('新标签页不支持下拉框选择，请先导航到网页');
      return await performSelect(wc, params);
    },
    scroll: async (tabId: string, params) => {
      const { wc, isHome } = mainCtx.requireTabWebContents(tabId);
      if (isHome) throw new Error('新标签页不支持网页滚动');
      return await performScroll(wc, params);
    },
    wait: async (tabId: string, params) => {
      const { ctx, wc } = mainCtx.requireTabWebContents(tabId);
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
      const { wc, isHome } = mainCtx.requireTabWebContents(tabId);
      if (isHome) throw new Error('不能在内部新标签页执行脚本，请先导航到网页');
      return await performEval(wc, script);
    },
    listNodes: () => mainCtx.getRuntimeNodes(),
    testNode: async (nodeId: string) => {
      const nodes = mainCtx.getRuntimeNodes();
      const target = nodes.find((n) => n.id === nodeId);
      if (!target) return null;
      if (!mainCtx.singbox.getStatus().browserCoreRunning && nodes.length > 0) {
        await mainCtx.singbox.startBrowserCore(nodes);
      }
      const updated = await testProxyNode(target);
      mainCtx.store.setNodes(mainCtx.store.getNodes().map((n) => (n.id === nodeId ? { ...n, ...updated } : n)));
      for (const ctx of mainCtx.windows.values()) {
        await ctx.tabManager.refreshProxiesForNodes();
      }
      mainCtx.broadcastState();
      return updated;
    },
    listExtensions: () => mainCtx.store.getExtensions(),
    installExtensionZip: async (zipPath: string) => {
      const installed = await mainCtx.extensionManager.installFromZip(zipPath);
      mainCtx.store.setExtensions([installed, ...mainCtx.store.getExtensions()]);
      await mainCtx.syncAllSessionsExtensions();
      mainCtx.broadcastState();
      return mainCtx.store.getExtensions().find((e) => e.id === installed.id) ?? installed;
    },
    listSkills: () => mainCtx.store.getAiSkills(),
    saveSkill: (skill) => saveAiSkillItem(mainCtx, skill),
    deleteSkill: (skillId) => deleteAiSkillItem(mainCtx, skillId),
    runSkill: (skillId, targets, vars, clientName) =>
      runSkillAcrossTargets(mainCtx, skillId, targets, vars, clientName),
    listTasks: () => mainCtx.store.getAiTasks(),
    getStats: () => mainCtx.store.getAiStats(),
    recordSnapshotUsage: (rawHtmlChars, markdownChars) => {
      const m = computeSnapshotTokenMetrics(rawHtmlChars, markdownChars);
      mainCtx.store.addAiUsage(
        {
          totalActions: 1,
          tokensSaved: m.tokensSaved,
          tokensUsed: m.tokensUsed,
          secondsSaved: 6,
        },
        false
      );
      mainCtx.store.schedulePersist(600);
      mainCtx.broadcastState();
    },
    recordAgentTask: (task) => {
      const { task: saved, merged } = mainCtx.store.upsertAiTaskSession(task, 60_000, 'none');
      mainCtx.store.addAiUsage(
        {
          totalTasks: merged ? 0 : 1,
          totalActions: Math.max(1, task.steps.length),
          tokensSaved: task.tokensSaved,
          tokensUsed: task.tokensUsed,
          secondsSaved: Math.max(5, task.steps.length * 10),
        },
        false
      );
      mainCtx.store.schedulePersist(600);
      mainCtx.broadcastState();
      return saved;
    },
  };
}

export function registerAgentIpc(ctx: MainCtx): void {
  mainCtx = ctx;
  // AI Agent Control & MCP
  ipcMain.handle('ai:updateSettings', async (_event, patch: Partial<AiAgentSettings>) => {
    const next = mainCtx.store.setAiSettings(patch);
    if (mainCtx.agentServer) {
      await mainCtx.agentServer.reconfigure(next);
    }
    mainCtx.broadcastState();
    return next;
  });

  ipcMain.handle('ai:getLogs', () => mainCtx.agentServer?.getLogs() ?? []);

  ipcMain.handle('ai:clearLogs', () => {
    mainCtx.agentServer?.clearLogs();
  });

  ipcMain.handle('ai:setPaused', (_event, paused: boolean) => {
    const status = mainCtx.agentServer ? mainCtx.agentServer.setPaused(Boolean(paused)) : mainCtx.buildDefaultAgentStatus();
    mainCtx.broadcastState();
    return status;
  });

  ipcMain.handle('ai:previewSnapshot', async (event, tabId: string) => {
    const ctx = mainCtx.getWindowContext(event);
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
    mainCtx.store.addAiUsage({
      totalActions: 1,
      tokensSaved: m.tokensSaved,
      tokensUsed: m.tokensUsed,
      secondsSaved: 5,
    });
    mainCtx.broadcastState();
    return snap;
  });

  ipcMain.handle('ai:getMcpInfo', (): McpServerInfo => {
    const ai = mainCtx.store.getAiSettings();
    const status = mainCtx.agentServer ? mainCtx.agentServer.getStatus() : mainCtx.buildDefaultAgentStatus();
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
      saveAiSkillItem(mainCtx, skill)
  );

  ipcMain.handle('ai:deleteSkill', (_event, skillId: string) => {
    deleteAiSkillItem(mainCtx, skillId);
  });

  ipcMain.handle(
    'ai:runSkill',
    async (_event, skillId: string, targets: string[], vars?: Record<string, string>) =>
      await runSkillAcrossTargets(mainCtx, skillId, targets, vars)
  );

  ipcMain.handle('ai:makeSkillFromTask', (_event, taskId: string, name?: string) =>
    makeSkillFromTaskRecord(mainCtx, taskId, name)
  );

  ipcMain.handle('ai:clearTasks', () => {
    mainCtx.store.clearAiTasks();
    mainCtx.broadcastState();
  });
}
