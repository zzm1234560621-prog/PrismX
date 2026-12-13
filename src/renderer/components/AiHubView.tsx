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
import { ConfirmButton } from './ConfirmButton';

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

  const handleDeleteSkill = async (skill: AiSkill) => {
    try {
      await api.deleteAiSkill(skill.id);
      await onRefresh();
      ui.notify(t(`已删除技能：${skill.name}`, `Skill deleted: ${skill.name}`), 'success');
    } catch (err) {
      ui.notify(
        t(`删除技能失败：${errorMessage(err)}`, `Failed to delete skill: ${errorMessage(err)}`),
        'error',
      );
    }
  };

  const handleClearAiTasks = async () => {
    try {
      await api.clearAiTasks();
      await onRefresh();
      ui.notify(t('已清空 AI 任务历史', 'AI task history cleared'), 'success');
    } catch (err) {
      ui.notify(
        t(`清空任务历史失败：${errorMessage(err)}`, `Failed to clear task history: ${errorMessage(err)}`),
        'error',
      );
    }
  };

  const handleCopyMcpConfig = async () => {    if (!mcpInfo) return;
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
                <strong>{t('多 IP 优势 · 并发 AI 执行引擎', 'Multi-IP advantage · concurrent AI execution engine')}</strong>
                <span style={{ marginLeft: 8, color: 'var(--text-soft)' }}>
                  {t(
                    '同一任务可同时分配给美国 / 日本 / 新加坡等独立 IP 标签页并行完成，Cookie 与出口完全隔离。',
                    'One task can run in parallel across independent US / Japan / Singapore IP tabs, with fully isolated cookies and exits.',
                  )}
                </span>
              </div>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => setSection('skills')}
              >
                {t('管理技能 →', 'Manage Skills →')}
              </button>
            </div>

            <div className="aihub-hero">
              <h1>{t('AI 多 IP 驾驶舱', 'AI Multi-IP Cockpit')}</h1>
              <p>
                {t(
                  `你的 AI Agent（MCP / CDP / HTTP API）与 ${snapshot.nodes.length} 个代理节点已就绪。`,
                  `Your AI Agents (MCP / CDP / HTTP API) and ${snapshot.nodes.length} proxy node(s) are ready.`,
                )}
                {activeTab
                  ? t(
                      ` 当前活动标签页：${truncate(activeTab.title, 28)}`,
                      ` Active tab: ${truncate(activeTab.title, 28)}`,
                    )
                  : ''}
              </p>
            </div>

            {/* Time & AI Tokens Saved Telemetry */}
            <section className="aihub-metrics-card">
              <div className="aihub-metrics-top">
                <div>
                  <div className="aihub-big-stat">
                    {t('已节省', 'Saved')} <strong>{minutesSaved}</strong> {t('分钟', 'min')}
                  </div>
                  <div className="aihub-sub-stat">
                    {t('已节省', 'Saved')} <strong>{formatCompactNumber(aiStats.tokensSaved)}</strong> AI Tokens
                    <span className="aihub-saved-badge">
                      {t(`· 压缩率 ${savedPct}%`, `· ${savedPct}% compression`)}
                    </span>
                  </div>
                </div>
                <div className="aihub-metrics-right">
                  <span className="chip chip-ok">
                    API {agentStatus.running ? `127.0.0.1:${agentStatus.port}` : t('已停止', 'Stopped')}
                  </span>
                  <span className="chip">
                    CDP {agentStatus.cdpActive ? `:${agentStatus.cdpPort}` : t('未启用', 'Disabled')}
                  </span>
                </div>
              </div>
              <div className="aihub-progress-track" aria-label={t('Token 节省比例', 'Token savings ratio')}>
                <div
                  className="aihub-progress-fill"
                  style={{ width: `${Math.max(12, Math.min(100, savedPct))}%` }}
                />
              </div>
              <div className="aihub-progress-labels">
                <span>
                  {t(
                    `结构化快照节省 ${formatCompactNumber(aiStats.tokensSaved)}`,
                    `Saved via structured snapshots ${formatCompactNumber(aiStats.tokensSaved)}`,
                  )}
                </span>
                <span>
                  {t(
                    `累计消耗 ${formatCompactNumber(aiStats.tokensUsed)} · 执行 ${aiStats.totalTasks} 任务`,
                    `Used ${formatCompactNumber(aiStats.tokensUsed)} · ${aiStats.totalTasks} task(s) run`,
                  )}
                </span>
              </div>
            </section>

            {/* Multi-IP Quick Skill Runner */}
            <section className="card">
              <div className="card-head">
                <div>
                  <h2>{t('多 IP 一键并发执行 Skill', 'Run a Skill across multiple IPs')}</h2>
                  <p className="card-sub">
                    {t(
                      '勾选多个国家/节点作为出口，一条命令在多个独立 IP 标签页并发跑完并汇总结果。',
                      'Pick multiple countries/nodes as exits; one command runs concurrently in independent IP tabs and aggregates the results.',
                    )}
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
                        ? t('并发执行中…', 'Running concurrently…')
                        : t(
                            `在 ${selectedTargets.length} 路 IP 并发运行`,
                            `Run on ${selectedTargets.length} IP route(s)`,
                          )}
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
                      {t(
                        `上次并发结果：${lastRunResult.skillName} (${lastRunResult.durationMs}ms)`,
                        `Last run: ${lastRunResult.skillName} (${lastRunResult.durationMs}ms)`,
                      )}
                    </strong>
                    <span className="mono" style={{ fontSize: 11.5 }}>
                      {t(
                        `${lastRunResult.results.filter((r) => r.ok).length}/${lastRunResult.results.length} 成功`,
                        `${lastRunResult.results.filter((r) => r.ok).length}/${lastRunResult.results.length} succeeded`,
                      )}
                    </span>
                  </div>
                  <div className="aihub-result-grid">
                    {lastRunResult.results.map((r) => (
                      <div key={`${r.targetNodeId}-${r.tabId}`} className="aihub-result-card">
                        <div className="aihub-result-head">
                          <span className="badge badge-accent">{r.resolvedNodeName}</span>
                          {r.exitIp ? <span className="mono">{r.exitIp}</span> : null}
                          <span className={`badge ${r.ok ? 'badge-success' : 'badge-warn'}`}>
                            {r.ok ? t('成功', 'Success') : t('失败', 'Failed')}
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
                  <h2>{t('最近 AI 任务', 'Recent AI Tasks')}</h2>
                  <p className="card-sub">
                    {t(
                      '任意 Agent 执行过的任务都可以一键存为可跨多 IP 复用的 Skill。',
                      'Any task an Agent has run can be saved as a reusable multi-IP Skill in one click.',
                    )}
                  </p>
                </div>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => setSection('history')}
                >
                  {t('查看全部历史 →', 'View Full History →')}
                </button>
              </div>

              {aiTasks.length === 0 ? (
                <div className="empty-inline">
                  {t(
                    '暂无 AI 任务记录。点击上方「并发运行」或让外部 Agent 通过 MCP / HTTP API 控制浏览器后，任务会自动出现在这里。',
                    'No AI task records yet. Run a skill above or let an external Agent control the browser via MCP / HTTP API, and tasks will appear here automatically.',
                  )}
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
                          <span>{t(`· 耗时 ${(task.durationMs / 1000).toFixed(1)}s`, `· ${(task.durationMs / 1000).toFixed(1)}s elapsed`)}</span>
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
                          <span>{t('存为 Skill', 'Save as Skill')}</span>
                        </button>
                        <span className={`badge ${task.status === 'done' ? 'badge-success' : 'badge-warn'}`}>
                          <CheckIcon size={11} />
                          {task.status === 'done' ? t('完成', 'Done') : t('错误', 'Error')}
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
                <h1>{t('多 IP 自动化技能库 (Skills)', 'Multi-IP Automation Skills')}</h1>
                <p>
                  {t(
                    '先选定目标出口 IP 集合，再一键并发运行任意技能，结果自动汇总。',
                    'Pick a set of target exit IPs, then run any skill concurrently with aggregated results.',
                  )}
                </p>
              </div>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => setNewSkillOpen((v) => !v)}
              >
                <PlusIcon size={14} />
                <span>{t('新建技能', 'New Skill')}</span>
              </button>
            </div>

            {newSkillOpen ? (
              <section className="card">
                <h2 style={{ marginTop: 0 }}>{t('创建自定义多 IP 技能', 'Create a Custom Multi-IP Skill')}</h2>
                <div className="aihub-var-row">
                  <label className="aihub-var-field">
                    <span>{t('技能名称', 'Skill name')}</span>
                    <input
                      value={newSkillName}
                      onChange={(e) => setNewSkillName(e.target.value)}
                      placeholder={t('例如：多地区价格巡检', 'e.g. Multi-region price check')}
                    />
                  </label>
                  <label className="aihub-var-field">
                    <span>{t('目标网址（支持 {{url}} 变量）', 'Target URL (supports the {{url}} variable)')}</span>
                    <input
                      value={newSkillUrl}
                      onChange={(e) => setNewSkillUrl(e.target.value)}
                      placeholder="https://example.com"
                    />
                  </label>
                </div>
                <label className="aihub-var-field" style={{ marginTop: 8 }}>
                  <span>{t('技能描述', 'Skill description')}</span>
                  <input
                    value={newSkillDesc}
                    onChange={(e) => setNewSkillDesc(e.target.value)}
                    placeholder={t('说明该技能的用途…', 'Describe what this skill does…')}
                  />
                </label>
                <div className="drawer-btn-row" style={{ marginTop: 10 }}>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={() => void handleCreateSkill()}
                  >
                    {t('保存技能', 'Save Skill')}
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => setNewSkillOpen(false)}
                  >
                    {t('取消', 'Cancel')}
                  </button>
                </div>
              </section>
            ) : null}

            <section className="card">
              <div className="kv-row" style={{ marginBottom: 8 }}>
                <strong>
                  {t(
                    `选择并发出口 IP 目标（已选 ${selectedTargets.length} 路）`,
                    `Choose concurrent exit IP targets (${selectedTargets.length} selected)`,
                  )}
                </strong>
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
                        {skill.builtIn ? <span className="badge">{t('内置', 'Built-in')}</span> : null}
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
                        <span>
                          {runningSkillId === skill.id
                            ? t('运行中…', 'Running…')
                            : t('多 IP 并发运行', 'Run on Multiple IPs')}
                        </span>
                      </button>
                      {!skill.builtIn ? (
                        <ConfirmButton
                          className="icon-btn"
                          title={t('删除技能', 'Delete skill')}
                          confirmChildren={t('确认删除?', 'Confirm delete?')}
                          onConfirm={() => handleDeleteSkill(skill)}
                        >
                          <TrashIcon size={14} />
                        </ConfirmButton>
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
                    <span>{t(`步骤数：${skill.steps.length}`, `Steps: ${skill.steps.length}`)}</span>
                    <span>{t(`· 已运行 ${skill.runCount} 次`, `· Run ${skill.runCount} time(s)`)}</span>
                    {skill.lastRunAt ? (
                      <span>
                        {t(
                          `· 最近：${formatClock(new Date(skill.lastRunAt).toISOString())}`,
                          `· Last run: ${formatClock(new Date(skill.lastRunAt).toISOString())}`,
                        )}
                      </span>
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
                <h1>{t('已连接的 Agent 与接入协议', 'Connected Agents & Protocols')}</h1>
                <p>
                  {t(
                    '支持 MCP Server、Chrome DevTools Protocol (CDP) 与本地 REST HTTP API。',
                    'Supports the MCP Server, Chrome DevTools Protocol (CDP) and a local REST HTTP API.',
                  )}
                </p>
              </div>
              {mcpInfo ? (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => void handleCopyMcpConfig()}
                >
                  <CopyIcon size={13} />
                  <span>{t('复制 MCP JSON 配置', 'Copy MCP JSON Config')}</span>
                </button>
              ) : null}
            </div>

            <section className="card">
              <h2>{t(`活跃客户端 (${connectedAgents.length})`, `Active Clients (${connectedAgents.length})`)}</h2>
              {connectedAgents.length === 0 ? (
                <div className="empty-inline">{t('暂未检测到外部 Agent 请求。', 'No external Agent requests detected yet.')}</div>
              ) : (
                <div className="aihub-result-grid">
                  {connectedAgents.map((ag) => (
                    <div key={ag.id} className="aihub-result-card">
                      <div className="aihub-result-head">
                        <strong>{ag.name}</strong>
                        <span className="badge badge-accent">{ag.protocol.toUpperCase()}</span>
                      </div>
                      <div className="aihub-task-meta" style={{ marginTop: 6 }}>
                        <span>{t(`请求次数：${ag.requestCount}`, `Requests: ${ag.requestCount}`)}</span>
                        <span>
                          {t(
                            `· 最近活跃：${formatClock(new Date(ag.lastSeenAt).toISOString())}`,
                            `· Last active: ${formatClock(new Date(ag.lastSeenAt).toISOString())}`,
                          )}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>

            {mcpInfo ? (
              <section className="card">
                <h2>{t('三步接入任意外部 AI（Antigravity / Claude / Cursor / Codex / Playwright）', 'Connect any external AI in three steps (Antigravity / Claude / Cursor / Codex / Playwright)')}</h2>
                <pre className="ai-code-block" style={{ maxHeight: 280 }}>
                  {t(
                    `# 1. MCP Server (推荐：支持 browser_snapshot / browser_run_skill 多 IP 并发)
command: ${mcpInfo.nodePath}
args: ["${mcpInfo.serverScriptPath}"]
env: { "ELECTRON_RUN_AS_NODE": "1", "PRISMX_API_URL": "${mcpInfo.apiUrl}" }

# 2. Playwright / Puppeteer 标准 CDP
const browser = await chromium.connectOverCDP("${mcpInfo.cdpUrl}");

# 3. 本地 HTTP API（创建日本出口标签页 / 抓取快照 / 并发跑 Skill）
curl -X POST ${mcpInfo.apiUrl}/api/v1/tabs -H "Content-Type: application/json" -d "{\\"nodeId\\":\\"country:JP\\",\\"url\\":\\"https://api.ip.sb/geoip\\"}"
curl ${mcpInfo.apiUrl}/api/v1/tabs/active/snapshot
curl -X POST ${mcpInfo.apiUrl}/api/v1/skills/skill_multi_ip_check/run -d "{\\"targets\\":[\\"direct\\",\\"country:JP\\",\\"country:SG\\"]}"`,
                    `# 1. MCP Server (recommended: browser_snapshot / browser_run_skill with multi-IP concurrency)
command: ${mcpInfo.nodePath}
args: ["${mcpInfo.serverScriptPath}"]
env: { "ELECTRON_RUN_AS_NODE": "1", "PRISMX_API_URL": "${mcpInfo.apiUrl}" }

# 2. Playwright / Puppeteer standard CDP
const browser = await chromium.connectOverCDP("${mcpInfo.cdpUrl}");

# 3. Local HTTP API (create a Japan-exit tab / capture snapshots / run a Skill concurrently)
curl -X POST ${mcpInfo.apiUrl}/api/v1/tabs -H "Content-Type: application/json" -d "{\\"nodeId\\":\\"country:JP\\",\\"url\\":\\"https://api.ip.sb/geoip\\"}"
curl ${mcpInfo.apiUrl}/api/v1/tabs/active/snapshot
curl -X POST ${mcpInfo.apiUrl}/api/v1/skills/skill_multi_ip_check/run -d "{\\"targets\\":[\\"direct\\",\\"country:JP\\",\\"country:SG\\"]}"`,
                  )}
                </pre>
              </section>
            ) : null}
          </div>
        ) : section === 'history' ? (
          <div className="aihub-scroll">
            <div className="view-header" style={{ padding: 0, border: 0 }}>
              <div>
                <h1>{t(`AI 任务历史 (${aiTasks.length})`, `AI Task History (${aiTasks.length})`)}</h1>
                <p>
                  {t(
                    '查看所有由 MCP、HTTP API 或多 IP 技能流触发的任务记录。',
                    'Review every task triggered by MCP, the HTTP API or multi-IP skill runs.',
                  )}
                </p>
              </div>
              {aiTasks.length > 0 ? (
                <ConfirmButton
                  className="btn btn-secondary btn-sm"
                  confirmChildren={t('确认清空?', 'Confirm clear?')}
                  onConfirm={handleClearAiTasks}
                >
                  <TrashIcon size={13} />
                  <span>{t('清空历史', 'Clear History')}</span>
                </ConfirmButton>
              ) : null}
            </div>

            {aiTasks.length === 0 ? (
              <div className="empty-state">{t('暂无历史任务。', 'No task history yet.')}</div>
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
                        <span>{t(`· 耗时 ${(task.durationMs / 1000).toFixed(1)}s`, `· ${(task.durationMs / 1000).toFixed(1)}s elapsed`)}</span>
                        <span>
                          {t(
                            `· 节省 ${formatCompactNumber(task.tokensSaved)} tokens`,
                            `· Saved ${formatCompactNumber(task.tokensSaved)} tokens`,
                          )}
                        </span>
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
                        <span>{t('存为 Skill', 'Save as Skill')}</span>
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
                <h1>{t('AI 接口与安全设置', 'AI API & Security Settings')}</h1>
                <p>
                  {t(
                    '控制本地 Agent HTTP 服务、鉴权 Token、元素高亮与实时动作日志。',
                    'Control the local Agent HTTP server, auth token, element highlighting and live action logs.',
                  )}
                </p>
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
                  <span>{t('启用本地 Agent HTTP API (127.0.0.1)', 'Enable local Agent HTTP API (127.0.0.1)')}</span>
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
                  <span>
                    {t(
                      'Agent 点击 / 输入时蓝色高亮目标元素',
                      'Highlight target elements in blue when the Agent clicks or types',
                    )}
                  </span>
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
                  <span>{t('要求 Bearer Token 鉴权', 'Require Bearer Token authentication')}</span>
                </label>

                {aiSettings.requireAuth ? (
                  <div className="drawer-btn-row" style={{ maxWidth: 420 }}>
                    <input readOnly value={aiSettings.authToken} className="mono" style={{ flex: 1 }} />
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={async () => {
                        await copyText(aiSettings.authToken);
                        ui.notify(t('已复制 Bearer Token', 'Bearer Token copied'), 'success');
                      }}
                    >
                      <CopyIcon size={12} />
                    </button>
                  </div>
                ) : null}

                <div className="ai-port-row">
                  <label>
                    <span>{t('HTTP API 端口', 'HTTP API port')}</span>
                    <input
                      value={apiPortDraft}
                      onChange={(e) => setApiPortDraft(e.target.value)}
                      style={{ width: 100 }}
                    />
                  </label>
                  <label>
                    <span>{t('CDP 远程调试端口（重启生效）', 'CDP remote debugging port (restart required)')}</span>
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
                        ui.notify(t('端口配置已保存', 'Port settings saved'), 'success');
                      } catch (err) {
                        ui.notify(errorMessage(err), 'error');
                      } finally {
                        setSavingSettings(false);
                      }
                    }}
                  >
                    {t('应用保存', 'Apply & Save')}
                  </button>
                </div>
              </div>
            </section>

            <section className="card">
              <div className="card-head">
                <h2>{t(`实时 AI 动作日志 (${agentLogs.length})`, `Live AI Action Logs (${agentLogs.length})`)}</h2>
                {agentLogs.length > 0 ? (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => void onClearAgentLogs()}
                  >
                    {t('清空日志', 'Clear Logs')}
                  </button>
                ) : null}
              </div>
              {agentLogs.length === 0 ? (
                <div className="empty-inline">{t('暂无实时动作日志。', 'No live action logs yet.')}</div>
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
