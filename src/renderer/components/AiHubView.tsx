import { useEffect, useMemo, useState } from 'react';
import { groupNodesByCountry, makeCountryTargetId } from '../../shared/countryGroups';
import type {
  AgentActionLogEntry,
  AiSkill,
  AppStateSnapshot,
  BrowserTabState,
  McpServerInfo,
  SkillRunResult,
} from '../../shared/types';
import { api, DIRECT_NODE_ID } from '../lib/api';
import { copyText } from '../lib/clipboard';
import { errorMessage, formatClock, truncate } from '../lib/format';
import { useI18n } from '../lib/i18n';
import {
  BotIcon,
  CheckIcon,
  CopyIcon,
  HistoryIcon,
  HomeIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  SettingsIcon,
  SparkIcon,
  TrashIcon,
  ZapIcon,
} from '../lib/Icons';
import { useUi } from '../lib/ui';

type HubSection = 'home' | 'skills' | 'agents' | 'history' | 'settings';

export interface AiHubViewProps {
  snapshot: AppStateSnapshot;
  activeTab: BrowserTabState | null;
  agentLogs: AgentActionLogEntry[];
  onRefresh: () => Promise<void>;
  onTabsRefresh: () => Promise<void>;
  onClearAgentLogs: () => Promise<void>;
  onBackToBrowser: () => void;
}

