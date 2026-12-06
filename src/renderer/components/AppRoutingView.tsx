import { useCallback, useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';

import {
  detectNodeCountry,
  extractCountryCode,
  groupNodesByCountry,
  makeCountryTargetId,
  resolveTargetNode,
} from '../../shared/countryGroups';
import type { CountryGroup } from '../../shared/countryGroups';
import type {
  AppRouteRule,
  AppStateSnapshot,
  BatchTestProgress,
  InstalledAppInfo,
  ProxyNode,
  SystemProxyStatus,
  TunStack,
} from '../../shared/types';
import { api, BLOCK_NODE_ID, DIRECT_NODE_ID, MATCH_TYPE_LABELS } from '../lib/api';
import { copyText } from '../lib/clipboard';
import { errorMessage, formatLatency, formatRelative, latencyTone, outboundLabel } from '../lib/format';
import {
  AlertIcon,
  CodeIcon,
  CopyIcon,
  FolderIcon,
  KeyboardIcon,
  PowerIcon,
  ReloadIcon,
  SearchIcon,
  ShieldIcon,
  StopIcon,
  TrashIcon,
  ZapIcon,
} from '../lib/Icons';
import { useUi } from '../lib/ui';
import { Modal } from './Modal';

export interface AppRoutingViewProps {
  snapshot: AppStateSnapshot;
  onRefresh: () => Promise<void>;
}

type AppFilterTab = 'common' | 'running' | 'routed' | 'all';

const UNSET_VALUE = '__unset__';

export default function AppRoutingView({ snapshot, onRefresh }: AppRoutingViewProps) {
  const ui = useUi();
  const { nodes, appRules, tunSettings, coreStatus } = snapshot;
  const hostPlatform = api.platform ?? 'win32';
  const osLabel = hostPlatform === 'darwin' ? 'macOS' : hostPlatform === 'linux' ? 'Linux' : 'Windows';

  const [tunBusy, setTunBusy] = useState(false);
  const countryGroups = useMemo(() => groupNodesByCountry(nodes), [nodes]);

  // Auto-scanned installed & running Windows apps
  const [apps, setApps] = useState<InstalledAppInfo[]>([]);
  const [appsLoading, setAppsLoading] = useState(true);
  const [appsError, setAppsError] = useState<string | null>(null);
  const [appFilter, setAppFilter] = useState<AppFilterTab>('common');
  const [appQuery, setAppQuery] = useState('');
  const [savingPath, setSavingPath] = useState<string | null>(null);

  // Manual rule modal
  const [manualOpen, setManualOpen] = useState(false);
  const [manualValue, setManualValue] = useState('');
  const [manualLabel, setManualLabel] = useState('');
  const [manualMatch, setManualMatch] = useState<'process_name' | 'process_path'>('process_name');
  const [manualTarget, setManualTarget] = useState<string>(nodes[0]?.id ?? DIRECT_NODE_ID);

  // TUN config preview
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewJson, setPreviewJson] = useState('');

  // Windows system proxy conflict detection
  const [sysProxy, setSysProxy] = useState<SystemProxyStatus | null>(null);
  const [proxyBusy, setProxyBusy] = useState(false);

  // In-page node & rule speed testing
  const [testingAll, setTestingAll] = useState(false);
  const [testProgress, setTestProgress] = useState<BatchTestProgress | null>(null);
  const [testingRuleId, setTestingRuleId] = useState<string | null>(null);

  const refreshSystemProxy = useCallback(async () => {
    try {
      const next = await api.getSystemProxyStatus();
      setSysProxy(next);
    } catch {
      // ignore on unsupported platforms
    }
  }, []);

  const loadScannedApps = useCallback(async (forceRefresh = false) => {
    setAppsLoading(true);
    setAppsError(null);
    try {
      const list = await api.scanInstalledApps(forceRefresh);
      setApps(list);
    } catch (err) {
      setAppsError(errorMessage(err));
    } finally {
      setAppsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadScannedApps(false);
    void refreshSystemProxy();
    return api.onTestProgress((progress) => {
      setTestProgress(progress);
      setTestingAll(progress.running);
    });
  }, [loadScannedApps, refreshSystemProxy]);

  /**
   * A scanned app can be covered by either a precise rule (this exact executable
   * path) or a broad one (any process with this exe name). Path rules always win
   * in the generated sing-box config, so they must win here too — otherwise two
   * installs of the same app (e.g. `Antigravity.exe` under two user profiles)
   * would both report the first install's rule and look "stuck" on one node.
   */
  const findRuleForApp = useCallback(
    (appItem: InstalledAppInfo): AppRouteRule | undefined => {
      const lowerPath = appItem.path.toLowerCase();
      const lowerName = appItem.name.toLowerCase();
      const byPath = appRules.find(
        (r) => r.matchType === 'process_path' && r.matchValue.trim().toLowerCase() === lowerPath,
      );
      if (byPath) return byPath;
      return appRules.find(
        (r) => r.matchType === 'process_name' && r.matchValue.trim().toLowerCase() === lowerName,
      );
    },
    [appRules],
  );

  /** How many scanned apps share one exe file name — those are the merge risks. */
  const duplicateNameCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of apps) {
      const key = item.name.toLowerCase();
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  }, [apps]);

  const filteredApps = useMemo(() => {
    const q = appQuery.trim().toLowerCase();
    return apps.filter((item) => {
      const matchedRule = findRuleForApp(item);
      if (appFilter === 'common' && item.isSystem && !matchedRule) return false;
      if (appFilter === 'running' && !item.running) return false;
      if (appFilter === 'routed' && !matchedRule) return false;
      if (!q) return true;
      return (
        item.label.toLowerCase().includes(q) ||
        item.name.toLowerCase().includes(q) ||
        item.path.toLowerCase().includes(q) ||
        (item.windowTitle ?? '').toLowerCase().includes(q)
      );
    });
  }, [appFilter, appQuery, apps, findRuleForApp]);

  const handleTunAction = async (action: 'start' | 'stop' | 'reload') => {
    if (tunBusy) return;
    setTunBusy(true);
    try {
      const status =
        action === 'start'
          ? await api.startTun()
          : action === 'stop'
            ? await api.stopTun()
            : await api.reloadTun();
      await onRefresh();
      await refreshSystemProxy();
      if (status.tunError) {
        ui.notify(status.tunError, 'error');
      } else {
        ui.notify(
          action === 'start' ? 'TUN 软件分流已开启' : action === 'stop' ? 'TUN 已关闭' : 'TUN 规则已重新加载',
          'success',
        );
      }
    } catch (err) {
      ui.notify(`TUN 操作失败：${errorMessage(err)}`, 'error');
    } finally {
      setTunBusy(false);
    }
  };

  const handleTestAllNodes = async () => {
    if (testingAll) {
      await api.cancelTestAll();
      setTestingAll(false);
      return;
    }
    if (nodes.length === 0) return;
    setTestingAll(true);
    try {
      const updated = await api.testAllNodes();
      await onRefresh();
      if (coreStatus.tunRunning) {
        await api.reloadTun().catch(() => {});
      }
      const okCount = updated.filter((n) => !n.testError && typeof n.latencyMs === 'number').length;
      ui.notify(`节点测速完成：${okCount}/${updated.length} 个可用`, okCount > 0 ? 'success' : 'error');
    } catch (err) {
      ui.notify(`测速失败：${errorMessage(err)}`, 'error');
    } finally {
      setTestingAll(false);
    }
  };

  const testTargetOnce = async (targetNodeId: string): Promise<string> => {
    if (targetNodeId === DIRECT_NODE_ID || targetNodeId === BLOCK_NODE_ID) {
      return '';
    }
    const countryCode = extractCountryCode(targetNodeId);
    if (countryCode) {
      const matching = nodes.filter((n) => detectNodeCountry(n).code === countryCode);
      if (matching.length === 0) {
        return '该国家暂无可用节点';
      }
      // Prioritize untested and healthy nodes first, up to 8 candidates
      const prioritized = [...matching]
        .sort((a, b) => {
          const rank = (n: ProxyNode) =>
            n.testError ? 2 : typeof n.latencyMs === 'number' && n.latencyMs > 0 ? 1 : 0;
          const diff = rank(a) - rank(b);
          if (diff !== 0) return diff;
          return (a.latencyMs ?? Number.MAX_SAFE_INTEGER) - (b.latencyMs ?? Number.MAX_SAFE_INTEGER);
        })
        .slice(0, 8);

      const testedList: ProxyNode[] = [];
      for (let i = 0; i < prioritized.length; i += 4) {
        const batch = prioritized.slice(i, i + 4);
        const batchResults = await Promise.all(
          batch.map((n) => api.testNode(n.id).catch(() => null)),
        );
        for (const item of batchResults) {
          if (item) testedList.push(item);
        }
      }

      const testedIds = new Set(testedList.map((n) => n.id));
      const merged = [
        ...testedList,
        ...matching.filter((n) => !testedIds.has(n.id)),
      ];
      const working = merged
        .filter((n) => !n.testError && typeof n.latencyMs === 'number' && n.latencyMs > 0)
        .sort((a, b) => (a.latencyMs as number) - (b.latencyMs as number));

      let best = working[0];
      if (best && !best.exitIp) {
        best = (await api.lookupNodeExitIp(best.id).catch(() => best)) ?? best;
      }
      await onRefresh();
      if (coreStatus.tunRunning) {
        await api.reloadTun().catch(() => {});
      }
      if (!best) {
        return `${countryCode} 测试了 ${testedList.length} 个节点，全部超时/不可用`;
      }
      const ipPart = best.exitIp ? ` · 出口 ${best.exitIp}` : '';
      return `${best.name} (${formatLatency(best.latencyMs)}${ipPart})`;
    }

    let updated = await api.testNode(targetNodeId);
    if (updated && !updated.testError && !updated.exitIp) {
      updated = (await api.lookupNodeExitIp(updated.id).catch(() => updated)) ?? updated;
    }
    await onRefresh();
    if (!updated) return '未找到目标节点';
    if (updated.testError) return `${updated.name} 不可用：${updated.testError}`;
    const ipPart = updated.exitIp ? ` · 出口 ${updated.exitIp}` : '';
    return `${updated.name} (${formatLatency(updated.latencyMs)}${ipPart})`;
  };

  const handleTestRule = async (rule: AppRouteRule) => {
    if (testingRuleId || testingAll) return;
    if (rule.targetNodeId === DIRECT_NODE_ID || rule.targetNodeId === BLOCK_NODE_ID) return;
    setTestingRuleId(rule.id);
    try {
      const summary = await testTargetOnce(rule.targetNodeId);
      const isBad = summary.includes('不可用') || summary.includes('超时') || summary.includes('暂无') || summary.includes('未找到');
      ui.notify(`「${rule.label}」${summary}`, isBad ? 'error' : 'success');
    } catch (err) {
      ui.notify(`「${rule.label}」测速失败：${errorMessage(err)}`, 'error');
    } finally {
      setTestingRuleId(null);
    }
  };

  const handleTestConfiguredRules = async () => {
    if (testingRuleId || testingAll) return;
    const testable = appRules.filter(
      (r) => r.enabled && r.targetNodeId !== DIRECT_NODE_ID && r.targetNodeId !== BLOCK_NODE_ID,
    );
    if (testable.length === 0) {
      ui.notify('没有需要测速的代理分流规则', 'info');
      return;
    }
    const seenTargets = new Set<string>();
    const summaries: string[] = [];
    for (const rule of testable) {
      if (seenTargets.has(rule.targetNodeId)) continue;
      seenTargets.add(rule.targetNodeId);
      setTestingRuleId(rule.id);
      try {
        const res = await testTargetOnce(rule.targetNodeId);
        summaries.push(`${rule.label}: ${res}`);
      } catch (err) {
        summaries.push(`${rule.label}: 失败 (${errorMessage(err)})`);
      }
    }
    setTestingRuleId(null);
    ui.notify(summaries.join('；'), 'info');
  };

  const formatCountryOption = (g: CountryGroup) =>
    `${g.flag} ${g.name} (${g.bestLatencyMs ? formatLatency(g.bestLatencyMs) : `${g.nodes.length}节点`})`;

  const formatNodeOption = (n: ProxyNode, withServer = false) => {
    const suffix = n.testError
      ? ' [不可用]'
      : n.latencyMs
        ? ` (${formatLatency(n.latencyMs)})`
        : '';
    return `${n.name}${withServer ? ` (${n.server})` : ''}${suffix}`;
  };

  const handleDisableSystemProxy = async () => {
    if (proxyBusy) return;
    setProxyBusy(true);
    try {
      const next = await api.disableSystemProxy();
      setSysProxy(next);
      ui.notify(`已临时关闭 ${osLabel} 系统代理，关闭 TUN 或退出应用时将自动恢复`, 'success');
    } catch (err) {
      ui.notify(`关闭系统代理失败：${errorMessage(err)}`, 'error');
    } finally {
      setProxyBusy(false);
    }
  };

  const handleRestoreSystemProxy = async () => {
    if (proxyBusy) return;
    setProxyBusy(true);
    try {
      const next = await api.restoreSystemProxy();
      setSysProxy(next);
      ui.notify(`已恢复原 ${osLabel} 系统代理设置`, 'info');
    } catch (err) {
      ui.notify(`恢复系统代理失败：${errorMessage(err)}`, 'error');
    } finally {
      setProxyBusy(false);
    }
  };

  const handleAssignAppOutbound = async (appItem: InstalledAppInfo, nextTarget: string) => {
    setSavingPath(appItem.path);
    try {
      const lowerPath = appItem.path.toLowerCase();
      const lowerName = appItem.name.toLowerCase();
      const pathRule = appRules.find(
        (r) => r.matchType === 'process_path' && r.matchValue.trim().toLowerCase() === lowerPath,
      );
      const nameRule = appRules.find(
        (r) => r.matchType === 'process_name' && r.matchValue.trim().toLowerCase() === lowerName,
      );

      if (nextTarget === UNSET_VALUE) {
        const removable = pathRule ?? nameRule;
        if (!removable) return;
        await api.deleteAppRule(removable.id);
        await onRefresh();
        if (pathRule && nameRule) {
          ui.notify(
            `已删除这条安装的独立规则，但「${nameRule.matchValue}」的进程名规则仍会接管它；如需彻底放开请删除那条规则`,
            'info',
          );
        } else {
          ui.notify(`已取消「${appItem.label}」的独立分流`, 'info');
        }
        return;
      }

      if (pathRule) {
        await api.updateAppRule({ ...pathRule, enabled: true, targetNodeId: nextTarget });
      } else if (appItem.path) {
        // Key every new rule on the full executable path: two installs of the same
        // app (same exe name, different directories) must stay independent. A
        // name-based rule would match both and pin them to one exit.
        await api.addAppRule({
          enabled: true,
          label: appItem.label,
          matchType: 'process_path',
          matchValue: appItem.path,
          targetNodeId: nextTarget,
        });
      } else if (nameRule) {
        await api.updateAppRule({ ...nameRule, enabled: true, targetNodeId: nextTarget });
      } else {
        await api.addAppRule({
          enabled: true,
          label: appItem.label,
          matchType: 'process_name',
          matchValue: appItem.name,
          targetNodeId: nextTarget,
        });
      }
      await onRefresh();
      const createdPathRule = !pathRule && Boolean(appItem.path);
      ui.notify(
        `已将「${appItem.label}」设为：${outboundLabel(nodes, nextTarget)}${
          createdPathRule ? '（按完整路径匹配，只影响这条安装）' : ''
        }`,
        'success',
      );
    } catch (err) {
      ui.notify(`保存分流规则失败：${errorMessage(err)}`, 'error');
    } finally {
      setSavingPath(null);
    }
  };

  const handlePickExe = async () => {
    try {
      const picked = await api.pickExecutableFile();
      if (!picked) return;
      await api.addAppRule({
        enabled: true,
        label: picked.name.replace(/\.(?:exe|app)$/i, ''),
        matchType: 'process_path',
        matchValue: picked.path,
        targetNodeId: nodes[0]?.id ?? DIRECT_NODE_ID,
      });
      await onRefresh();
      ui.notify(`已添加软件规则：${picked.name}`, 'success');
    } catch (err) {
      ui.notify(`添加失败：${errorMessage(err)}`, 'error');
    }
  };

  const handleAddManual = async (e: FormEvent) => {
    e.preventDefault();
    const val = manualValue.trim();
    if (!val) return;
    await api.addAppRule({
      enabled: true,
      label: manualLabel.trim() || val,
      matchType: manualMatch,
      matchValue: val,
      targetNodeId: manualTarget,
    });
    setManualValue('');
    setManualLabel('');
    setManualOpen(false);
    await onRefresh();
    ui.notify(`已添加规则：${val}`, 'success');
  };

  const handleUpdateRule = async (rule: AppRouteRule) => {
    await api.updateAppRule(rule);
    await onRefresh();
  };

  const handleDeleteRule = async (id: string) => {
    await api.deleteAppRule(id);
    await onRefresh();
  };

  const toggleConfigPreview = async () => {
    if (previewOpen) {
      setPreviewOpen(false);
      return;
    }
    const text = await api.getTunConfigPreview();
    setPreviewJson(text);
    setPreviewOpen(true);
  };

  return (
    <div className="view">
      <header className="view-header">
        <div>
          <h1>软件分流设置（TUN 虚拟网卡）</h1>
          <p>自动扫描本机已安装与运行中的软件，直接为每个软件选择不同出口 IP。</p>
        </div>
        <div className="header-actions">
          <button
            type="button"
            className="btn btn-sm"
            disabled={!testingAll && nodes.length === 0}
            onClick={() => void handleTestAllNodes()}
          >
            {testingAll ? <StopIcon size={13} /> : <ZapIcon size={13} />}
            {testingAll
              ? `停止测速 (${testProgress?.completed ?? 0}/${testProgress?.total ?? nodes.length})`
              : '全部测速'}
          </button>
          <button type="button" className="btn btn-sm" onClick={() => void toggleConfigPreview()}>
            <CodeIcon size={14} /> {previewOpen ? '收起配置' : '查看 TUN 配置'}
          </button>
          {coreStatus.tunRunning ? (
            <>
              <button
                type="button"
                className="btn btn-sm"
                disabled={tunBusy}
                onClick={() => void handleTunAction('reload')}
              >
                <ReloadIcon size={14} /> 重新应用规则
              </button>
              <button
                type="button"
                className="btn btn-sm btn-danger-ghost"
                disabled={tunBusy}
                onClick={() => void handleTunAction('stop')}
              >
                <PowerIcon size={14} /> 关闭软件分流
              </button>
            </>
          ) : (
            <button
              type="button"
              className="btn btn-primary"
              disabled={tunBusy || !coreStatus.singboxAvailable}
              onClick={() => void handleTunAction('start')}
            >
              {tunBusy ? <span className="spinner spinner-xs" /> : <PowerIcon size={14} />}
              开启软件分流 (TUN)
            </button>
          )}
        </div>
      </header>

      <div className="view-scroll">
        {/* TUN Status & Default Routing Card */}
        <section className="card">
          <div className="card-head">
            <div>
              <h2>虚拟网卡状态与默认出口</h2>
              <p className="card-sub">
                {hostPlatform === 'win32'
                  ? '首次开启会请求一次 Windows 管理员权限创建虚拟网卡 PrismXTUN，之后修改规则可免弹窗热重载，关闭应用自动清理。'
                  : hostPlatform === 'darwin'
                    ? '首次开启会请求 macOS 管理员授权创建虚拟网卡 utun，之后修改规则可免弹窗热重载，关闭应用自动清理。'
                    : '首次开启会请求 Linux 管理员权限创建虚拟网卡 prismx0，之后修改规则可免弹窗热重载，关闭应用自动清理。'}
              </p>
            </div>
            <span className={`chip ${coreStatus.tunRunning ? 'chip-ok' : ''}`}>
              <ShieldIcon size={12} />
              {coreStatus.tunRunning
                ? coreStatus.tunElevated
                  ? '已开启 · 提权守护中'
                  : '已开启'
                : '未开启'}
            </span>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 18, flexWrap: 'wrap' }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span style={{ fontSize: 12.5, color: 'var(--text-soft)' }}>未匹配规则的其余软件默认走：</span>
              <select
                className="select"
                value={tunSettings.defaultOutbound}
                onChange={(e) =>
                  void api.updateTunSettings({ defaultOutbound: e.target.value }).then(onRefresh)
                }
              >
                <option value={DIRECT_NODE_ID}>直连 (本机真实 IP)</option>
                {countryGroups.length > 0 ? (
                  <optgroup label="按国家自动最快">
                    {countryGroups.map((g) => (
                      <option key={g.code} value={makeCountryTargetId(g.code)}>
                        {formatCountryOption(g)}
                      </option>
                    ))}
                  </optgroup>
                ) : null}
                {nodes.length > 0 ? (
                  <optgroup label="指定单个节点">
                    {nodes.map((n) => (
                      <option key={n.id} value={n.id}>
                        {formatNodeOption(n, true)}
                      </option>
                    ))}
                  </optgroup>
                ) : null}
              </select>
            </label>

            <label className="toggle-switch">
              <input
                type="checkbox"
                checked={tunSettings.strictRoute}
                onChange={(e) =>
                  void api.updateTunSettings({ strictRoute: e.target.checked }).then(onRefresh)
                }
              />
              <span>严格路由 (Strict Route，防止少数软件绕过 TUN)</span>
            </label>

            <label className="toggle-switch">
              <input
                type="checkbox"
                checked={Boolean(tunSettings.ipv4OnlyDns)}
                onChange={(e) =>
                  void api.updateTunSettings({ ipv4OnlyDns: e.target.checked }).then(onRefresh)
                }
              />
              <span>仅 IPv4 DNS 解析（适合 IPv4 节点，防 AAAA 超时）</span>
            </label>

            <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span style={{ fontSize: 12.5, color: 'var(--text-soft)' }}>TUN 协议栈：</span>
              <select
                className="select"
                value={tunSettings.stack ?? 'gvisor'}
                onChange={(e) =>
                  void api
                    .updateTunSettings({ stack: e.target.value as TunStack })
                    .then(onRefresh)
                }
              >
                <option value="gvisor">gVisor（推荐 · 解决 Win11 卡顿/超时）</option>
                <option value="mixed">Mixed（混合）</option>
                <option value="system">System（系统栈）</option>
              </select>
            </label>

            <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span style={{ fontSize: 12.5, color: 'var(--text-soft)' }}>国家最快自动巡检：</span>
              <select
                className="select"
                value={String(tunSettings.autoHealthCheckMinutes ?? 5)}
                onChange={(e) =>
                  void api
                    .updateTunSettings({ autoHealthCheckMinutes: Number(e.target.value) })
                    .then(onRefresh)
                }
              >
                <option value="2">每 2 分钟</option>
                <option value="5">每 5 分钟（推荐）</option>
                <option value="10">每 10 分钟</option>
                <option value="30">每 30 分钟</option>
                <option value="0">关闭</option>
              </select>
            </label>
          </div>

          {sysProxy?.enabled ? (
            <div className="inline-alert warn" style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
              <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <AlertIcon size={14} />
                检测到 {osLabel} 系统代理已开启（{sysProxy.server || '已启用'}），这会导致遵循系统代理的软件优先走第三方代理、无法按进程分流。
              </span>
              <button
                type="button"
                className="btn btn-sm"
                disabled={proxyBusy}
                onClick={() => void handleDisableSystemProxy()}
              >
                {proxyBusy ? <span className="spinner spinner-xs" /> : null}
                一键临时关闭系统代理
              </button>
            </div>
          ) : sysProxy?.disabledByApp ? (
            <div className="inline-alert" style={{ justifyContent: 'space-between', flexWrap: 'wrap', background: 'var(--bg-subtle)', border: '1px solid var(--border)' }}>
              <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <ShieldIcon size={14} />
                已为你临时关闭原 {osLabel} 系统代理，关闭 TUN 或退出 PrismX 时将自动恢复。
              </span>
              <button
                type="button"
                className="btn btn-sm"
                disabled={proxyBusy}
                onClick={() => void handleRestoreSystemProxy()}
              >
                恢复原系统代理
              </button>
            </div>
          ) : null}

          {coreStatus.tunError ? (
            <div className="inline-alert error">
              <AlertIcon size={14} /> {coreStatus.tunError}
            </div>
          ) : null}
        </section>

        {/* Auto-Scanned Software Selector */}
        <section className="card">
          <div className="card-head" style={{ flexWrap: 'wrap' }}>
            <div>
              <h2>
                本机软件自动扫描
                {!appsLoading ? `（共 ${apps.length} 个，当前显示 ${filteredApps.length}）` : ''}
              </h2>
              <p className="card-sub">
                无需手动翻找目录，直接在下方软件右侧下拉框中为该软件分配独立节点或直连。
              </p>
            </div>
            <div className="header-actions">
              <button
                type="button"
                className="btn btn-sm"
                disabled={appsLoading}
                onClick={() => void loadScannedApps(true)}
              >
                {appsLoading ? <span className="spinner spinner-xs" /> : <ReloadIcon size={13} />}
                重新扫描
              </button>
              <button type="button" className="btn btn-sm" onClick={() => void handlePickExe()}>
                <FolderIcon size={13} /> {hostPlatform === 'win32' ? '选择本地 .exe' : '选择本地应用'}
              </button>
              <button type="button" className="btn btn-sm" onClick={() => setManualOpen(true)}>
                <KeyboardIcon size={13} /> 手动输入进程名
              </button>
            </div>
          </div>

          <div style={{ display: 'flex', gap: 10, marginBottom: 12, flexWrap: 'wrap', alignItems: 'center' }}>
            <div className="seg-tabs">
              {([
                { id: 'common', label: '常用软件' },
                { id: 'running', label: '正在运行' },
                { id: 'routed', label: `已配置 (${appRules.length})` },
                { id: 'all', label: '全部含系统' },
              ] as Array<{ id: AppFilterTab; label: string }>).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  className={`seg-tab${appFilter === tab.id ? ' is-active' : ''}`}
                  style={{ height: 26, fontSize: 12 }}
                  onClick={() => setAppFilter(tab.id)}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            <div style={{ position: 'relative', flex: 1, minWidth: 220 }}>
              <input
                className="input"
                style={{ width: '100%', paddingLeft: 30, height: 30 }}
                value={appQuery}
                onChange={(e) => setAppQuery(e.target.value)}
                placeholder="搜索软件名称、exe 进程名或路径…"
              />
              <span style={{ position: 'absolute', left: 9, top: 7, color: 'var(--text-dim)' }}>
                <SearchIcon size={14} />
              </span>
            </div>
          </div>

          {appsError ? (
            <div className="inline-alert error">
              <AlertIcon size={14} /> {appsError}
            </div>
          ) : null}

          {appsLoading && apps.length === 0 ? (
            <div className="empty-state">
              <span className="spinner" /> 正在自动扫描电脑已安装及运行中的软件…
            </div>
          ) : filteredApps.length === 0 ? (
            <div className="empty-state">
              {hostPlatform === 'win32'
                ? '没有匹配的软件，可切换筛选条件或点击「选择本地 .exe」。'
                : '没有匹配的软件，可切换筛选条件或点击「选择本地应用」。'}
            </div>
          ) : (
            <div className="app-list">
              {filteredApps.map((appItem) => {
                const rule = findRuleForApp(appItem);
                const selectedVal = rule ? rule.targetNodeId : UNSET_VALUE;
                return (
                  <div
                    key={appItem.path}
                    className={`app-row${rule ? ' is-routed' : ''}`}
                  >
                    <div className="app-row-info">
                      <div className="app-row-title">
                        <strong>{appItem.label}</strong>
                        <span className="chip chip-tiny mono">{appItem.name}</span>
                        {appItem.running ? <span className="chip chip-tiny chip-ok">运行中</span> : null}
                        {rule ? (
                          <span className="chip chip-tiny chip-accent">
                            已分流：{outboundLabel(nodes, rule.targetNodeId)}
                          </span>
                        ) : null}
                        {rule &&
                        rule.matchType === 'process_name' &&
                        (duplicateNameCounts.get(appItem.name.toLowerCase()) ?? 0) > 1 ? (
                          <span
                            className="chip chip-tiny chip-warn"
                            title="这个进程名在本机有多个可执行文件，按进程名匹配会把它们并到同一个出口；在右侧下拉里重新选一次出口，就会改成按完整路径匹配"
                          >
                            同名合并
                          </span>
                        ) : null}
                      </div>
                      <div className="app-row-path mono" title={appItem.path}>
                        {appItem.windowTitle ? `${appItem.windowTitle} · ${appItem.path}` : appItem.path}
                      </div>
                    </div>

                    <div className="app-row-ctrl">
                      <select
                        className="select"
                        disabled={savingPath === appItem.path}
                        value={selectedVal}
                        onChange={(e) => void handleAssignAppOutbound(appItem, e.target.value)}
                      >
                        <option value={UNSET_VALUE}>跟随默认出口 (不接管)</option>
                        <option value={DIRECT_NODE_ID}>强制直连 (Direct)</option>
                        <option value={BLOCK_NODE_ID}>拦截联网 (Block)</option>
                        {countryGroups.length > 0 ? (
                          <optgroup label="按国家自动最快">
                            {countryGroups.map((g) => (
                              <option key={g.code} value={makeCountryTargetId(g.code)}>
                                {formatCountryOption(g)}
                              </option>
                            ))}
                          </optgroup>
                        ) : null}
                        {nodes.length > 0 ? (
                          <optgroup label="指定单个节点">
                            {nodes.map((n) => (
                              <option key={n.id} value={n.id}>
                                走节点：{formatNodeOption(n)}
                              </option>
                            ))}
                          </optgroup>
                        ) : null}
                        {rule &&
                        rule.targetNodeId !== DIRECT_NODE_ID &&
                        rule.targetNodeId !== BLOCK_NODE_ID &&
                        !nodes.some((n) => n.id === rule.targetNodeId) ? (
                          <option value={rule.targetNodeId}>
                            {outboundLabel(nodes, rule.targetNodeId)}
                          </option>
                        ) : null}
                      </select>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Active App Rules Table */}
        {appRules.length > 0 ? (
          <section className="card">
            <div className="card-head">
              <div>
                <h2>已配置的分流规则（{appRules.length}）</h2>
                <p className="card-sub">可在此开关规则、直接测速对应出口延迟与真实 IP，或删除规则。</p>
              </div>
              <button
                type="button"
                className="btn btn-sm"
                disabled={Boolean(testingRuleId) || testingAll || nodes.length === 0}
                onClick={() => void handleTestConfiguredRules()}
              >
                {testingRuleId ? <span className="spinner spinner-xs" /> : <ZapIcon size={13} />}
                测速已配置规则
              </button>
            </div>
            <table className="data-table">
              <thead>
                <tr>
                  <th style={{ width: 60 }}>启用</th>
                  <th>软件名称</th>
                  <th>匹配方式</th>
                  <th>匹配值</th>
                  <th>目标出口</th>
                  <th>延迟 / 出口状态</th>
                  <th style={{ textAlign: 'right' }}>操作</th>
                </tr>
              </thead>
              <tbody>
                {appRules.map((rule) => {
                  const isDirectOrBlock =
                    rule.targetNodeId === DIRECT_NODE_ID || rule.targetNodeId === BLOCK_NODE_ID;
                  const resolved = isDirectOrBlock ? undefined : resolveTargetNode(nodes, rule.targetNodeId);
                  const tone = latencyTone(resolved?.latencyMs);
                  const toneClass =
                    tone === 'fast' || tone === 'ok'
                      ? 'chip-ok'
                      : tone === 'slow'
                        ? 'chip-warn'
                        : '';
                  return (
                  <tr key={rule.id}>
                    <td>
                      <input
                        type="checkbox"
                        checked={rule.enabled}
                        onChange={(e) =>
                          void handleUpdateRule({ ...rule, enabled: e.target.checked })
                        }
                      />
                    </td>
                    <td><strong>{rule.label}</strong></td>
                    <td>
                      <span className="chip chip-tiny">{MATCH_TYPE_LABELS[rule.matchType]}</span>
                    </td>
                    <td className="mono" style={{ fontSize: 11.5, color: 'var(--text-soft)' }}>
                      {rule.matchValue}
                    </td>
                    <td>
                      <select
                        className="select"
                        style={{ height: 28, minWidth: 165 }}
                        value={rule.targetNodeId}
                        onChange={(e) =>
                          void handleUpdateRule({ ...rule, targetNodeId: e.target.value })
                        }
                      >
                        <option value={DIRECT_NODE_ID}>直连 (Direct)</option>
                        <option value={BLOCK_NODE_ID}>拦截 (Block)</option>
                        {countryGroups.length > 0 ? (
                          <optgroup label="按国家自动最快">
                            {countryGroups.map((g) => (
                              <option key={g.code} value={makeCountryTargetId(g.code)}>
                                {formatCountryOption(g)}
                              </option>
                            ))}
                          </optgroup>
                        ) : null}
                        {nodes.length > 0 ? (
                          <optgroup label="指定单个节点">
                            {nodes.map((n) => (
                              <option key={n.id} value={n.id}>
                                {formatNodeOption(n)}
                              </option>
                            ))}
                          </optgroup>
                        ) : null}
                        {rule.targetNodeId !== DIRECT_NODE_ID &&
                        rule.targetNodeId !== BLOCK_NODE_ID &&
                        !nodes.some((n) => n.id === rule.targetNodeId) ? (
                          <option value={rule.targetNodeId}>
                            {outboundLabel(nodes, rule.targetNodeId)}
                          </option>
                        ) : null}
                      </select>
                    </td>
                    <td>
                      {rule.targetNodeId === DIRECT_NODE_ID ? (
                        <span className="chip chip-tiny">直连 · 本机 IP</span>
                      ) : rule.targetNodeId === BLOCK_NODE_ID ? (
                        <span className="chip chip-tiny chip-bad">已拦截</span>
                      ) : !resolved ? (
                        <span className="chip chip-tiny chip-bad">节点不存在</span>
                      ) : (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                            {resolved.testError ? (
                              <span className="chip chip-tiny chip-bad" title={resolved.testError}>
                                不可用 / 超时
                              </span>
                            ) : resolved.latencyMs ? (
                              <span className={`chip chip-tiny ${toneClass}`}>
                                {formatLatency(resolved.latencyMs)}
                              </span>
                            ) : (
                              <span className="chip chip-tiny">未测速</span>
                            )}
                            {resolved.exitIp ? (
                              <span className="mono" style={{ fontSize: 11, color: 'var(--text-soft)' }}>
                                {resolved.exitIp}
                              </span>
                            ) : null}
                          </div>
                          {extractCountryCode(rule.targetNodeId) ? (
                            <span style={{ fontSize: 11, color: 'var(--text-dim)' }}>
                              当前选用：{resolved.name}
                              {resolved.lastTestedAt ? ` · 更新于 ${formatRelative(resolved.lastTestedAt)}` : ''}
                            </span>
                          ) : resolved.lastTestedAt ? (
                            <span style={{ fontSize: 11, color: 'var(--text-dim)' }}>
                              更新于 {formatRelative(resolved.lastTestedAt)}
                            </span>
                          ) : null}
                        </div>
                      )}
                    </td>
                    <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                      {!isDirectOrBlock ? (
                        <button
                          type="button"
                          className="btn btn-xs"
                          style={{ marginRight: 6 }}
                          disabled={Boolean(testingRuleId) || testingAll}
                          title="测试当前规则目标节点的延迟与出口 IP"
                          onClick={() => void handleTestRule(rule)}
                        >
                          {testingRuleId === rule.id ? (
                            <span className="spinner spinner-xs" />
                          ) : (
                            <ZapIcon size={12} />
                          )}
                          测速
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="btn btn-xs btn-danger-ghost"
                        onClick={() => void handleDeleteRule(rule.id)}
                      >
                        <TrashIcon size={12} />
                      </button>
                    </td>
                  </tr>
                  );
                })}
              </tbody>
            </table>
          </section>
        ) : null}

        {previewOpen ? (
          <section className="card">
            <div className="card-head">
              <div>
                <h2>sing-box TUN 配置预览</h2>
              </div>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void copyText(previewJson).then(() => ui.notify('配置已复制', 'success'))}
              >
                <CopyIcon size={13} /> 复制 JSON
              </button>
            </div>
            <pre className="log-box" style={{ maxHeight: 320, margin: 0 }}>{previewJson}</pre>
          </section>
        ) : null}
      </div>

      {/* Manual Process Modal */}
      {manualOpen ? (
        <Modal id="manual-rule-modal" title="手动添加进程规则" size="md" onClose={() => setManualOpen(false)}>
          <form onSubmit={handleAddManual} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <label className="field">
              <span>匹配方式</span>
              <select
                className="select"
                value={manualMatch}
                onChange={(e) => setManualMatch(e.target.value as 'process_name' | 'process_path')}
              >
                <option value="process_name">
                  {hostPlatform === 'win32'
                    ? '进程名（如 Telegram.exe、chrome.exe）'
                    : '进程名（如 Telegram、firefox）'}
                </option>
                <option value="process_path">
                  {hostPlatform === 'win32'
                    ? '完整路径（如 C:\\Program Files\\...\\app.exe）'
                    : hostPlatform === 'darwin'
                      ? '完整路径（如 /Applications/Telegram.app/Contents/MacOS/Telegram）'
                      : '完整路径（如 /usr/bin/firefox）'}
                </option>
              </select>
            </label>
            <label className="field">
              <span>{manualMatch === 'process_name' ? '进程文件名' : '可执行文件完整路径'}</span>
              <input
                className="input"
                value={manualValue}
                onChange={(e) => setManualValue(e.target.value)}
                placeholder={
                  manualMatch === 'process_name'
                    ? hostPlatform === 'win32'
                      ? 'Telegram.exe'
                      : 'Telegram'
                    : hostPlatform === 'win32'
                      ? 'C:\\path\\to\\app.exe'
                      : hostPlatform === 'darwin'
                        ? '/Applications/Telegram.app/Contents/MacOS/Telegram'
                        : '/usr/bin/firefox'
                }
                required
              />
            </label>
            <label className="field">
              <span>备注名称（可选）</span>
              <input
                className="input"
                value={manualLabel}
                onChange={(e) => setManualLabel(e.target.value)}
                placeholder="例如 Telegram"
              />
            </label>
            <label className="field">
              <span>目标出口</span>
              <select
                className="select"
                value={manualTarget}
                onChange={(e) => setManualTarget(e.target.value)}
              >
                <option value={DIRECT_NODE_ID}>直连 (Direct)</option>
                <option value={BLOCK_NODE_ID}>拦截 (Block)</option>
                {nodes.map((n) => (
                  <option key={n.id} value={n.id}>{n.name}</option>
                ))}
              </select>
            </label>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 4 }}>
              <button type="button" className="btn" onClick={() => setManualOpen(false)}>取消</button>
              <button type="submit" className="btn btn-primary">保存规则</button>
            </div>
          </form>
        </Modal>
      ) : null}
    </div>
  );
}