function formatCompactNumber(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

export default function AiHubView({
  snapshot,
  activeTab,
  agentLogs,
  onRefresh,
  onTabsRefresh,
  onClearAgentLogs,
  onBackToBrowser,
}: AiHubViewProps) {
  const ui = useUi();
  const { t, countryName } = useI18n();
  const [section, setSection] = useState<HubSection>('home');
  const [mcpInfo, setMcpInfo] = useState<McpServerInfo | null>(null);

  const countryGroups = useMemo(() => groupNodesByCountry(snapshot.nodes), [snapshot.nodes]);
  const availableTargets = useMemo(() => {
    const items: Array<{ id: string; label: string; sub: string }> = [
      { id: DIRECT_NODE_ID, label: t('直连', 'Direct'), sub: t('本机 IP', 'Local IP') },
    ];
    for (const g of countryGroups.slice(0, 16)) {
      items.push({
        id: makeCountryTargetId(g.code),
        label: `${g.code} ${countryName(g.code, g.name)}`,
        sub: g.fastestNode?.exitIp || t(`${g.nodes.length} 节点`, `${g.nodes.length} node(s)`),
      });
    }
    return items;
  }, [countryGroups, t, countryName]);

  const [selectedTargets, setSelectedTargets] = useState<string[]>([DIRECT_NODE_ID]);
  const [selectedSkillId, setSelectedSkillId] = useState<string>(
    snapshot.aiSkills[0]?.id ?? 'skill_multi_ip_check',
  );
  const [skillVars, setSkillVars] = useState<Record<string, string>>({});
  const [runningSkillId, setRunningSkillId] = useState<string | null>(null);
  const [lastRunResult, setLastRunResult] = useState<SkillRunResult | null>(null);

  const [newSkillOpen, setNewSkillOpen] = useState(false);
  const [newSkillName, setNewSkillName] = useState('');
  const [newSkillDesc, setNewSkillDesc] = useState('');
  const [newSkillUrl, setNewSkillUrl] = useState('https://api.ip.sb/geoip');

  const [apiPortDraft, setApiPortDraft] = useState(String(snapshot.aiSettings.apiPort));
  const [cdpPortDraft, setCdpPortDraft] = useState(String(snapshot.aiSettings.cdpPort));
  const [savingSettings, setSavingSettings] = useState(false);

  useEffect(() => {
    setApiPortDraft(String(snapshot.aiSettings.apiPort));
    setCdpPortDraft(String(snapshot.aiSettings.cdpPort));
  }, [snapshot.aiSettings.apiPort, snapshot.aiSettings.cdpPort]);

  useEffect(() => {
    void api.getMcpServerInfo().then(setMcpInfo).catch(() => {});
  }, [snapshot.agentStatus.port, snapshot.agentStatus.cdpPort, snapshot.aiSettings.requireAuth, snapshot.aiSettings.authToken]);

  useEffect(() => {
    if (!snapshot.aiSkills.some((s) => s.id === selectedSkillId) && snapshot.aiSkills[0]) {
      setSelectedSkillId(snapshot.aiSkills[0].id);
    }
  }, [snapshot.aiSkills, selectedSkillId]);

  const { aiStats, aiSkills, aiTasks, connectedAgents, agentStatus, aiSettings } = snapshot;
  const totalTokens = aiStats.tokensSaved + aiStats.tokensUsed;
  const savedPct = totalTokens > 0 ? Math.round((aiStats.tokensSaved / totalTokens) * 100) : 75;
  const minutesSaved = Math.max(0, Math.round(aiStats.secondsSaved / 60));

  const toggleTarget = (targetId: string) => {
    setSelectedTargets((prev) => {
      if (prev.includes(targetId)) {
        return prev.length > 1 ? prev.filter((x) => x !== targetId) : prev;
      }
      if (prev.length >= 12) {
        ui.notify(t('单次最多同时并发 12 路 IP', 'Up to 12 IPs can run concurrently at once'), 'info');
        return prev;
      }
      return [...prev, targetId];
    });
  };

  const handleRunSkill = async (skill: AiSkill) => {
    setRunningSkillId(skill.id);
    try {
      const vars: Record<string, string> = {};
      for (const v of skill.variables ?? []) {
        vars[v.key] = skillVars[`${skill.id}:${v.key}`] ?? v.defaultValue;
      }
      const res = await api.runAiSkill(skill.id, selectedTargets, vars);
      setLastRunResult(res);
      await Promise.all([onRefresh(), onTabsRefresh()]);
      const okCount = res.results.filter((r) => r.ok).length;
      ui.notify(
        t(
          `技能「${skill.name}」执行完成：${okCount}/${res.results.length} 路 IP 成功`,
          `Skill "${skill.name}" finished: ${okCount}/${res.results.length} IP route(s) succeeded`,
        ),
        okCount > 0 ? 'success' : 'error',
      );
    } catch (err) {
      ui.notify(t(`运行失败：${errorMessage(err)}`, `Run failed: ${errorMessage(err)}`), 'error');
    } finally {
      setRunningSkillId(null);
    }
  };

  const handleMakeSkillFromTask = async (taskId: string) => {
    try {
      const created = await api.makeSkillFromTask(taskId);
      await onRefresh();
      ui.notify(t(`已存为可复用技能：${created.name}`, `Saved as reusable skill: ${created.name}`), 'success');
    } catch (err) {
      ui.notify(t(`保存失败：${errorMessage(err)}`, `Save failed: ${errorMessage(err)}`), 'error');
    }
  };

  const handleCreateSkill = async () => {
    if (!newSkillName.trim() || !newSkillUrl.trim()) {
      ui.notify(t('请填写技能名称与目标网址', 'Enter a skill name and target URL'), 'error');
      return;
    }
    try {
      const created = await api.saveAiSkill({
        name: newSkillName.trim(),
        description: newSkillDesc.trim() || t('自定义多 IP 自动化技能', 'Custom multi-IP automation skill'),
        defaultTargets: selectedTargets,
        steps: [
          { type: 'navigate', url: newSkillUrl.trim() },
          { type: 'snapshot' },
        ],
      });
      await onRefresh();
      setSelectedSkillId(created.id);
      setNewSkillOpen(false);
      setNewSkillName('');
      setNewSkillDesc('');
      ui.notify(t(`已创建技能：${created.name}`, `Skill created: ${created.name}`), 'success');
    } catch (err) {
      ui.notify(t(`创建失败：${errorMessage(err)}`, `Create failed: ${errorMessage(err)}`), 'error');
    }
  };

  const handleCopyMcpConfig = async () => {
    if (!mcpInfo) return;
    const cfg = JSON.stringify(
      {
        mcpServers: {
          prismx: {
            command: mcpInfo.nodePath,
            args: [mcpInfo.serverScriptPath],
            env: {
              ...(mcpInfo.env ?? {}),
              PRISMX_API_URL: mcpInfo.apiUrl,
              ...(mcpInfo.requireAuth && mcpInfo.authToken
                ? { PRISMX_API_TOKEN: mcpInfo.authToken }
                : {}),
            },
          },
        },
      },
      null,
      2,
    );
    await copyText(cfg);
    ui.notify(t('已复制 MCP Server JSON 配置到剪贴板', 'MCP Server JSON config copied to clipboard'), 'success');
  };

  const selectedSkill = aiSkills.find((s) => s.id === selectedSkillId) ?? aiSkills[0];

  return (
    <div className="aihub-layout">
      {/* Left Navigation Rail (BrowserOS-neo inspired) */}
      <aside className="aihub-rail">
        <div className="aihub-brand">
          <div className="aihub-brand-logo">
            <BotIcon size={18} />
          </div>
          <div>
            <div className="aihub-brand-title">{t('PrismX 棱镜 AI', 'PrismX AI')}</div>
            <div className="aihub-brand-sub">
              {t(
                `${countryGroups.length} 国家 · ${snapshot.nodes.length} 节点`,
                `${countryGroups.length} countr${countryGroups.length === 1 ? 'y' : 'ies'} · ${snapshot.nodes.length} node(s)`,
              )}
            </div>
          </div>
        </div>

        <nav className="aihub-nav" aria-label={t('AI 工作台导航', 'AI workbench navigation')}>
          <button
            type="button"
            className={`aihub-nav-item${section === 'home' ? ' is-active' : ''}`}
            onClick={() => setSection('home')}
          >
            <HomeIcon size={15} />
            <span>{t('概览 Home', 'Overview')}</span>
          </button>
          <button
            type="button"
            className={`aihub-nav-item${section === 'skills' ? ' is-active' : ''}`}
            onClick={() => setSection('skills')}
          >
            <SparkIcon size={15} />
            <span>{t(`多 IP 技能 (${aiSkills.length})`, `Multi-IP Skills (${aiSkills.length})`)}</span>
          </button>
          <button
            type="button"
            className={`aihub-nav-item${section === 'agents' ? ' is-active' : ''}`}
            onClick={() => setSection('agents')}
          >
            <ZapIcon size={15} />
            <span>{t(`已连接 Agent (${connectedAgents.length})`, `Connected Agents (${connectedAgents.length})`)}</span>
          </button>
          <button
            type="button"
            className={`aihub-nav-item${section === 'history' ? ' is-active' : ''}`}
            onClick={() => setSection('history')}
          >
            <HistoryIcon size={15} />
            <span>{t(`任务历史 (${aiTasks.length})`, `Task History (${aiTasks.length})`)}</span>
          </button>
          <button
            type="button"
            className={`aihub-nav-item${section === 'settings' ? ' is-active' : ''}`}
            onClick={() => setSection('settings')}
          >
            <SettingsIcon size={15} />
            <span>{t('接口设置', 'API Settings')}</span>
          </button>
        </nav>

        <div className="aihub-rail-footer">
          <button
            type="button"
            className={`btn btn-sm ${agentStatus.paused ? 'btn-primary' : 'btn-secondary'}`}
            style={{ width: '100%' }}
            onClick={async () => {
              await api.setAgentPaused(!agentStatus.paused);
              await onRefresh();
            }}
          >
            {agentStatus.paused ? <PlayIcon size={13} /> : <PauseIcon size={13} />}
            <span>{agentStatus.paused ? t('恢复 AI 控制', 'Resume AI Control') : t('暂停 AI 控制', 'Pause AI Control')}</span>
          </button>

          <button
            type="button"
            className="aihub-connected-pill"
            onClick={() => setSection('agents')}
          >
            <span className="aihub-agent-dots">
              <span className="aihub-mini-dot" style={{ background: '#0b57d0' }} />
              <span className="aihub-mini-dot" style={{ background: '#0d9488' }} />
              <span className="aihub-mini-dot" style={{ background: '#d97706' }} />
            </span>
            <span>{t(`${connectedAgents.length} 个 Agent 接口就绪`, `${connectedAgents.length} Agent interface(s) ready`)}</span>
          </button>

          <button
            type="button"
            className="btn btn-ghost btn-sm"
            style={{ width: '100%' }}
            onClick={onBackToBrowser}
          >
            {t('返回网页视图', 'Back to Browser')}
          </button>
        </div>
      </aside>

      {/* Main Content Area */}
      <div className="aihub-main">
        {section === 'home' ? (
          <div className="aihub-scroll">
            <div className="aihub-banner">
              <div>
                <strong>多 IP 优势 · 并发 AI 执行引擎</strong>
                <span style={{ marginLeft: 8, color: 'var(--text-soft)' }}>
                  同一任务可同时分配给美国 / 日本 / 新加坡等独立 IP 标签页并行完成，Cookie 与出口完全隔离。
                </span>
              </div>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => setSection('skills')}
              >
                管理技能 →
              </button>
            </div>

            <div className="aihub-hero">
              <h1>AI 多 IP 驾驶舱</h1>
              <p>
                你的 AI Agent（MCP / CDP / HTTP API）与 {snapshot.nodes.length} 个代理节点已就绪。
                {activeTab ? ` 当前活动标签页：${truncate(activeTab.title, 28)}` : ''}
              </p>
            </div>

            {/* Time & AI Tokens Saved Telemetry */}
            <section className="aihub-metrics-card">
              <div className="aihub-metrics-top">
                <div>
                  <div className="aihub-big-stat">
                    已节省 <strong>{minutesSaved}</strong> 分钟
                  </div>
                  <div className="aihub-sub-stat">
                    已节省 <strong>{formatCompactNumber(aiStats.tokensSaved)}</strong> AI Tokens
                    <span className="aihub-saved-badge">· 压缩率 {savedPct}%</span>
                  </div>
                </div>
                <div className="aihub-metrics-right">
                  <span className="chip chip-ok">
                    API {agentStatus.running ? `127.0.0.1:${agentStatus.port}` : '已停止'}
                  </span>
                  <span className="chip">
                    CDP {agentStatus.cdpActive ? `:${agentStatus.cdpPort}` : '未启用'}
                  </span>
                </div>
              </div>
              <div className="aihub-progress-track" aria-label="Token 节省比例">
                <div
                  className="aihub-progress-fill"
                  style={{ width: `${Math.max(12, Math.min(100, savedPct))}%` }}
                />
              </div>
              <div className="aihub-progress-labels">
                <span>结构化快照节省 {formatCompactNumber(aiStats.tokensSaved)}</span>
                <span>累计消耗 {formatCompactNumber(aiStats.tokensUsed)} · 执行 {aiStats.totalTasks} 任务</span>
              </div>
            </section>

            {/* Multi-IP Quick Skill Runner */}
            <section className="card">
              <div className="card-head">
                <div>
                  <h2>多 IP 一键并发执行 Skill</h2>
                  <p className="card-sub">
                    勾选多个国家/节点作为出口，一条命令在多个独立 IP 标签页并发跑完并汇总结果。
                  </p>
                </div>
                {selectedSkill ? (
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={runningSkillId !== null}
                    onClick={() => void handleRunSkill(selectedSkill)}
                  >
                    <PlayIcon size={13} />
                    <span>
                      {runningSkillId === selectedSkill.id
                        ? '并发执行中…'
                        : `在 ${selectedTargets.length} 路 IP 并发运行`}
                    </span>
                  </button>
                ) : null}
              </div>

              <div className="aihub-target-chips">
                {availableTargets.map((t) => {
                  const active = selectedTargets.includes(t.id);
                  return (
                    <button
                      key={t.id}
                      type="button"
                      className={`country-pill${active ? ' is-active' : ''}`}
                      onClick={() => toggleTarget(t.id)}
                    >
                      <span>{t.label}</span>
                      <span className="country-count">{t.sub}</span>
                    </button>
                  );
                })}
              </div>

              <div className="aihub-skill-picker">
                {aiSkills.slice(0, 4).map((skill) => (
                  <button
                    key={skill.id}
                    type="button"
                    className={`aihub-skill-pill${selectedSkill?.id === skill.id ? ' is-active' : ''}`}
                    onClick={() => setSelectedSkillId(skill.id)}
                  >
                    <strong>{skill.name}</strong>
                    <span>{truncate(skill.description, 44)}</span>
                  </button>
                ))}
              </div>

              {selectedSkill?.variables && selectedSkill.variables.length > 0 ? (
                <div className="aihub-var-row">
                  {selectedSkill.variables.map((v) => (
                    <label key={v.key} className="aihub-var-field">
                      <span>{v.label}</span>
                      <input
                        value={skillVars[`${selectedSkill.id}:${v.key}`] ?? v.defaultValue}
                        onChange={(e) =>
                          setSkillVars((prev) => ({
                            ...prev,
                            [`${selectedSkill.id}:${v.key}`]: e.target.value,
                          }))
                        }
                      />
                    </label>
                  ))}
                </div>
              ) : null}

              {lastRunResult ? (
                <div className="aihub-run-results">
                  <div className="kv-row" style={{ marginBottom: 6 }}>
                    <strong>
                      上次并发结果：{lastRunResult.skillName} ({lastRunResult.durationMs}ms)
                    </strong>
                    <span className="mono" style={{ fontSize: 11.5 }}>
                      {lastRunResult.results.filter((r) => r.ok).length}/{lastRunResult.results.length} 成功
                    </span>
                  </div>
                  <div className="aihub-result-grid">
                    {lastRunResult.results.map((r) => (
                      <div key={`${r.targetNodeId}-${r.tabId}`} className="aihub-result-card">
                        <div className="aihub-result-head">
                          <span className="badge badge-accent">{r.resolvedNodeName}</span>
                          {r.exitIp ? <span className="mono">{r.exitIp}</span> : null}
                          <span className={`badge ${r.ok ? 'badge-success' : 'badge-warn'}`}>
                            {r.ok ? '成功' : '失败'}
                          </span>
                        </div>
                        <div className="aihub-result-body">
                          {r.ok ? truncate(r.summary, 160) : r.error}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}
            </section>

            {/* Recent Tasks with "Make it a skill" */}
            <section className="card">
              <div className="card-head">
                <div>
                  <h2>最近 AI 任务</h2>
                  <p className="card-sub">任意 Agent 执行过的任务都可以一键存为可跨多 IP 复用的 Skill。</p>
                </div>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => setSection('history')}
                >
                  查看全部历史 →
                </button>
              </div>

              {aiTasks.length === 0 ? (
                <div className="empty-inline">
                  暂无 AI 任务记录。点击上方「并发运行」或让外部 Agent 通过 MCP / HTTP API 控制浏览器后，任务会自动出现在这里。
                </div>
              ) : (
                <div className="aihub-task-list">
                  {aiTasks.slice(0, 5).map((task) => (
                    <div key={task.id} className="aihub-task-card">
                      <div className="aihub-task-main">
                        <div className="aihub-task-title">
                          <strong>{task.title}</strong>
                          <span className="badge">{task.clientName}</span>
                          {task.exitIp ? <span className="badge badge-accent mono">{task.exitIp}</span> : null}
                        </div>
                        <div className="aihub-task-meta">
                          <span>{formatClock(new Date(task.startedAt).toISOString())}</span>
                          <span>· 耗时 {(task.durationMs / 1000).toFixed(1)}s</span>
                          {task.summary ? <span>· {truncate(task.summary, 70)}</span> : null}
                        </div>
                      </div>
                      <div className="aihub-task-actions">
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() => void handleMakeSkillFromTask(task.id)}
                        >
                          <SparkIcon size={12} />
                          <span>存为 Skill</span>
                        </button>
                        <span className={`badge ${task.status === 'done' ? 'badge-success' : 'badge-warn'}`}>
                          <CheckIcon size={11} />
                          {task.status === 'done' ? 'Done' : 'Error'}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>
        ) : section === 'skills' ? (
          <div className="aihub-scroll">
            <div className="view-header" style={{ padding: 0, border: 0 }}>
              <div>
                <h1>多 IP 自动化技能库 (Skills)</h1>
                <p>先选定目标出口 IP 集合，再一键并发运行任意技能，结果自动汇总。</p>
              </div>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => setNewSkillOpen((v) => !v)}
              >
                <PlusIcon size={14} />
                <span>新建技能</span>
              </button>
            </div>

            {newSkillOpen ? (
              <section className="card">
                <h2 style={{ marginTop: 0 }}>创建自定义多 IP 技能</h2>
                <div className="aihub-var-row">
                  <label className="aihub-var-field">
                    <span>技能名称</span>
                    <input
                      value={newSkillName}
                      onChange={(e) => setNewSkillName(e.target.value)}
                      placeholder="例如：多地区价格巡检"
                    />
                  </label>
                  <label className="aihub-var-field">
                    <span>目标网址（支持 {'{{url}}'} 变量）</span>
                    <input
                      value={newSkillUrl}
                      onChange={(e) => setNewSkillUrl(e.target.value)}
                      placeholder="https://example.com"
                    />
                  </label>
                </div>
                <label className="aihub-var-field" style={{ marginTop: 8 }}>
                  <span>技能描述</span>
                  <input
                    value={newSkillDesc}
                    onChange={(e) => setNewSkillDesc(e.target.value)}
                    placeholder="说明该技能的用途…"
                  />
                </label>
                <div className="drawer-btn-row" style={{ marginTop: 10 }}>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={() => void handleCreateSkill()}
                  >
                    保存技能
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => setNewSkillOpen(false)}
                  >
                    取消
                  </button>
                </div>
              </section>
            ) : null}

            <section className="card">
              <div className="kv-row" style={{ marginBottom: 8 }}>
                <strong>选择并发出口 IP 目标（已选 {selectedTargets.length} 路）</strong>
              </div>
              <div className="aihub-target-chips">
                {availableTargets.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    className={`country-pill${selectedTargets.includes(t.id) ? ' is-active' : ''}`}
                    onClick={() => toggleTarget(t.id)}
                  >
                    <span>{t.label}</span>
                    <span className="country-count">{t.sub}</span>
                  </button>
                ))}
              </div>
            </section>

            <div className="aihub-skill-grid">
              {aiSkills.map((skill) => (
                <div key={skill.id} className="card">
                  <div className="card-head">
                    <div>
                      <h2 style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <span>{skill.name}</span>
                        {skill.builtIn ? <span className="badge">内置</span> : null}
                      </h2>
                      <p className="card-sub">{skill.description}</p>
                    </div>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={runningSkillId !== null}
                        onClick={() => void handleRunSkill(skill)}
                      >
                        <PlayIcon size={12} />
                        <span>{runningSkillId === skill.id ? '运行中…' : '多 IP 并发运行'}</span>
                      </button>
                      {!skill.builtIn ? (
                        <button
                          type="button"
                          className="icon-btn"
                          title="删除技能"
                          onClick={async () => {
                            await api.deleteAiSkill(skill.id);
                            await onRefresh();
                          }}
                        >
                          <TrashIcon size={14} />
                        </button>
                      ) : null}
                    </div>
                  </div>

                  {skill.variables && skill.variables.length > 0 ? (
                    <div className="aihub-var-row">
                      {skill.variables.map((v) => (
                        <label key={v.key} className="aihub-var-field">
                          <span>{v.label} ({`{{${v.key}}}`})</span>
                          <input
                            value={skillVars[`${skill.id}:${v.key}`] ?? v.defaultValue}
                            onChange={(e) =>
                              setSkillVars((prev) => ({
                                ...prev,
                                [`${skill.id}:${v.key}`]: e.target.value,
                              }))
                            }
                          />
                        </label>
                      ))}
                    </div>
                  ) : null}

                  <div className="aihub-task-meta" style={{ marginTop: 8 }}>
                    <span>步骤数：{skill.steps.length}</span>
                    <span>· 已运行 {skill.runCount} 次</span>
                    {skill.lastRunAt ? (
                      <span>· 最近：{formatClock(new Date(skill.lastRunAt).toISOString())}</span>
                    ) : null}
                  </div>
                </div>
              ))}
            </div>
          </div>
        ) : section === 'agents' ? (
          <div className="aihub-scroll">
            <div className="view-header" style={{ padding: 0, border: 0 }}>
              <div>
                <h1>已连接的 Agent 与接入协议</h1>
                <p>支持 MCP Server、Chrome DevTools Protocol (CDP) 与本地 REST HTTP API。</p>
              </div>
              {mcpInfo ? (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => void handleCopyMcpConfig()}
                >
                  <CopyIcon size={13} />
                  <span>复制 MCP JSON 配置</span>
                </button>
              ) : null}
            </div>

            <section className="card">
              <h2>活跃客户端 ({connectedAgents.length})</h2>
              {connectedAgents.length === 0 ? (
                <div className="empty-inline">暂未检测到外部 Agent 请求。</div>
              ) : (
                <div className="aihub-result-grid">
                  {connectedAgents.map((ag) => (
                    <div key={ag.id} className="aihub-result-card">
                      <div className="aihub-result-head">
                        <strong>{ag.name}</strong>
                        <span className="badge badge-accent">{ag.protocol.toUpperCase()}</span>
                      </div>
                      <div className="aihub-task-meta" style={{ marginTop: 6 }}>
                        <span>请求次数：{ag.requestCount}</span>
                        <span>· 最近活跃：{formatClock(new Date(ag.lastSeenAt).toISOString())}</span>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>

            {mcpInfo ? (
              <section className="card">
                <h2>三步接入任意外部 AI（Antigravity / Claude / Cursor / Codex / Playwright）</h2>
                <pre className="ai-code-block" style={{ maxHeight: 280 }}>{`# 1. MCP Server (推荐：支持 browser_snapshot / browser_run_skill 多 IP 并发)
command: ${mcpInfo.nodePath}
args: ["${mcpInfo.serverScriptPath}"]
env: { "ELECTRON_RUN_AS_NODE": "1", "PRISMX_API_URL": "${mcpInfo.apiUrl}" }

# 2. Playwright / Puppeteer 标准 CDP
const browser = await chromium.connectOverCDP("${mcpInfo.cdpUrl}");

# 3. 本地 HTTP API（创建日本出口标签页 / 抓取快照 / 并发跑 Skill）
curl -X POST ${mcpInfo.apiUrl}/api/v1/tabs -H "Content-Type: application/json" -d "{\\"nodeId\\":\\"country:JP\\",\\"url\\":\\"https://api.ip.sb/geoip\\"}"
curl ${mcpInfo.apiUrl}/api/v1/tabs/active/snapshot
curl -X POST ${mcpInfo.apiUrl}/api/v1/skills/skill_multi_ip_check/run -d "{\\"targets\\":[\\"direct\\",\\"country:JP\\",\\"country:SG\\"]}"`}</pre>
              </section>
            ) : null}
          </div>
        ) : section === 'history' ? (
          <div className="aihub-scroll">
            <div className="view-header" style={{ padding: 0, border: 0 }}>
              <div>
                <h1>AI 任务历史 ({aiTasks.length})</h1>
                <p>查看所有由 MCP、HTTP API 或多 IP 技能流触发的任务记录。</p>
              </div>
              {aiTasks.length > 0 ? (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={async () => {
                    await api.clearAiTasks();
                    await onRefresh();
                  }}
                >
                  <TrashIcon size={13} />
                  <span>清空历史</span>
                </button>
              ) : null}
            </div>

            {aiTasks.length === 0 ? (
              <div className="empty-state">暂无历史任务。</div>
            ) : (
              <div className="aihub-task-list">
                {aiTasks.map((task) => (
                  <div key={task.id} className="aihub-task-card">
                    <div className="aihub-task-main">
                      <div className="aihub-task-title">
                        <strong>{task.title}</strong>
                        <span className="badge">{task.clientName}</span>
                        {task.exitIp ? <span className="badge badge-accent mono">{task.exitIp}</span> : null}
                      </div>
                      <div className="aihub-task-meta">
                        <span>{formatClock(new Date(task.startedAt).toISOString())}</span>
                        <span>· 耗时 {(task.durationMs / 1000).toFixed(1)}s</span>
                        <span>· 节省 {formatCompactNumber(task.tokensSaved)} tokens</span>
                      </div>
                      {task.summary ? (
                        <div className="aihub-result-body" style={{ marginTop: 4 }}>
                          {task.summary}
                        </div>
                      ) : null}
                    </div>
                    <div className="aihub-task-actions">
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => void handleMakeSkillFromTask(task.id)}
                      >
                        <SparkIcon size={12} />
                        <span>存为 Skill</span>
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : (
          <div className="aihub-scroll">
            <div className="view-header" style={{ padding: 0, border: 0 }}>
              <div>
                <h1>AI 接口与安全设置</h1>
                <p>控制本地 Agent HTTP 服务、鉴权 Token、元素高亮与实时动作日志。</p>
              </div>
            </div>

            <section className="card">
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <label className="drawer-toggle">
                  <input
                    type="checkbox"
                    checked={aiSettings.apiEnabled}
                    onChange={async (e) => {
                      await api.updateAiSettings({ apiEnabled: e.target.checked });
                      await onRefresh();
                    }}
                  />
                  <span>启用本地 Agent HTTP API (127.0.0.1)</span>
                </label>

                <label className="drawer-toggle">
                  <input
                    type="checkbox"
                    checked={aiSettings.highlightActions}
                    onChange={async (e) => {
                      await api.updateAiSettings({ highlightActions: e.target.checked });
                      await onRefresh();
                    }}
                  />
                  <span>Agent 点击 / 输入时蓝色高亮目标元素</span>
                </label>

                <label className="drawer-toggle">
                  <input
                    type="checkbox"
                    checked={aiSettings.requireAuth}
                    onChange={async (e) => {
                      const checked = e.target.checked;
                      const token =
                        checked && !aiSettings.authToken
                          ? Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2)
                          : aiSettings.authToken;
                      await api.updateAiSettings({ requireAuth: checked, authToken: token });
                      await onRefresh();
                    }}
                  />
                  <span>要求 Bearer Token 鉴权</span>
                </label>

                {aiSettings.requireAuth ? (
                  <div className="drawer-btn-row" style={{ maxWidth: 420 }}>
                    <input readOnly value={aiSettings.authToken} className="mono" style={{ flex: 1 }} />
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={async () => {
                        await copyText(aiSettings.authToken);
                        ui.notify('已复制 Bearer Token', 'success');
                      }}
                    >
                      <CopyIcon size={12} />
                    </button>
                  </div>
                ) : null}

                <div className="ai-port-row">
                  <label>
                    <span>HTTP API 端口</span>
                    <input
                      value={apiPortDraft}
                      onChange={(e) => setApiPortDraft(e.target.value)}
                      style={{ width: 100 }}
                    />
                  </label>
                  <label>
                    <span>CDP 远程调试端口（重启生效）</span>
                    <input
                      value={cdpPortDraft}
                      onChange={(e) => setCdpPortDraft(e.target.value)}
                      style={{ width: 140 }}
                    />
                  </label>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={savingSettings}
                    onClick={async () => {
                      setSavingSettings(true);
                      try {
                        await api.updateAiSettings({
                          apiPort: Number(apiPortDraft) || 19222,
                          cdpPort: Number(cdpPortDraft) || 9222,
                        });
                        await onRefresh();
                        ui.notify('端口配置已保存', 'success');
                      } catch (err) {
                        ui.notify(errorMessage(err), 'error');
                      } finally {
                        setSavingSettings(false);
                      }
                    }}
                  >
                    应用保存
                  </button>
                </div>
              </div>
            </section>

            <section className="card">
              <div className="card-head">
                <h2>实时 AI 动作日志 ({agentLogs.length})</h2>
                {agentLogs.length > 0 ? (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => void onClearAgentLogs()}
                  >
                    清空日志
                  </button>
                ) : null}
              </div>
              {agentLogs.length === 0 ? (
                <div className="empty-inline">暂无实时动作日志。</div>
              ) : (
                <div className="ai-log-list" style={{ maxHeight: 320 }}>
                  {agentLogs.slice(0, 60).map((entry) => (
                    <div key={entry.id} className={`ai-log-item${entry.ok ? '' : ' is-err'}`}>
                      <div className="ai-log-head">
                        <span className="mono">{entry.action}</span>
                        <span>{entry.durationMs}ms</span>
                      </div>
                      <div className="ai-log-sub">
                        {entry.ok ? entry.summary : entry.error || entry.summary}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>
        )}
      </div>
    </div>
  );
}
