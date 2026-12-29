import { memo, useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { FormEvent, ReactNode } from 'react';

import {
  extractCountryCode,
  getCountryInfoByCode,
  groupNodesByCountry,
  makeCountryTargetId,
  rankNodesByQuality,
} from '../../shared/countryGroups';
import type { CountryGroup } from '../../shared/countryGroups';
import type {
  AppRouteRule,
  AppStateSnapshot,
  BatchTestProgress,
  EnvProxyEntry,
  InstalledAppInfo,
  ProxyNode,
  SystemProxyStatus,
  TrafficSnapshot,
  TunCountryGroupStatus,
  TunDiagnostics,
  TunStack,
  VirtualAdapterInfo,
} from '../../shared/types';
import { api, BLOCK_NODE_ID, DIRECT_NODE_ID } from '../lib/api';
import { copyText } from '../lib/clipboard';
import { usePageVisible } from '../lib/usePageVisible';
import {
  PROTOCOL_LABELS,
  errorMessage,
  formatBytes,
  formatLatency,
  formatRelative,
  formatSpeed,
  latencyTone,
  matchTypeLabel,
  truncate,
} from '../lib/format';
import { useI18n } from '../lib/i18n';
import {
  AlertIcon,
  CheckIcon,
  ChevronDownIcon,
  CodeIcon,
  CopyIcon,
  FolderIcon,
  ImportIcon,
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
import { ConfirmButton } from './ConfirmButton';
import { Modal } from './Modal';

export interface AppRoutingViewProps {
  snapshot: AppStateSnapshot;
  onRefresh: () => Promise<void>;
}

type AppFilterTab = 'common' | 'running' | 'routed' | 'all';

const UNSET_VALUE = '__unset__';

/** The connections table is intentionally capped; the rest is summarized below it. */
const CONNECTION_LIST_LIMIT = 40;

/**
 * Live traffic is published through a tiny external store instead of React state
 * on `AppRoutingView`, so the 1.5s poll only re-renders the memoized panel and the
 * per-rule traffic lines — never the app list, table rows or header.
 */
let liveTrafficSnapshot: TrafficSnapshot | null = null;
const liveTrafficListeners = new Set<() => void>();

function publishTraffic(next: TrafficSnapshot): void {
  liveTrafficSnapshot = next;
  for (const listener of liveTrafficListeners) listener();
}

function subscribeTraffic(listener: () => void): () => void {
  liveTrafficListeners.add(listener);
  return () => {
    liveTrafficListeners.delete(listener);
  };
}

function getTrafficSnapshot(): TrafficSnapshot | null {
  return liveTrafficSnapshot;
}

function useLiveTrafficSnapshot(): TrafficSnapshot | null {
  return useSyncExternalStore(subscribeTraffic, getTrafficSnapshot, getTrafficSnapshot);
}

type Translate = (zh: string, en: string) => string;
type CountryName = (code: string, fallbackZh: string) => string;

function describeOutbound(
  outbound: string,
  nodeById: Map<string, ProxyNode>,
  countryGroupsByCode: Map<string, CountryGroup>,
  t: Translate,
  countryName: CountryName,
  fallback?: string,
): string {
  if (outbound === 'direct') return t('直连', 'Direct');
  if (outbound === 'block' || outbound === 'reject') return t('拦截', 'Block');
  const countryCode = extractCountryCode(outbound);
  if (countryCode) {
    const group = countryGroupsByCode.get(countryCode);
    return group ? `${group.flag} ${countryName(group.code, group.name)}` : countryCode;
  }
  const nodeId = outbound.replace(/^out-/, '');
  return nodeById.get(nodeId)?.name ?? fallback ?? outbound;
}

interface LiveTrafficPanelProps {
  tunRunning: boolean;
  browserCoreRunning: boolean;
  nodeById: Map<string, ProxyNode>;
  countryGroupsByCode: Map<string, CountryGroup>;
  pollIntervalMs?: number;
}

/** Isolated visibility-aware traffic poller: pauses completely when hidden in tray. */
const LiveTrafficPanel = memo(function LiveTrafficPanel({
  tunRunning,
  browserCoreRunning,
  nodeById,
  countryGroupsByCode,
  pollIntervalMs = 2000,
}: LiveTrafficPanelProps) {
  const ui = useUi();
  const { t, lang, countryName } = useI18n();
  const pageVisible = usePageVisible();
  const traffic = useLiveTrafficSnapshot();
  const [paused, setPaused] = useState(false);
  const [sourceFilter, setSourceFilter] = useState<'all' | 'tun' | 'browser'>('all');
  const [query, setQuery] = useState('');

  const refreshNow = useCallback(async () => {
    try {
      publishTraffic(await api.getTrafficSnapshot());
    } catch {
      // Polling failures are transient (core restarting); keep the last snapshot.
    }
  }, []);

  useEffect(() => {
    if (paused || !pageVisible || (!tunRunning && !browserCoreRunning)) return;
    void refreshNow();
    const timer = window.setInterval(() => {
      void refreshNow();
    }, pollIntervalMs);
    return () => window.clearInterval(timer);
  }, [paused, pageVisible, tunRunning, browserCoreRunning, pollIntervalMs, refreshNow]);

  const filteredConnections = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (traffic?.connections ?? []).filter((conn) => {
      if (sourceFilter !== 'all' && conn.source !== sourceFilter) return false;
      if (!q) return true;
      return (
        conn.processName.toLowerCase().includes(q) ||
        conn.processPath.toLowerCase().includes(q) ||
        conn.host.toLowerCase().includes(q) ||
        conn.destination.toLowerCase().includes(q) ||
        conn.outbound.toLowerCase().includes(q) ||
        conn.outboundLabel.toLowerCase().includes(q)
      );
    });
  }, [traffic, sourceFilter, query]);

  const handleCloseAllConnections = async (source: 'tun' | 'browser') => {
    try {
      await api.closeTrafficConnection(source);
      await refreshNow();
      ui.notify(
        source === 'tun'
          ? t('已断开全部 TUN 连接', 'Closed all TUN connections')
          : t('已断开全部浏览器连接', 'Closed all browser connections'),
        'success',
      );
    } catch (err) {
      ui.notify(t(`断开连接失败：${errorMessage(err)}`, `Failed to close connections: ${errorMessage(err)}`), 'error');
    }
  };

  const handleCloseConnection = async (source: 'tun' | 'browser', id: string) => {
    try {
      await api.closeTrafficConnection(source, id);
      await refreshNow();
    } catch (err) {
      ui.notify(t(`断开连接失败：${errorMessage(err)}`, `Failed to close connection: ${errorMessage(err)}`), 'error');
    }
  };

  const visibleConnections = filteredConnections.slice(0, CONNECTION_LIST_LIMIT);

  return (
    <section className="card">
      <div className="card-head" style={{ flexWrap: 'wrap' }}>
        <div>
          <h2>{t('实时流量与活跃连接（Clash API）', 'Live Traffic & Active Connections (Clash API)')}</h2>
          <p className="card-sub">
            {traffic
              ? t(
                  `每 ${(pollIntervalMs / 1000).toFixed(pollIntervalMs % 1000 === 0 ? 0 : 1)} 秒自动刷新 · 最近更新 ${formatRelative(traffic.updatedAt, lang)}`,
                  `Auto-refreshes every ${(pollIntervalMs / 1000).toFixed(pollIntervalMs % 1000 === 0 ? 0 : 1)}s · last update ${formatRelative(traffic.updatedAt, lang)}`,
                )
              : tunRunning || browserCoreRunning
                ? t('正在读取内核流量数据…', 'Reading core traffic data…')
                : t('TUN 或浏览器内核未运行，开启后自动开始监控。', 'TUN and browser cores are stopped. Monitoring starts automatically once one is running.')}
          </p>
        </div>
        <div className="header-actions">
          <button type="button" className="btn btn-sm" onClick={() => setPaused((prev) => !prev)}>
            {paused ? t('恢复监控', 'Resume') : t('暂停监控', 'Pause')}
          </button>
          <button type="button" className="btn btn-sm" onClick={() => void refreshNow()}>
            <ReloadIcon size={13} /> {t('立即刷新', 'Refresh Now')}
          </button>
          {tunRunning ? (
            <button
              type="button"
              className="btn btn-sm btn-danger-ghost"
              onClick={() => void handleCloseAllConnections('tun')}
            >
              <StopIcon size={13} /> {t('断开全部 TUN 连接', 'Close All TUN Connections')}
            </button>
          ) : null}
          {browserCoreRunning ? (
            <button
              type="button"
              className="btn btn-sm btn-danger-ghost"
              onClick={() => void handleCloseAllConnections('browser')}
            >
              <StopIcon size={13} /> {t('断开浏览器连接', 'Close Browser Connections')}
            </button>
          ) : null}
        </div>
      </div>

      <div className="traffic-summary-grid">
        <div className="traffic-summary-card">
          <div className="traffic-summary-head">
            <span>{t('TUN 软件内核', 'TUN App Core')}</span>
            <span className={`chip chip-tiny ${tunRunning ? 'chip-ok' : ''}`}>
              {tunRunning ? t('运行中', 'Running') : t('未运行', 'Stopped')}
            </span>
          </div>
          <div className="traffic-speed-row">
            <span className="speed-up">↑ {formatSpeed(traffic?.tun.upSpeedBps)}</span>
            <span className="speed-down">↓ {formatSpeed(traffic?.tun.downSpeedBps)}</span>
            <span style={{ color: 'var(--text-dim)' }}>
              {t('活跃', 'Active')} {traffic?.tun.activeCount ?? 0}
            </span>
          </div>
          <div style={{ fontSize: 11.5, color: 'var(--text-dim)' }}>
            {t('累计', 'Total')} ↑ {formatBytes(traffic?.tun.uploadTotal)} · ↓ {formatBytes(traffic?.tun.downloadTotal)}
          </div>
        </div>

        <div className="traffic-summary-card">
          <div className="traffic-summary-head">
            <span>{t('浏览器多路内核', 'Browser Multi-Route Core')}</span>
            <span className={`chip chip-tiny ${browserCoreRunning ? 'chip-ok' : ''}`}>
              {browserCoreRunning ? t('运行中', 'Running') : t('未运行', 'Stopped')}
            </span>
          </div>
          <div className="traffic-speed-row">
            <span className="speed-up">↑ {formatSpeed(traffic?.browser.upSpeedBps)}</span>
            <span className="speed-down">↓ {formatSpeed(traffic?.browser.downSpeedBps)}</span>
            <span style={{ color: 'var(--text-dim)' }}>
              {t('活跃', 'Active')} {traffic?.browser.activeCount ?? 0}
            </span>
          </div>
          <div style={{ fontSize: 11.5, color: 'var(--text-dim)' }}>
            {t('累计', 'Total')} ↑ {formatBytes(traffic?.browser.uploadTotal)} · ↓ {formatBytes(traffic?.browser.downloadTotal)}
          </div>
        </div>
      </div>

      <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', marginBottom: 12 }}>
        <div className="seg-tabs">
          {([
            { id: 'all', label: t('全部', 'All') },
            { id: 'tun', label: t('TUN 软件', 'TUN Apps') },
            { id: 'browser', label: t('浏览器', 'Browser') },
          ] as Array<{ id: 'all' | 'tun' | 'browser'; label: string }>).map((tab) => (
            <button
              key={tab.id}
              type="button"
              className={`seg-tab${sourceFilter === tab.id ? ' is-active' : ''}`}
              style={{ height: 26, fontSize: 12 }}
              onClick={() => setSourceFilter(tab.id)}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div style={{ position: 'relative', flex: 1, minWidth: 220 }}>
          <input
            className="input"
            style={{ width: '100%', paddingLeft: 30, height: 30 }}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('过滤进程名、域名或出站…', 'Filter by process, host or outbound…')}
          />
          <span style={{ position: 'absolute', left: 9, top: 7, color: 'var(--text-dim)' }}>
            <SearchIcon size={14} />
          </span>
        </div>
      </div>

      {visibleConnections.length > 0 ? (
        <>
          <div className="table-scroll connections-scroll">
            <table className="data-table connections-table">
              <thead>
                <tr>
                  <th style={{ width: 64 }}>{t('来源', 'Source')}</th>
                  <th>{t('进程', 'Process')}</th>
                  <th>{t('目标地址', 'Destination')}</th>
                  <th>{t('实际命中出站', 'Actual Outbound')}</th>
                  <th>{t('命中规则', 'Matched Rule')}</th>
                  <th>{t('实时速率', 'Live Speed')}</th>
                  <th>{t('累计', 'Total')}</th>
                  <th style={{ textAlign: 'right' }}>{t('操作', 'Actions')}</th>
                </tr>
              </thead>
              <tbody>
                {visibleConnections.map((conn) => (
                  <tr key={`${conn.source}-${conn.id}`}>
                    <td>
                      <span className={`chip chip-tiny ${conn.source === 'tun' ? 'chip-accent' : ''}`}>
                        {conn.source === 'tun' ? 'TUN' : t('浏览器', 'Browser')}
                      </span>
                    </td>
                    <td style={{ maxWidth: 180 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <span
                          className="mono"
                          style={{ fontSize: 11.5 }}
                          title={conn.processPath || conn.processName}
                        >
                          {conn.processName ? truncate(conn.processName, 26) : '—'}
                        </span>
                        {conn.unknownProcessFakeip ? (
                          <span
                            className="chip chip-tiny chip-warn"
                            title={t(
                              'Windows 瞬时未查到进程，已按防漏策略处理',
                              'Windows could not resolve the process at that instant; handled by the anti-leak policy.',
                            )}
                          >
                            {t('未知进程 · FakeIP', 'Unknown process · FakeIP')}
                          </span>
                        ) : null}
                      </div>
                    </td>
                    <td style={{ maxWidth: 240 }}>
                      <span title={conn.destination || conn.host}>{truncate(conn.host || '—', 38)}</span>
                    </td>
                    <td>
                      <span
                        className={`outbound-pill ${
                          conn.outbound === 'direct'
                            ? ''
                            : conn.outbound === 'block' || conn.outbound === 'reject'
                              ? 'is-block'
                              : 'is-proxy'
                        }`}
                      >
                        {describeOutbound(
                          conn.outbound,
                          nodeById,
                          countryGroupsByCode,
                          t,
                          countryName,
                          conn.outboundLabel,
                        )}
                      </span>
                    </td>
                    <td style={{ maxWidth: 160, color: 'var(--text-soft)' }}>
                      {conn.rule ? truncate(conn.rule, 22) : '—'}
                    </td>
                    <td style={{ whiteSpace: 'nowrap' }}>
                      <span className="speed-up">↑ {formatSpeed(conn.upSpeedBps)}</span>{' '}
                      <span className="speed-down">↓ {formatSpeed(conn.downSpeedBps)}</span>
                    </td>
                    <td className="mono" style={{ whiteSpace: 'nowrap' }}>
                      {formatBytes(conn.upload + conn.download)}
                    </td>
                    <td style={{ textAlign: 'right' }}>
                      <button
                        type="button"
                        className="btn btn-xs btn-danger-ghost"
                        onClick={() => void handleCloseConnection(conn.source, conn.id)}
                      >
                        {t('断开', 'Close')}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {filteredConnections.length > CONNECTION_LIST_LIMIT ? (
            <div style={{ marginTop: 6, fontSize: 11.5, color: 'var(--text-dim)' }}>
              {t(
                `显示前 ${CONNECTION_LIST_LIMIT} / 共 ${filteredConnections.length} 条`,
                `Showing first ${CONNECTION_LIST_LIMIT} of ${filteredConnections.length}`,
              )}
            </div>
          ) : null}
        </>
      ) : (
        <div className="empty-state">
          {tunRunning || browserCoreRunning
            ? t('当前没有匹配的活跃连接。', 'No matching active connections right now.')
            : t('开启 TUN 或浏览器内核后，这里会显示实时连接与流量。', 'Start TUN or the browser core to see live connections and traffic here.')}
        </div>
      )}
    </section>
  );
});

interface RuleTrafficLineProps {
  ruleId: string;
  targetNodeId: string;
  nodeById: Map<string, ProxyNode>;
  countryGroupsByCode: Map<string, CountryGroup>;
}

/** Per-rule live counters, subscribed directly to the traffic store. */
const RuleTrafficLine = memo(function RuleTrafficLine({
  ruleId,
  targetNodeId,
  nodeById,
  countryGroupsByCode,
}: RuleTrafficLineProps) {
  const { t, countryName } = useI18n();
  const traffic = useLiveTrafficSnapshot();
  const ruleTraffic = traffic?.byRuleId[ruleId];
  if (
    !ruleTraffic ||
    (ruleTraffic.activeCount <= 0 &&
      ruleTraffic.uploadTotal <= 0 &&
      ruleTraffic.downloadTotal <= 0)
  ) {
    return null;
  }
  return (
    <div className="rule-traffic-line">
      <span className="speed-up">↑ {formatSpeed(ruleTraffic.upSpeedBps)}</span>
      <span className="speed-down">↓ {formatSpeed(ruleTraffic.downSpeedBps)}</span>
      <span style={{ color: 'var(--text-dim)' }}>
        {t('活跃', 'Active')} {ruleTraffic.activeCount}
      </span>
      {ruleTraffic.actualOutbounds.map((out) => (
        <span key={out} className="chip chip-tiny">
          {describeOutbound(out, nodeById, countryGroupsByCode, t, countryName)}
        </span>
      ))}
      {targetNodeId !== DIRECT_NODE_ID &&
      targetNodeId !== BLOCK_NODE_ID &&
      ruleTraffic.actualOutbounds.includes('direct') ? (
        <span className="chip chip-tiny chip-warn">{t('发现直连流量', 'Direct traffic detected')}</span>
      ) : null}
    </div>
  );
});


export default function AppRoutingView({ snapshot, onRefresh }: AppRoutingViewProps) {
  const ui = useUi();
  const { t, lang, countryName } = useI18n();
  const pageVisible = usePageVisible();
  const isLiteMode = snapshot.performanceInfo?.effectiveMode === 'lite';
  const { nodes, appRules, tunSettings, coreStatus } = snapshot;
  const hostPlatform = api.platform ?? 'win32';
  const osLabel = hostPlatform === 'darwin' ? 'macOS' : hostPlatform === 'linux' ? 'Linux' : 'Windows';

  const [tunBusy, setTunBusy] = useState(false);
  const [diagnostics, setDiagnostics] = useState<TunDiagnostics | null>(null);
  const [diagBusy, setDiagBusy] = useState(false);
  const [stackFixBusy, setStackFixBusy] = useState(false);
  const [groupSelectBusy, setGroupSelectBusy] = useState<string | null>(null);
  const [groupRetestBusy, setGroupRetestBusy] = useState<string | null>(null);
  const countryGroups = useMemo(() => groupNodesByCountry(nodes), [nodes]);

  // Pre-index nodes and country groups once so rendering a row never re-runs the
  // country regex sweep or does a linear lookup over every node.
  const { nodeById, countryGroupsByCode } = useMemo(() => {
    const byId = new Map<string, ProxyNode>();
    for (const node of nodes) byId.set(node.id, node);
    const byCode = new Map<string, CountryGroup>();
    for (const group of countryGroups) byCode.set(group.code, group);
    return { nodeById: byId, countryGroupsByCode: byCode };
  }, [nodes, countryGroups]);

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
  const [manualBypassCn, setManualBypassCn] = useState(false);

  // One shared searchable outbound picker for both the app list and the rules table.
  const [pickerTarget, setPickerTarget] = useState<
    { kind: 'app'; app: InstalledAppInfo } | { kind: 'rule'; rule: AppRouteRule } | null
  >(null);
  const [pickerQuery, setPickerQuery] = useState('');

  // TUN config preview
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewJson, setPreviewJson] = useState('');

  // Windows system proxy conflict detection
  const [sysProxy, setSysProxy] = useState<SystemProxyStatus | null>(null);
  const [proxyBusy, setProxyBusy] = useState(false);
  const [envBusy, setEnvBusy] = useState(false);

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

  const refreshDiagnostics = useCallback(async (showSpinner = false) => {
    if (showSpinner) setDiagBusy(true);
    try {
      setDiagnostics(await api.getTunDiagnostics());
    } catch {
      // Diagnostics are best-effort: an older main process or a restarting core
      // must never break the routing page.
    } finally {
      if (showSpinner) setDiagBusy(false);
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
    void refreshDiagnostics();
    return api.onTestProgress((progress) => {
      setTestProgress(progress);
      setTestingAll(progress.running);
    });
  }, [loadScannedApps, refreshSystemProxy, refreshDiagnostics]);

  // Poll system proxy status while TUN is running and the window is visible.
  // Pauses completely while hidden in the tray so we never spawn reg.exe idle.
  useEffect(() => {
    if (!coreStatus.tunRunning || !pageVisible) return;
    const timer = window.setInterval(() => {
      void refreshSystemProxy();
    }, 60000);
    return () => window.clearInterval(timer);
  }, [coreStatus.tunRunning, pageVisible, refreshSystemProxy]);

  // Environment self-check: poll every 30s (45s in lite mode) only while TUN is on
  // AND the window is visible — zero `tasklist.exe` spawns while hidden in tray.
  useEffect(() => {
    if (!coreStatus.tunRunning || !pageVisible) return;
    const timer = window.setInterval(() => {
      void refreshDiagnostics();
    }, isLiteMode ? 45000 : 30000);
    return () => window.clearInterval(timer);
  }, [coreStatus.tunRunning, pageVisible, isLiteMode, refreshDiagnostics]);

  // Refresh immediately when the window regains focus, regardless of TUN state.
  useEffect(() => {
    const onFocus = () => {
      void refreshSystemProxy();
      void refreshDiagnostics();
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [refreshSystemProxy, refreshDiagnostics]);

  /** Pre-index rules by path and by process name; first match wins, matching the old `find` order. */
  const { pathRules, nameRules } = useMemo(() => {
    const byPath = new Map<string, AppRouteRule>();
    const byName = new Map<string, AppRouteRule>();
    for (const rule of appRules) {
      const key = rule.matchValue.trim().toLowerCase();
      if (rule.matchType === 'process_path') {
        if (!byPath.has(key)) byPath.set(key, rule);
      } else if (!byName.has(key)) {
        byName.set(key, rule);
      }
    }
    return { pathRules: byPath, nameRules: byName };
  }, [appRules]);

  /**
   * A scanned app can be covered by either a precise rule (this exact executable
   * path) or a broad one (any process with this exe name). Path rules always win
   * in the generated sing-box config, so they must win here too — otherwise two
   * installs of the same app (e.g. `Antigravity.exe` under two user profiles)
   * would both report the first install's rule and look "stuck" on one node.
   */
  const findRuleForApp = useCallback(
    (appItem: InstalledAppInfo): AppRouteRule | undefined => {
      const exact = pathRules.get(appItem.path.trim().toLowerCase());
      if (exact) return exact;
      return nameRules.get(appItem.name.trim().toLowerCase());
    },
    [pathRules, nameRules],
  );

  /** Resolve a rule's target id without scanning every node for country codes. */
  const resolveRuleTarget = useCallback(
    (targetId: string): ProxyNode | undefined => {
      if (targetId === DIRECT_NODE_ID || targetId === BLOCK_NODE_ID) return undefined;
      const countryCode = extractCountryCode(targetId);
      if (countryCode) return countryGroupsByCode.get(countryCode)?.fastestNode ?? undefined;
      return nodeById.get(targetId);
    },
    [countryGroupsByCode, nodeById],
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
          action === 'start'
            ? t('TUN 软件分流已开启', 'TUN per-app routing started')
            : action === 'stop'
              ? t('TUN 已关闭', 'TUN stopped')
              : t('TUN 规则已重新加载', 'TUN rules reloaded'),
          'success',
        );
      }
    } catch (err) {
      ui.notify(t(`TUN 操作失败：${errorMessage(err)}`, `TUN operation failed: ${errorMessage(err)}`), 'error');
    } finally {
      setTunBusy(false);
      // Start/stop/reload changes the diagnostics surface; refresh right away.
      void refreshDiagnostics();
    }
  };

  const handleRestoreRecommendedTun = async () => {
    if (stackFixBusy) return;
    setStackFixBusy(true);
    try {
      await api.updateTunSettings({
        stack: 'gvisor',
        stackUserChosen: true,
        mtu: 1500,
        dnsMode: 'fakeip',
      });
      await onRefresh();
      void refreshDiagnostics();
      ui.notify(
        t(
          '已恢复推荐配置：gVisor + MTU 1500 + FakeIP',
          'Restored recommended settings: gVisor + MTU 1500 + FakeIP',
        ),
        'success',
      );
    } catch (err) {
      ui.notify(
        t(`恢复推荐配置失败：${errorMessage(err)}`, `Failed to restore recommended settings: ${errorMessage(err)}`),
        'error',
      );
    } finally {
      setStackFixBusy(false);
    }
  };

  const groupTargetLabel = (group: TunCountryGroupStatus, tag: string): string => {
    if (!tag) return t('未知节点', 'Unknown node');
    if (tag === group.urltestTag) {
      return t(`自动优选 (${group.urltestTag})`, `Auto (${group.urltestTag})`);
    }
    const member = group.members.find((item) => item.tag === tag);
    return member ? `${member.name} · ${member.protocol}` : tag;
  };

  const groupMemberDelayLabel = (member: TunCountryGroupStatus['members'][number]): string => {
    if (member.probeFailed) {
      return t('超时', 'Timeout');
    }
    if (typeof member.delayMs === 'number' && member.delayMs > 0) {
      return t(`实时 ${formatLatency(member.delayMs, lang)}`, `live ${formatLatency(member.delayMs, lang)}`);
    }
    if (typeof member.testedLatencyMs === 'number' && member.testedLatencyMs > 0) {
      return t(
        `上次 ${formatLatency(member.testedLatencyMs, lang)}`,
        `last ${formatLatency(member.testedLatencyMs, lang)}`,
      );
    }
    return t('未测速', 'Untested');
  };

  const toggleGroupBusy = Boolean(groupSelectBusy || groupRetestBusy);

  const handleSelectGroupNode = async (group: TunCountryGroupStatus, nextTag: string) => {
    if (toggleGroupBusy) return;
    setGroupSelectBusy(group.groupTag);
    try {
      const result = await api.selectTunGroupNode(group.groupTag, nextTag, {
        dropStaleConnections: true,
      });
      await refreshDiagnostics();
      if (!result.ok) {
        ui.notify(
          t(`切换 ${group.groupTag} 失败，请稍后重试`, `Failed to switch ${group.groupTag}; try again`),
          'error',
        );
        return;
      }
      const info = getCountryInfoByCode(group.code.toUpperCase());
      ui.notify(
        t(
          `已将 ${info.flag} ${countryName(info.code, info.name)} (${group.groupTag}) 切换到「${groupTargetLabel(
            group,
            nextTag,
          )}」，并断开 ${result.closedConnections} 条旧连接`,
          `Switched ${info.flag} ${countryName(info.code, info.name)} (${group.groupTag}) to "${groupTargetLabel(
            group,
            nextTag,
          )}" and closed ${result.closedConnections} stale connection(s)`,
        ),
        'success',
      );
    } catch (err) {
      ui.notify(
        t(`切换自动组节点失败：${errorMessage(err)}`, `Failed to switch auto-group node: ${errorMessage(err)}`),
        'error',
      );
    } finally {
      setGroupSelectBusy(null);
    }
  };

  const handleRetestGroup = async (group: TunCountryGroupStatus) => {
    if (toggleGroupBusy) return;
    setGroupRetestBusy(group.groupTag);
    try {
      const result = await api.retestTunGroupAndDropStale(group.groupTag);
      await refreshDiagnostics();
      if (!result.ok) {
        ui.notify(
          t(`重测 ${group.groupTag} 失败，请稍后重试`, `Failed to retest ${group.groupTag}; try again`),
          'error',
        );
        return;
      }
      const activeMember = group.members.find((member) => member.tag === result.activeNodeTag);
      const activeName = activeMember?.name ?? result.activeNodeTag ?? t('未知节点', 'Unknown node');
      const info = getCountryInfoByCode(group.code.toUpperCase());
      ui.notify(
        t(
          `已重测 ${info.flag} ${countryName(info.code, info.name)} (${group.groupTag})：当前活跃节点 ${activeName}（${formatLatency(
            result.activeDelayMs,
            lang,
          )}），已清理 ${result.closedConnections} 条旧慢代理连接（直连与其他正常连接不受影响）。`,
          `Retested ${info.flag} ${countryName(info.code, info.name)} (${group.groupTag}): active node ${activeName} (${formatLatency(
            result.activeDelayMs,
            lang,
          )}), dropped ${result.closedConnections} stale proxied connection(s) (direct and healthy connections untouched).`,
        ),
        'success',
      );
    } catch (err) {
      ui.notify(
        t(
          `重测并清理旧慢连接失败：${errorMessage(err)}`,
          `Failed to retest and drop stale connections: ${errorMessage(err)}`,
        ),
        'error',
      );
    } finally {
      setGroupRetestBusy(null);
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
      ui.notify(
        t(
          `节点测速完成：${okCount}/${updated.length} 个可用`,
          `Node test complete: ${okCount}/${updated.length} available`,
        ),
        okCount > 0 ? 'success' : 'error',
      );
    } catch (err) {
      ui.notify(t(`测速失败：${errorMessage(err)}`, `Speed test failed: ${errorMessage(err)}`), 'error');
    } finally {
      setTestingAll(false);
      void refreshDiagnostics();
    }
  };

  const testTargetOnce = async (targetNodeId: string): Promise<{ text: string; bad: boolean }> => {
    if (targetNodeId === DIRECT_NODE_ID || targetNodeId === BLOCK_NODE_ID) {
      return { text: '', bad: false };
    }
    const countryCode = extractCountryCode(targetNodeId);
    if (countryCode) {
      const matching = countryGroupsByCode.get(countryCode)?.nodes ?? [];
      if (matching.length === 0) {
        return { text: t('该国家暂无可用节点', 'No available nodes in this country'), bad: true };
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
        return {
          text: t(
            `${countryCode} 测试了 ${testedList.length} 个节点，全部超时/不可用`,
            `${countryCode}: tested ${testedList.length} node(s), all timed out/unavailable`,
          ),
          bad: true,
        };
      }
      const ipPart = best.exitIp ? t(` · 出口 ${best.exitIp}`, ` · exit ${best.exitIp}`) : '';
      return { text: `${best.name} (${formatLatency(best.latencyMs, lang)}${ipPart})`, bad: false };
    }

    let updated = await api.testNode(targetNodeId);
    if (updated && !updated.testError && !updated.exitIp) {
      updated = (await api.lookupNodeExitIp(updated.id).catch(() => updated)) ?? updated;
    }
    await onRefresh();
    if (!updated) return { text: t('未找到目标节点', 'Target node not found'), bad: true };
    if (updated.testError) {
      return {
        text: t(`${updated.name} 不可用：${updated.testError}`, `${updated.name} unavailable: ${updated.testError}`),
        bad: true,
      };
    }
    const ipPart = updated.exitIp ? t(` · 出口 ${updated.exitIp}`, ` · exit ${updated.exitIp}`) : '';
    return { text: `${updated.name} (${formatLatency(updated.latencyMs, lang)}${ipPart})`, bad: false };
  };

  const handleTestRule = async (rule: AppRouteRule) => {
    if (testingRuleId || testingAll) return;
    if (rule.targetNodeId === DIRECT_NODE_ID || rule.targetNodeId === BLOCK_NODE_ID) return;
    setTestingRuleId(rule.id);
    try {
      const summary = await testTargetOnce(rule.targetNodeId);
      ui.notify(
        t(`「${rule.label}」${summary.text}`, `"${rule.label}" ${summary.text}`),
        summary.bad ? 'error' : 'success',
      );
    } catch (err) {
      ui.notify(
        t(`「${rule.label}」测速失败：${errorMessage(err)}`, `"${rule.label}" speed test failed: ${errorMessage(err)}`),
        'error',
      );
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
      ui.notify(t('没有需要测速的代理分流规则', 'No proxy routing rules to test'), 'info');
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
        summaries.push(`${rule.label}: ${res.text}`);
      } catch (err) {
        summaries.push(t(`${rule.label}: 失败 (${errorMessage(err)})`, `${rule.label}: failed (${errorMessage(err)})`));
      }
    }
    setTestingRuleId(null);
    ui.notify(summaries.join(t('；', '; ')), 'info');
  };

  const formatCountryOption = (g: CountryGroup) =>
    `${g.flag} ${countryName(g.code, g.name)} (${
      g.bestLatencyMs ? formatLatency(g.bestLatencyMs, lang) : t(`${g.nodes.length}节点`, `${g.nodes.length} node(s)`)
    })`;

  const formatNodeOption = (n: ProxyNode, withServer = false) => {
    const suffix = n.testError
      ? t(' [不可用]', ' [unavailable]')
      : n.latencyMs
        ? ` (${formatLatency(n.latencyMs, lang)})`
        : '';
    return `${n.name}${withServer ? ` (${n.server})` : ''}${suffix}`;
  };

  /** Compact label shown on the outbound button for any target id. */
  const outboundButtonLabel = useCallback(
    (targetId: string): string => {
      if (targetId === UNSET_VALUE) return t('跟随默认出口 (不接管)', 'Follow default (unmanaged)');
      if (targetId === DIRECT_NODE_ID) return t('强制直连', 'Force Direct');
      if (targetId === BLOCK_NODE_ID) return t('拦截联网', 'Block Network');
      const countryCode = extractCountryCode(targetId);
      if (countryCode) {
        const group = countryGroupsByCode.get(countryCode);
        if (!group) return `${t('国家', 'Country')} ${countryCode}`;
        const msSuffix = group.bestLatencyMs ? ` · ${formatLatency(group.bestLatencyMs, lang)}` : '';
        return `${group.flag} ${countryName(group.code, group.name)} · ${t('最快', 'Fastest')}${msSuffix}`;
      }
      const node = nodeById.get(targetId);
      if (!node) return t('节点已删除', 'Node missing');
      const msSuffix =
        !node.testError && typeof node.latencyMs === 'number' && node.latencyMs > 0
          ? ` · ${formatLatency(node.latencyMs, lang)}`
          : '';
      return `${node.name}${msSuffix}`;
    },
    [countryGroupsByCode, nodeById, t, countryName, lang],
  );

  const handleDisableSystemProxy = async (permanent = false) => {
    if (proxyBusy) return;
    setProxyBusy(true);
    try {
      const next = await api.disableSystemProxy(permanent ? { permanent: true } : undefined);
      setSysProxy(next);
      ui.notify(
        permanent
          ? t(
              `已永久关闭原有 ${osLabel} 系统代理（关闭 TUN 或退出应用时不会再自动恢复）`,
              `Permanently disabled the original ${osLabel} system proxy (will not be restored when TUN stops or the app exits)`,
            )
          : t(
              `已临时关闭 ${osLabel} 系统代理，关闭 TUN 或退出应用时将自动恢复`,
              `Temporarily disabled the ${osLabel} system proxy; it will be restored when TUN stops or the app exits`,
            ),
        'success',
      );
    } catch (err) {
      ui.notify(t(`关闭系统代理失败：${errorMessage(err)}`, `Failed to disable system proxy: ${errorMessage(err)}`), 'error');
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
      ui.notify(t(`已恢复原 ${osLabel} 系统代理设置`, `Restored the original ${osLabel} system proxy settings`), 'info');
    } catch (err) {
      ui.notify(t(`恢复系统代理失败：${errorMessage(err)}`, `Failed to restore system proxy: ${errorMessage(err)}`), 'error');
    } finally {
      setProxyBusy(false);
    }
  };

  const formatEnvProxyScope = (scope: EnvProxyEntry['scope']) => {
    if (scope === 'machine') return t('系统级', 'Machine');
    if (scope === 'user') return t('用户级', 'User');
    return t('当前进程', 'Process');
  };

  const buildClearEnvProxyCommand = (entries: EnvProxyEntry[]): string => {
    if (hostPlatform === 'win32') {
      const lines: string[] = [];
      const seen = new Set<string>();
      for (const entry of entries) {
        const target = entry.scope === 'machine' ? 'Machine' : entry.scope === 'user' ? 'User' : null;
        if (target) {
          const line = `[Environment]::SetEnvironmentVariable('${entry.name}', $null, '${target}')`;
          if (!seen.has(line)) {
            seen.add(line);
            lines.push(line);
          }
        } else {
          for (const scope of ['User', 'Machine'] as const) {
            const line = `[Environment]::SetEnvironmentVariable('${entry.name}', $null, '${scope}')`;
            if (!seen.has(line)) {
              seen.add(line);
              lines.push(line);
            }
          }
        }
      }
      return lines.join('\n');
    }
    const names = [...new Set(entries.map((e) => e.name))];
    return `unset ${names.join(' ')}`;
  };

  const handleCopyClearEnvProxyCommand = async (entries: EnvProxyEntry[]) => {
    const cmd = buildClearEnvProxyCommand(entries);
    const copied = await copyText(cmd);
    if (!copied) {
      ui.notify(t('复制清除命令失败', 'Failed to copy clear command'), 'error');
      return;
    }
    const hasMachine = entries.some((e) => e.scope === 'machine');
    ui.notify(
      hostPlatform === 'win32'
        ? hasMachine
          ? t(
              '已复制清理命令：请以「管理员」身份打开 PowerShell 粘贴执行，然后重启 Antigravity 等受影响软件。',
              'Copied command: run it in an Administrator PowerShell window, then restart affected apps like Antigravity.',
            )
          : t(
              '已复制清理命令：请在 PowerShell 中执行，然后重启 Antigravity 等受影响软件。',
              'Copied command: run it in PowerShell, then restart affected apps like Antigravity.',
            )
        : t(
            '已复制清除命令，请移除相关环境代理配置并重启受影响应用。',
            'Copied unset command; clear the shell/app proxy variables and restart affected apps.',
          ),
      'success',
    );
  };

  const handleClearProxyEnvVars = async () => {
    if (envBusy) return;
    setEnvBusy(true);
    try {
      const next = await api.clearProxyEnvVars();
      setSysProxy(next);
      const remaining = next.envProxies ?? [];
      if (remaining.length === 0) {
        ui.notify(
          t(
            '已清除代理环境变量。请重启 Antigravity / 终端等受影响软件（新开软件将不再读取旧端口）。',
            'Cleared proxy environment variables. Restart affected apps such as Antigravity so they pick up the clean environment.',
          ),
          'success',
        );
      } else {
        ui.notify(
          t(
            `已清除用户级设置，仍有 ${remaining.length} 项（${remaining.map((e) => `${formatEnvProxyScope(e.scope)} ${e.name}`).join(' / ')}）需要外部进程重启后消失。`,
            `Cleared persisted entries; ${remaining.length} item(s) remain until the parent process restarts.`,
          ),
          'info',
        );
      }
    } catch (err) {
      ui.notify(
        t(`清除代理环境变量失败：${errorMessage(err)}`, `Failed to clear proxy env vars: ${errorMessage(err)}`),
        'error',
      );
    } finally {
      setEnvBusy(false);
    }
  };

  const handleExportRules = async () => {
    try {
      const result = await api.exportAppRules();
      if (result.canceled) return;
      ui.notify(
        t(
          `已导出 ${result.count} 条分流规则${result.savedPath ? `：${result.savedPath}` : ''}`,
          `Exported ${result.count} routing rule(s)${result.savedPath ? `: ${result.savedPath}` : ''}`,
        ),
        'success',
      );
    } catch (err) {
      ui.notify(t(`导出规则失败：${errorMessage(err)}`, `Failed to export rules: ${errorMessage(err)}`), 'error');
    }
  };

  const handleImportRules = async () => {
    try {
      const result = await api.importAppRules('merge');
      if (result.canceled) return;
      await onRefresh();
      const warnPart =
        result.warnings.length > 0
          ? t(` / ${result.warnings.length} 条警告`, ` / ${result.warnings.length} warning(s)`)
          : '';
      ui.notify(
        t(
          `导入完成：${result.added} 新增 / ${result.updated} 更新 / ${result.skipped} 跳过${warnPart}`,
          `Import complete: ${result.added} added / ${result.updated} updated / ${result.skipped} skipped${warnPart}`,
        ),
        result.warnings.length > 0 ? 'info' : 'success',
      );
    } catch (err) {
      ui.notify(t(`导入规则失败：${errorMessage(err)}`, `Failed to import rules: ${errorMessage(err)}`), 'error');
    }
  };

  const handleAssignAppOutbound = async (appItem: InstalledAppInfo, nextTarget: string) => {
    setSavingPath(appItem.path);
    try {
      const lowerPath = appItem.path.trim().toLowerCase();
      const lowerName = appItem.name.trim().toLowerCase();
      const pathRule = pathRules.get(lowerPath);
      const nameRule = nameRules.get(lowerName);

      if (nextTarget === UNSET_VALUE) {
        const removable = pathRule ?? nameRule;
        if (!removable) return;
        await api.deleteAppRule(removable.id);
        await onRefresh();
        if (pathRule && nameRule) {
          ui.notify(
            t(
              `已删除这条安装的独立规则，但「${nameRule.matchValue}」的进程名规则仍会接管它；如需彻底放开请删除那条规则`,
              `Removed this installation's dedicated rule, but the process-name rule for "${nameRule.matchValue}" still captures it. Delete that rule to fully release it.`,
            ),
            'info',
          );
        } else {
          ui.notify(
            t(`已取消「${appItem.label}」的独立分流`, `Removed dedicated routing for "${appItem.label}"`),
            'info',
          );
        }
        return;
      }

      if (pathRule) {
        await api.updateAppRule({ ...pathRule, enabled: true, targetNodeId: nextTarget });
      } else if (appItem.path && !appItem.storeApp) {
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
        t(
          `已将「${appItem.label}」设为：${outboundButtonLabel(nextTarget)}${
            createdPathRule ? '（按完整路径匹配，只影响这条安装）' : ''
          }`,
          `Set "${appItem.label}" to: ${outboundButtonLabel(nextTarget)}${
            createdPathRule ? ' (matched by full path, affects only this installation)' : ''
          }`,
        ),
        'success',
      );
    } catch (err) {
      ui.notify(t(`保存分流规则失败：${errorMessage(err)}`, `Failed to save routing rule: ${errorMessage(err)}`), 'error');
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
      ui.notify(t(`已添加软件规则：${picked.name}`, `App rule added: ${picked.name}`), 'success');
    } catch (err) {
      ui.notify(t(`添加失败：${errorMessage(err)}`, `Add failed: ${errorMessage(err)}`), 'error');
    }
  };

  const handleAddManual = async (e: FormEvent) => {
    e.preventDefault();
    const val = manualValue.trim();
    if (!val) return;
    const isProxyTarget = manualTarget !== DIRECT_NODE_ID && manualTarget !== BLOCK_NODE_ID;
    await api.addAppRule({
      enabled: true,
      label: manualLabel.trim() || val,
      matchType: manualMatch,
      matchValue: val,
      targetNodeId: manualTarget,
      ...(isProxyTarget && manualBypassCn ? { bypassCn: true } : {}),
    });
    setManualValue('');
    setManualLabel('');
    setManualBypassCn(false);
    setManualOpen(false);
    await onRefresh();
    ui.notify(t(`已添加规则：${val}`, `Rule added: ${val}`), 'success');
  };

  const handleUpdateRule = async (rule: AppRouteRule) => {
    await api.updateAppRule(rule);
    await onRefresh();
  };

  const handleDeleteRule = async (id: string) => {
    try {
      await api.deleteAppRule(id);
      await onRefresh();
    } catch (err) {
      ui.notify(t(`删除规则失败：${errorMessage(err)}`, `Failed to delete rule: ${errorMessage(err)}`), 'error');
    }
  };

  const pickerCurrentTarget =
    pickerTarget?.kind === 'app'
      ? (findRuleForApp(pickerTarget.app)?.targetNodeId ?? UNSET_VALUE)
      : pickerTarget?.kind === 'rule'
        ? pickerTarget.rule.targetNodeId
        : UNSET_VALUE;

  const pickerKnownTargets = useMemo(() => {
    const known = new Set<string>([UNSET_VALUE, DIRECT_NODE_ID, BLOCK_NODE_ID]);
    for (const group of countryGroups) known.add(makeCountryTargetId(group.code));
    for (const node of nodes) known.add(node.id);
    return known;
  }, [countryGroups, nodes]);

  const pickerCountryMatches = useMemo(() => {
    const q = pickerQuery.trim().toLowerCase();
    if (!q) return countryGroups;
    return countryGroups.filter((group) => {
      const haystack = `${group.code} ${group.name} ${group.flag} ${countryName(group.code, group.name)}`.toLowerCase();
      return (
        haystack.includes(q) ||
        group.nodes.some(
          (node) => node.name.toLowerCase().includes(q) || node.server.toLowerCase().includes(q),
        )
      );
    });
  }, [countryGroups, countryName, pickerQuery]);

  const { liveGroupByCode, liveMemberDelayByNodeId } = useMemo(() => {
    const groupMap = new Map<string, TunCountryGroupStatus>();
    const memberDelayMap = new Map<string, number>();
    if (coreStatus.tunRunning && diagnostics?.countryGroups) {
      for (const group of diagnostics.countryGroups) {
        groupMap.set(group.code.toUpperCase(), group);
        for (const member of group.members) {
          if (typeof member.delayMs === 'number' && member.delayMs > 0) {
            const nodeId = member.tag.replace(/^out-/, '');
            memberDelayMap.set(nodeId, member.delayMs);
          }
        }
      }
    }
    return { liveGroupByCode: groupMap, liveMemberDelayByNodeId: memberDelayMap };
  }, [coreStatus.tunRunning, diagnostics]);

  const sortedNodesForPicker = useMemo(() => rankNodesByQuality(nodes), [nodes]);

  const pickerNodeMatches = useMemo(() => {
    const q = pickerQuery.trim().toLowerCase();
    if (!q) return sortedNodesForPicker;
    return sortedNodesForPicker.filter(
      (node) =>
        node.name.toLowerCase().includes(q) ||
        node.server.toLowerCase().includes(q) ||
        node.protocol.toLowerCase().includes(q) ||
        (node.exitIp ?? '').toLowerCase().includes(q),
    );
  }, [sortedNodesForPicker, pickerQuery]);

  const openOutboundPicker = (target: { kind: 'app'; app: InstalledAppInfo } | { kind: 'rule'; rule: AppRouteRule }) => {
    setPickerQuery('');
    setPickerTarget(target);
  };

  const handlePickOutbound = async (nextTarget: string) => {
    const target = pickerTarget;
    if (!target) return;
    setPickerTarget(null);
    setPickerQuery('');
    if (target.kind === 'app') {
      await handleAssignAppOutbound(target.app, nextTarget);
      return;
    }
    try {
      const nextRule: AppRouteRule = { ...target.rule, targetNodeId: nextTarget };
      if (nextTarget === DIRECT_NODE_ID || nextTarget === BLOCK_NODE_ID) {
        delete nextRule.bypassCn;
      }
      await handleUpdateRule(nextRule);
    } catch (err) {
      ui.notify(t(`保存分流规则失败：${errorMessage(err)}`, `Failed to save routing rule: ${errorMessage(err)}`), 'error');
    }
  };

  const renderLatencyBadge = (latencyMs?: number | null, testError?: string, isLive = false) => {
    if (typeof latencyMs === 'number' && Number.isFinite(latencyMs) && latencyMs > 0) {
      const tone = latencyTone(latencyMs);
      return (
        <span
          className={`latency-pill tone-${tone}`}
          style={{ flexShrink: 0 }}
          title={
            isLive
              ? t('来自 TUN Clash API 的实时延迟', 'Live latency from TUN Clash API')
              : t('最近一次测速延迟', 'Last measured latency')
          }
        >
          {formatLatency(latencyMs, lang)}
        </span>
      );
    }
    if (testError) {
      return (
        <span className="latency-pill tone-slow" style={{ flexShrink: 0 }} title={testError}>
          {t('不可用', 'Unavailable')}
        </span>
      );
    }
    return (
      <span className="latency-pill tone-unknown" style={{ flexShrink: 0 }}>
        {t('未测速', 'Untested')}
      </span>
    );
  };

  const renderPickerOption = (value: string, label: string, hint?: string, badge?: ReactNode) => {
    const active = value === pickerCurrentTarget;
    return (
      <button
        key={value}
        type="button"
        className={`drawer-row${active ? ' is-active' : ''}`}
        style={{ width: '100%', textAlign: 'left', cursor: 'pointer', gap: 8 }}
        onClick={() => void handlePickOutbound(value)}
      >
        <span className="drawer-row-main" style={{ gap: 8 }}>
          <span className="drawer-row-name" title={label}>
            {label}
          </span>
          {hint ? (
            <span
              style={{
                fontSize: 11,
                color: 'var(--text-dim)',
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                maxWidth: 260,
              }}
              title={hint}
            >
              {hint}
            </span>
          ) : null}
        </span>
        {badge ?? null}
        {active ? <CheckIcon size={13} /> : null}
      </button>
    );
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

  // Win11 防呆: mixed/system stacks trigger TCP LAST_ACK stalls, while MTU > 1500
  // (e.g. 9000) under Windows + gVisor causes severe TCP retransmission / throughput
  // collapse (measured 2 MB/s vs 42 MB/s on real hardware). Warn, never block.
  const showWinStackWarn =
    hostPlatform === 'win32' &&
    ((tunSettings.stack ?? 'gvisor') !== 'gvisor' || (tunSettings.mtu ?? 1500) > 1500);

  const normalizedUntestedRatio = diagnostics
    ? Math.min(1, Math.max(0, diagnostics.untestedRatio > 1 ? diagnostics.untestedRatio / 100 : diagnostics.untestedRatio))
    : 0;
  const untestedPct = Math.round(normalizedUntestedRatio * 100);
  const showUntestedWarn = Boolean(
    diagnostics && diagnostics.totalNodesCount > 0 && normalizedUntestedRatio > 0.3,
  );
  const showDiagnostics = Boolean(diagnostics) || coreStatus.tunRunning;
  const liveCountryGroups = coreStatus.tunRunning ? diagnostics?.countryGroups ?? [] : [];
  const formatVirtualAdapter = (adapter: VirtualAdapterInfo): string =>
    `${adapter.name}${adapter.ipv4 ? ` (${adapter.ipv4})` : ''}`;

  return (
    <div className="view">
      <header className="view-header">
        <div>
          <h1>{t('软件分流设置（TUN 虚拟网卡）', 'Per-App Routing (TUN Virtual Adapter)')}</h1>
          <p>
            {t(
              '自动扫描本机已安装与运行中的软件，直接为每个软件选择不同出口 IP。',
              'Automatically scan installed and running apps, then give each one a different exit IP.',
            )}
          </p>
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
              ? t(
                  `停止测速 (${testProgress?.completed ?? 0}/${testProgress?.total ?? nodes.length})`,
                  `Stop Test (${testProgress?.completed ?? 0}/${testProgress?.total ?? nodes.length})`,
                )
              : t('全部测速', 'Test All')}
          </button>
          <button type="button" className="btn btn-sm" onClick={() => void toggleConfigPreview()}>
            <CodeIcon size={14} /> {previewOpen ? t('收起配置', 'Hide Config') : t('查看 TUN 配置', 'View TUN Config')}
          </button>
          {coreStatus.tunRunning ? (
            <>
              <button
                type="button"
                className="btn btn-sm"
                disabled={tunBusy || Boolean(coreStatus.tunReloading)}
                onClick={() => void handleTunAction('reload')}
              >
                {tunBusy || coreStatus.tunReloading ? (
                  <span className="spinner spinner-xs" />
                ) : (
                  <ReloadIcon size={14} />
                )}
                {t('重新应用规则', 'Reapply Rules')}
              </button>
              <button
                type="button"
                className="btn btn-sm btn-danger-ghost"
                disabled={tunBusy}
                onClick={() => void handleTunAction('stop')}
              >
                <PowerIcon size={14} /> {t('关闭软件分流', 'Stop Routing')}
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
              {t('开启软件分流 (TUN)', 'Start Routing (TUN)')}
            </button>
          )}
        </div>
      </header>

      <div className="view-scroll">
        {/* TUN Status & Default Routing Card */}
        <section className="card">
          <div className="card-head">
            <div>
              <h2>{t('虚拟网卡状态与默认出口', 'Virtual Adapter Status & Default Outbound')}</h2>
              <p className="card-sub">
                {hostPlatform === 'win32'
                  ? t(
                      '首次开启会请求一次 Windows 管理员权限创建虚拟网卡 PrismXTUN，之后修改规则可免弹窗热重载，关闭应用自动清理。',
                      'The first start asks for Windows administrator rights to create the PrismXTUN adapter. After that, rule changes reload without a prompt and are cleaned up when the app exits.',
                    )
                  : hostPlatform === 'darwin'
                    ? t(
                        '首次开启会请求 macOS 管理员授权创建虚拟网卡 utun，之后修改规则可免弹窗热重载，关闭应用自动清理。',
                        'The first start asks for macOS administrator authorization to create the utun adapter. After that, rule changes reload without a prompt and are cleaned up when the app exits.',
                      )
                    : t(
                        '首次开启会请求 Linux 管理员权限创建虚拟网卡 prismx0，之后修改规则可免弹窗热重载，关闭应用自动清理。',
                        'The first start asks for Linux administrator rights to create the prismx0 adapter. After that, rule changes reload without a prompt and are cleaned up when the app exits.',
                      )}
              </p>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
              <span className={`chip ${coreStatus.tunRunning ? 'chip-ok' : ''}`}>
                <ShieldIcon size={12} />
                {coreStatus.tunRunning
                  ? coreStatus.tunElevated
                    ? t('已开启 · 提权守护中', 'On · elevated')
                    : t('已开启', 'On')
                  : t('未开启', 'Off')}
              </span>
              {coreStatus.tunReloading ? (
                <span className="chip chip-accent">
                  <span className="spinner spinner-xs" />
                  {t('正在重载 TUN 规则…', 'Reloading TUN rules…')}
                </span>
              ) : null}
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 18, flexWrap: 'wrap' }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span style={{ fontSize: 12.5, color: 'var(--text-soft)' }}>
                {t('未匹配规则的其余软件默认走：', 'Apps without a matching rule use:')}
              </span>
              <select
                className="select"
                value={tunSettings.defaultOutbound}
                onChange={(e) =>
                  void api.updateTunSettings({ defaultOutbound: e.target.value }).then(onRefresh)
                }
              >
                <option value={DIRECT_NODE_ID}>{t('直连 (本机真实 IP)', 'Direct (real local IP)')}</option>
                {countryGroups.length > 0 ? (
                  <optgroup label={t('按国家自动最快', 'Fastest by country')}>
                    {countryGroups.map((g) => (
                      <option key={g.code} value={makeCountryTargetId(g.code)}>
                        {formatCountryOption(g)}
                      </option>
                    ))}
                  </optgroup>
                ) : null}
                {nodes.length > 0 ? (
                  <optgroup label={t('指定单个节点', 'Specific node')}>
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
              <span>
                {t(
                  '严格路由 (Strict Route，防止少数软件绕过 TUN)',
                  'Strict Route (prevents a few apps from bypassing TUN)',
                )}
              </span>
            </label>

            <label className="toggle-switch">
              <input
                type="checkbox"
                checked={Boolean(tunSettings.ipv4OnlyDns)}
                onChange={(e) =>
                  void api.updateTunSettings({ ipv4OnlyDns: e.target.checked }).then(onRefresh)
                }
              />
              <span>
                {t(
                  '仅 IPv4 DNS 解析（适合 IPv4 节点，防 AAAA 超时）',
                  'IPv4-only DNS resolution (better for IPv4 nodes, avoids AAAA timeouts)',
                )}
              </span>
            </label>

            <label className="toggle-switch">
              <input
                type="checkbox"
                checked={tunSettings.blockQuicOnProxy !== false}
                onChange={(e) =>
                  void api.updateTunSettings({ blockQuicOnProxy: e.target.checked }).then(onRefresh)
                }
              />
              <span>
                {t(
                  '拦截代理 UDP/443（QUIC 立即回落 TCP，消除网页/AI 1~3 秒卡顿，Hysteria2 自动放行）',
                  'Block proxied UDP/443 (instant TCP fallback, eliminates 1-3s QUIC stalls; Hysteria2 bypassed)',
                )}
              </span>
            </label>

            <label className="toggle-switch">
              <input
                type="checkbox"
                checked={Boolean(tunSettings.bypassCn)}
                onChange={(e) =>
                  void api.updateTunSettings({ bypassCn: e.target.checked }).then(onRefresh)
                }
              />
              <span>
                {t(
                  '默认流量绕过中国大陆域名与 IP（国内站点/CDN/微信裸 IP 直连；已单独指定海外出口的应用默认全走该出口，可在规则表按需勾选「国内直连」）',
                  'Bypass Mainland China domains & IPs for default traffic (explicitly proxied apps route all traffic via their outbound by default; opt into per-rule CN bypass below)',
                )}
              </span>
            </label>

            <label className="toggle-switch">
              <input
                type="checkbox"
                checked={tunSettings.localDnsForCn !== false}
                onChange={(e) =>
                  void api.updateTunSettings({ localDnsForCn: e.target.checked }).then(onRefresh)
                }
              />
              <span>
                {t(
                  '国内常用域名直连本地 DNS（不发 FakeIP，修复微信/QQ 图床加载）',
                  'Resolve common CN domains via local DNS (no FakeIP; fixes WeChat/QQ images)',
                )}
              </span>
            </label>

            <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span style={{ fontSize: 12.5, color: 'var(--text-soft)' }}>{t('TUN 协议栈：', 'TUN stack:')}</span>
              <select
                className="select"
                value={tunSettings.stack ?? (hostPlatform === 'win32' ? 'gvisor' : 'system')}
                onChange={(e) =>
                  void api
                    .updateTunSettings({ stack: e.target.value as TunStack })
                    .then(onRefresh)
                }
              >
                <option value="gvisor">
                  {hostPlatform === 'win32'
                    ? t('gVisor（推荐 · 解决 Win11 卡顿/超时）', 'gVisor (recommended · fixes Win11 stalls/timeouts)')
                    : t('gVisor（兼容模式 · Win11 卡顿修复用）', 'gVisor (compatibility · Win11 stall workaround)')}
                </option>
                <option value="mixed">{t('Mixed（混合）', 'Mixed')}</option>
                <option value="system">
                  {hostPlatform === 'win32'
                    ? t('System（系统栈）', 'System (system stack)')
                    : t('System（推荐 · 内核栈吞吐更高）', 'System (recommended · faster kernel stack)')}
                </option>
              </select>
            </label>

            <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span style={{ fontSize: 12.5, color: 'var(--text-soft)' }}>{t('TUN MTU：', 'TUN MTU:')}</span>
              <select
                className="select"
                value={String(tunSettings.mtu ?? (hostPlatform === 'win32' ? 1500 : 9000))}
                onChange={(e) =>
                  void api.updateTunSettings({ mtu: Number(e.target.value) }).then(onRefresh)
                }
              >
                <option value="1500">{t('1500（Win11 推荐 · 标准以太网）', '1500 (Win11 recommended · standard Ethernet)')}</option>
                <option value="1420">{t('1420（PPPoE / 手机热点）', '1420 (PPPoE / hotspot)')}</option>
                <option value="9000">{t('9000（大包 · Win11 配合 gVisor 易降速）', '9000 (jumbo · slower on Win11 + gVisor)')}</option>
              </select>
            </label>

            <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span style={{ fontSize: 12.5, color: 'var(--text-soft)' }}>{t('DNS 模式：', 'DNS mode:')}</span>
              <select
                className="select"
                value={tunSettings.dnsMode === 'real-ip' ? 'real-ip' : 'fakeip'}
                onChange={(e) => {
                  const nextMode = e.target.value as 'fakeip' | 'real-ip';
                  void api
                    .updateTunSettings(
                      nextMode === 'real-ip' && tunSettings.localDnsForCn === false
                        ? { dnsMode: nextMode, localDnsForCn: true }
                        : { dnsMode: nextMode },
                    )
                    .then(onRefresh);
                }}
              >
                <option value="fakeip">
                  {t('FakeIP（默认 · 代理首开更快）', 'FakeIP (default · faster proxy start)')}
                </option>
                <option value="real-ip">
                  {t(
                    'Real-IP 真实 IP（禁用 FakeIP · 全直连软件 100% 兼容）',
                    'Real-IP (no FakeIP · 100% direct-app compatibility)',
                  )}
                </option>
              </select>
            </label>

            <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span style={{ fontSize: 12.5, color: 'var(--text-soft)' }}>
                {t('国家最快自动巡检：', 'Country fastest auto health check:')}
              </span>
              <select
                className="select"
                value={String(tunSettings.autoHealthCheckMinutes ?? 5)}
                onChange={(e) =>
                  void api
                    .updateTunSettings({ autoHealthCheckMinutes: Number(e.target.value) })
                    .then(onRefresh)
                }
              >
                <option value="2">{t('每 2 分钟', 'Every 2 min')}</option>
                <option value="5">{t('每 5 分钟（推荐）', 'Every 5 min (recommended)')}</option>
                <option value="10">{t('每 10 分钟', 'Every 10 min')}</option>
                <option value="30">{t('每 30 分钟', 'Every 30 min')}</option>
                <option value="0">{t('关闭', 'Off')}</option>
              </select>
            </label>

            <label className="toggle-switch">
              <input
                type="checkbox"
                checked={tunSettings.restoreOnLaunch !== false}
                onChange={(e) =>
                  void api.updateTunSettings({ restoreOnLaunch: e.target.checked }).then(onRefresh)
                }
              />
              <span>
                {t(
                  '启动 PrismX 时自动恢复上次的 TUN 状态（上次开着就自动开）',
                  'Restore the last TUN state on launch (start it again if it was on)',
                )}
              </span>
            </label>

            <label className="toggle-switch">
              <input
                type="checkbox"
                checked={tunSettings.adoptProxyPorts !== false}
                onChange={(e) =>
                  void api.updateTunSettings({ adoptProxyPorts: e.target.checked }).then(onRefresh)
                }
              />
              <span>
                {t(
                  '自动接管本机其它代理客户端的回环端口（如 Antigravity，免重启即可分流）',
                  "Adopt other local proxy clients' loopback ports (e.g. Antigravity routes without a restart)",
                )}
              </span>
            </label>
          </div>

          <div className="dns-mode-hint">
            <span>
              <strong>FakeIP</strong>
              {t(
                '：适合代理软件较多或防 DNS 污染场景；首开 <1ms，国内常用域名已自动走本地真实 IP。',
                ': best with many proxy apps or DNS-poisoning-prone networks; first open <1ms, and common CN domains already resolve to local real IPs.',
              )}
            </span>
            <span>
              <strong>Real-IP</strong>
              {t(
                '：禁用 FakeIP，国内直连与未知系统查询优先走本地 DNS，仅代理进程与常见海外域名走远程 DoH，适合对 FakeIP 敏感的软件。',
                ': disables FakeIP; direct CN traffic and unknown system lookups prefer local DNS, only proxied processes and common overseas domains use remote DoH. Best for apps sensitive to FakeIP.',
              )}
            </span>
          </div>

          {showWinStackWarn ? (
            <div
              className="inline-alert warn"
              style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}
            >
              <span style={{ display: 'flex', alignItems: 'flex-start', gap: 8, flex: '1 1 420px' }}>
                <AlertIcon size={14} />
                <span>
                  {t(
                    'Windows 11 下使用 mixed/system 协议栈可能触发 TCP LAST_ACK 卡死，而 gVisor 搭配大于 1500 的 MTU（如 9000）会因超路径分片重传导致直连视频/下载严重降速（实测 42 MB/s 降至 2 MB/s）。推荐 gVisor + MTU 1500 + FakeIP。',
                    'On Windows 11, mixed/system stacks can cause TCP LAST_ACK stalls, while MTU > 1500 (e.g. 9000) under gVisor causes severe TCP retransmission and throughput drops (42 MB/s -> 2 MB/s). Recommended: gVisor + MTU 1500 + FakeIP.',
                  )}
                </span>
              </span>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={stackFixBusy}
                onClick={() => void handleRestoreRecommendedTun()}
              >
                {stackFixBusy ? <span className="spinner spinner-xs" /> : <ZapIcon size={13} />}
                {t(
                  '一键恢复推荐配置（gVisor + MTU 1500 + FakeIP）',
                  'Restore Recommended (gVisor + MTU 1500 + FakeIP)',
                )}
              </button>
            </div>
          ) : null}

          {sysProxy?.enabled ? (
            <div className="inline-alert warn" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
              <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <AlertIcon size={14} />
                {t(
                  `检测到 ${osLabel} 系统代理已开启（${sysProxy.server || '已启用'}），这会导致遵循系统代理的软件优先走第三方代理、无法按进程分流。`,
                  `The ${osLabel} system proxy is enabled (${sysProxy.server || 'enabled'}). Apps that follow it will use the third-party proxy instead of per-process routing.`,
                )}
              </span>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  disabled={proxyBusy}
                  onClick={() => void handleDisableSystemProxy(true)}
                >
                  {proxyBusy ? <span className="spinner spinner-xs" /> : null}
                  {t('永久关闭原系统代理', 'Disable Permanently')}
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={proxyBusy}
                  onClick={() => void handleDisableSystemProxy(false)}
                >
                  {t('临时关闭', 'Disable Temporarily')}
                </button>
              </div>
            </div>
          ) : sysProxy?.disabledByApp ? (
            <div className="inline-alert" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 10, background: 'var(--bg-subtle)', border: '1px solid var(--border)' }}>
              <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <ShieldIcon size={14} />
                {t(
                  `已为你临时关闭原 ${osLabel} 系统代理，关闭 TUN 或退出 PrismX 时将自动恢复。`,
                  `The original ${osLabel} system proxy has been temporarily disabled for you. It will be restored when TUN stops or PrismX exits.`,
                )}
              </span>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={proxyBusy}
                  onClick={() => void handleDisableSystemProxy(true)}
                >
                  {t('永久关闭（不再恢复）', 'Keep Disabled Permanently')}
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={proxyBusy}
                  onClick={() => void handleRestoreSystemProxy()}
                >
                  {t('恢复原系统代理', 'Restore System Proxy')}
                </button>
              </div>
            </div>
          ) : null}

          {sysProxy?.envProxies && sysProxy.envProxies.length > 0
            ? (() => {
                const adoptedSet = new Set(coreStatus.adoptedProxyPorts ?? []);
                const adoptedMatchesEnv =
                  coreStatus.tunRunning &&
                  adoptedSet.size > 0 &&
                  sysProxy.envProxies.some((e) => {
                    const m = e.value.match(/:(\d{2,5})(?:\/|$)/);
                    return Boolean(m && adoptedSet.has(Number(m[1])));
                  });
                const adoptedLabel = [...adoptedSet].map((p) => `127.0.0.1:${p}`).join(', ');
                return (
                  <div
                    className={`inline-alert${adoptedMatchesEnv ? '' : ' warn'}`}
                    style={{
                      justifyContent: 'space-between',
                      flexWrap: 'wrap',
                      gap: 10,
                      ...(adoptedMatchesEnv
                        ? { background: 'var(--bg-subtle)', border: '1px solid var(--border)' }
                        : {}),
                    }}
                  >
                    <span style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      {adoptedMatchesEnv ? <ShieldIcon size={14} /> : <AlertIcon size={14} />}
                      <span>
                        {adoptedMatchesEnv
                          ? t(
                              `PrismX TUN 已自动接管 ${adoptedLabel} → 按进程分流（Antigravity 等已运行的软件无需重启即可直接走分流；如需永久清理环境变量可点右侧清除）：`,
                              `PrismX TUN has adopted ${adoptedLabel} for per-process routing (running apps such as Antigravity work immediately without restarting; you can also clear the env vars permanently on the right):`,
                            )
                          : t(
                              '检测到代理环境变量（会让 Go/命令行/Electron 等软件如 Antigravity 直接连接该本地端口、绕过 PrismX 软件分流；第三方代理关闭后会报 actively refused）：',
                              'Conflicting proxy environment variables detected (Go/CLI/Electron apps such as Antigravity will dial that local port, bypass PrismX TUN, and fail with "actively refused" when the third-party proxy is stopped):',
                            )}
                      </span>
                      <span className="mono" style={{ fontSize: 12 }}>
                        {sysProxy.envProxies
                          .map((e) => `${formatEnvProxyScope(e.scope)} ${e.name}=${e.value}`)
                          .join(' · ')}
                      </span>
                    </span>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      {hostPlatform === 'win32' ? (
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={envBusy}
                          onClick={() => void handleClearProxyEnvVars()}
                        >
                          {envBusy ? <span className="spinner spinner-xs" /> : <TrashIcon size={13} />}
                          {t('一键清除环境变量', 'Clear Env Vars')}
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => void handleCopyClearEnvProxyCommand(sysProxy.envProxies!)}
                      >
                        <CopyIcon size={13} />
                        {t('复制清除命令', 'Copy Clear Command')}
                      </button>
                    </div>
                  </div>
                );
              })()
            : null}

          {coreStatus.tunError ? (
            <div className="inline-alert error">
              <AlertIcon size={14} /> {t('TUN 错误：', 'TUN error: ')}
              {coreStatus.tunError}
            </div>
          ) : null}

          {showDiagnostics ? (
            <div className="tun-diagnostics">
              <div className="tun-diagnostics-head">
                <div>
                  <strong>{t('网络环境自检', 'Network Environment Check')}</strong>
                  <span className="tun-diagnostics-sub">
                    {diagnostics
                      ? t(
                          `最近更新 ${formatRelative(diagnostics.checkedAt, lang)} · 每 15 秒自动刷新`,
                          `Updated ${formatRelative(diagnostics.checkedAt, lang)} · auto-refreshes every 15s`,
                        )
                      : t('正在读取网络环境…', 'Reading network environment…')}
                  </span>
                </div>
                <div className="header-actions">
                  {diagnostics?.tunReloading || coreStatus.tunReloading ? (
                    <span className="chip chip-tiny chip-accent">
                      <span className="spinner spinner-xs" />
                      {t('规则重载中', 'Reloading rules')}
                    </span>
                  ) : null}
                  <button
                    type="button"
                    className="btn btn-xs"
                    disabled={diagBusy}
                    onClick={() => void refreshDiagnostics(true)}
                  >
                    {diagBusy ? <span className="spinner spinner-xs" /> : <ReloadIcon size={12} />}
                    {t('刷新自检', 'Refresh')}
                  </button>
                </div>
              </div>

              {diagnostics ? (
                <div className="tun-diagnostics-rows">
                  <div className="tun-diagnostics-row">
                    <span className="tun-diagnostics-label">{t('并行代理软件', 'Rival proxy clients')}</span>
                    {diagnostics.rivalProxyClients.length > 0 ? (
                      <span
                        className="chip chip-tiny chip-warn"
                        style={{ whiteSpace: 'normal' }}
                        title={diagnostics.rivalProxyClients.join(' / ')}
                      >
                        <AlertIcon size={11} />
                        {t(
                          `检测到 ${diagnostics.rivalProxyClients.join(' / ')} 同时运行，可能争抢路由或端口`,
                          `Detected ${diagnostics.rivalProxyClients.join(' / ')} running; they may fight for routes or ports`,
                        )}
                      </span>
                    ) : (
                      <span className="chip chip-tiny chip-ok">
                        <CheckIcon size={11} /> {t('未检测到并行代理软件', 'No rival proxy clients')}
                      </span>
                    )}
                  </div>

                  <div className="tun-diagnostics-row">
                    <span className="tun-diagnostics-label">{t('虚拟网卡共存', 'Virtual adapters')}</span>
                    {diagnostics.virtualAdapters.length > 0 ? (
                      <span
                        className="chip chip-tiny"
                        style={{ whiteSpace: 'normal' }}
                        title={diagnostics.virtualAdapters.map(formatVirtualAdapter).join(' / ')}
                      >
                        <ShieldIcon size={11} />
                        {t(
                          `检测到 ${diagnostics.virtualAdapters
                            .map(formatVirtualAdapter)
                            .join(' / ')} 虚拟网卡，已通过 route_exclude_address 自动排除冲突网段`,
                          `Detected ${diagnostics.virtualAdapters
                            .map(formatVirtualAdapter)
                            .join(' / ')}; conflicting subnets are automatically excluded via route_exclude_address`,
                        )}
                      </span>
                    ) : (
                      <span className="chip chip-tiny">{t('未检测到第三方虚拟网卡', 'No third-party virtual adapters')}</span>
                    )}
                  </div>

                  <div className="tun-diagnostics-row">
                    <span className="tun-diagnostics-label">{t('节点测速健康度', 'Node test health')}</span>
                    <span className={`chip chip-tiny ${showUntestedWarn ? 'chip-warn' : 'chip-ok'}`}>
                      {t(
                        `未测速节点 ${diagnostics.untestedNodesCount} / ${diagnostics.totalNodesCount} (${untestedPct}%)`,
                        `Untested nodes ${diagnostics.untestedNodesCount} / ${diagnostics.totalNodesCount} (${untestedPct}%)`,
                      )}
                    </span>
                    {showUntestedWarn ? (
                      <>
                        <span className="chip chip-tiny chip-warn">
                          <AlertIcon size={11} />
                          {t('未测速占比偏高，自动优选的节点可能不准', 'High untested ratio; auto-picked nodes may be inaccurate')}
                        </span>
                        <button
                          type="button"
                          className="btn btn-xs"
                          disabled={testingAll || nodes.length === 0}
                          onClick={() => void handleTestAllNodes()}
                        >
                          {testingAll ? <span className="spinner spinner-xs" /> : <ZapIcon size={12} />}
                          {t('立即测速', 'Test Now')}
                        </button>
                      </>
                    ) : null}
                  </div>
                </div>
              ) : (
                <div className="empty-state" style={{ padding: '10px 8px' }}>
                  <span className="spinner" /> {t('正在读取网络环境自检数据…', 'Reading network diagnostics…')}
                </div>
              )}
            </div>
          ) : null}

          {liveCountryGroups.length > 0 ? (
            <div className="tun-diagnostics tun-country-groups">
              <div className="tun-diagnostics-head">
                <div>
                  <strong>{t('国家自动组实时选路', 'Country Auto Groups · Live Selection')}</strong>
                  <span className="tun-diagnostics-sub">
                    {t(
                      '来自 Clash API 的实测状态；手动切换或重测会断开该组的旧连接',
                      'Live state from the Clash API; switching or retesting drops stale connections in that group',
                    )}
                  </span>
                </div>
              </div>
              <div className="tun-country-group-list">
                {liveCountryGroups.map((group) => {
                  const info = getCountryInfoByCode(group.code.toUpperCase());
                  const selectedValue =
                    group.selectedTag && group.members.some((member) => member.tag === group.selectedTag)
                      ? group.selectedTag
                      : group.urltestTag;
                  const selectBusy = groupSelectBusy === group.groupTag;
                  const retestBusy = groupRetestBusy === group.groupTag;
                  const activeTone = latencyTone(group.activeDelayMs);
                  const activeDegraded =
                    typeof group.activeDelayMs === 'number' && group.activeDelayMs >= 350;
                  const activeToneClass = group.activeProbeFailed
                    ? 'chip-danger'
                    : activeTone === 'slow' || activeDegraded
                      ? 'chip-warn'
                      : activeTone === 'unknown'
                        ? ''
                        : 'chip-ok';
                  return (
                    <div className="tun-country-group-card" key={group.groupTag}>
                      <div className="tun-country-group-head">
                        <span className="tun-country-group-title">
                          {info.flag} {countryName(group.code, info.name)}
                          <span className="mono" style={{ fontSize: 11, color: 'var(--text-dim)' }}>
                            {' '}
                            ({group.groupTag})
                          </span>
                        </span>
                        <div className="header-actions">
                          <span className={`chip chip-tiny ${group.mode === 'auto' ? 'chip-ok' : 'chip-warn'}`}>
                            {group.mode === 'auto' ? t('自动优选', 'Auto') : t('手动指定', 'Manual')}
                          </span>
                          <span className={`chip chip-tiny ${activeToneClass}`}>
                            {group.activeProbeFailed ? (
                              t('实时超时', 'Timeout')
                            ) : (
                              <>
                                {t('实时延迟 ', 'Live ')}
                                {formatLatency(group.activeDelayMs, lang)}
                              </>
                            )}
                          </span>
                        </div>
                      </div>

                      <div className="tun-country-group-active">
                        <span style={{ color: 'var(--text-dim)' }}>{t('当前活跃节点：', 'Active node:')}</span>
                        <strong>{group.activeNodeName ?? t('暂无活跃节点', 'No active node')}</strong>
                      </div>

                      <div className="tun-country-group-controls">
                        <select
                          className="select"
                          value={selectedValue}
                          disabled={toggleGroupBusy}
                          title={t('切换该国家自动组的实际出口（会清理旧连接）', 'Switch this country auto group (drops stale connections)')}
                          onChange={(e) => {
                            if (e.target.value === selectedValue) return;
                            void handleSelectGroupNode(group, e.target.value);
                          }}
                        >
                          <option value={group.urltestTag}>
                            {t(`自动优选 (${group.urltestTag})`, `Auto (${group.urltestTag})`)}
                          </option>
                          {group.members.map((member) => (
                            <option key={member.tag} value={member.tag}>
                              {`${member.name} · ${member.protocol.toUpperCase()} · ${groupMemberDelayLabel(member)}${
                                member.selected ? t(' · 当前', ' · current') : ''
                              }`}
                            </option>
                          ))}
                        </select>
                        {selectBusy ? <span className="spinner spinner-xs" /> : null}
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={toggleGroupBusy}
                          onClick={() => void handleRetestGroup(group)}
                        >
                          {retestBusy ? <span className="spinner spinner-xs" /> : <ZapIcon size={13} />}
                          {t('重测并清理旧慢连接', 'Retest & Drop Stale')}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}
        </section>

        {/* Auto-Scanned Software Selector */}
        <section className="card">
          <div className="card-head" style={{ flexWrap: 'wrap' }}>
            <div>
              <h2>
                {t('本机软件自动扫描', 'Installed App Auto-Scan')}
                {!appsLoading
                  ? t(`（共 ${apps.length} 个，当前显示 ${filteredApps.length}）`, ` (${apps.length} total, ${filteredApps.length} shown)`)
                  : ''}
              </h2>
              <p className="card-sub">
                {t(
                  '无需手动翻找目录，直接在下方软件右侧下拉框中为该软件分配独立节点或直连。',
                  'No need to browse folders — assign a dedicated node or direct connection from the dropdown next to each app below.',
                )}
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
                {t('重新扫描', 'Rescan')}
              </button>
              <button type="button" className="btn btn-sm" onClick={() => void handlePickExe()}>
                <FolderIcon size={13} /> {hostPlatform === 'win32' ? t('选择本地 .exe', 'Choose Local .exe') : t('选择本地应用', 'Choose Local App')}
              </button>
              <button type="button" className="btn btn-sm" onClick={() => setManualOpen(true)}>
                <KeyboardIcon size={13} /> {t('手动输入进程名', 'Enter Process Name')}
              </button>
              <button type="button" className="btn btn-sm" onClick={() => void handleImportRules()}>
                <ImportIcon size={13} /> {t('导入规则', 'Import Rules')}
              </button>
            </div>
          </div>

          <div style={{ display: 'flex', gap: 10, marginBottom: 12, flexWrap: 'wrap', alignItems: 'center' }}>
            <div className="seg-tabs">
              {([
                { id: 'common', label: t('常用软件', 'Common') },
                { id: 'running', label: t('正在运行', 'Running') },
                { id: 'routed', label: t(`已配置 (${appRules.length})`, `Configured (${appRules.length})`) },
                { id: 'all', label: t('全部含系统', 'All') },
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
                placeholder={t('搜索软件名称、exe 进程名或路径…', 'Search app name, exe process or path…')}
              />
              <span style={{ position: 'absolute', left: 9, top: 7, color: 'var(--text-dim)' }}>
                <SearchIcon size={14} />
              </span>
            </div>
          </div>

          {appsError ? (
            <div className="inline-alert error">
              <AlertIcon size={14} /> {t('扫描软件失败：', 'App scan failed: ')}
              {appsError}
            </div>
          ) : null}

          {appsLoading && apps.length === 0 ? (
            <div className="empty-state">
              <span className="spinner" /> {t('正在自动扫描电脑已安装及运行中的软件…', 'Scanning installed and running apps…')}
            </div>
          ) : filteredApps.length === 0 ? (
            <div className="empty-state">
              {hostPlatform === 'win32'
                ? t('没有匹配的软件，可切换筛选条件或点击「选择本地 .exe」。', 'No matching apps. Change the filter or click "Choose Local .exe".')
                : t('没有匹配的软件，可切换筛选条件或点击「选择本地应用」。', 'No matching apps. Change the filter or click "Choose Local App".')}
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
                        {appItem.running ? <span className="chip chip-tiny chip-ok">{t('运行中', 'Running')}</span> : null}
                        {rule ? (
                          <span className="chip chip-tiny chip-accent">
                            {t('已分流：', 'Routed: ')}
                            {outboundButtonLabel(rule.targetNodeId)}
                          </span>
                        ) : null}
                        {rule &&
                        rule.matchType === 'process_name' &&
                        (duplicateNameCounts.get(appItem.name.toLowerCase()) ?? 0) > 1 ? (
                          <span
                            className="chip chip-tiny chip-warn"
                            title={t(
                              '这个进程名在本机有多个可执行文件，按进程名匹配会把它们并到同一个出口；在右侧下拉里重新选一次出口，就会改成按完整路径匹配',
                              'Multiple executables on this machine share this process name. Name matching merges them onto one outbound; re-select an outbound in the dropdown to switch to full-path matching.',
                            )}
                          >
                            {t('同名合并', 'Merged by name')}
                          </span>
                        ) : null}
                      </div>
                      <div className="app-row-path mono" title={appItem.path}>
                        {appItem.windowTitle ? `${appItem.windowTitle} · ${appItem.path}` : appItem.path}
                      </div>
                    </div>

                    <div className="app-row-ctrl">
                      <button
                        type="button"
                        className="btn btn-sm"
                        style={{ width: 225, height: 30, justifyContent: 'space-between', gap: 6 }}
                        disabled={savingPath === appItem.path}
                        title={t('选择该软件的出口', 'Choose this app’s outbound')}
                        onClick={() => openOutboundPicker({ kind: 'app', app: appItem })}
                      >
                        <span
                          style={{
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {outboundButtonLabel(selectedVal)}
                        </span>
                        {savingPath === appItem.path ? (
                          <span className="spinner spinner-xs" />
                        ) : (
                          <ChevronDownIcon size={12} />
                        )}
                      </button>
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
                <h2>{t(`已配置的分流规则（${appRules.length}）`, `Configured Routing Rules (${appRules.length})`)}</h2>
                <p className="card-sub">
                  {t(
                    '可在此开关规则、直接测速对应出口延迟与真实 IP，或删除规则。',
                    'Enable or disable rules, test the latency and real IP of their outbound, or delete them here.',
                  )}
                </p>
              </div>
              <div className="header-actions">
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={Boolean(testingRuleId) || testingAll || nodes.length === 0}
                  onClick={() => void handleTestConfiguredRules()}
                >
                  {testingRuleId ? <span className="spinner spinner-xs" /> : <ZapIcon size={13} />}
                  {t('测速已配置规则', 'Test Configured Rules')}
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={appRules.length === 0}
                  onClick={() => void handleExportRules()}
                >
                  <ImportIcon size={13} /> {t('导出规则', 'Export Rules')}
                </button>
                <button type="button" className="btn btn-sm" onClick={() => void handleImportRules()}>
                  <ImportIcon size={13} /> {t('导入规则', 'Import Rules')}
                </button>
              </div>
            </div>
            <div className="table-scroll">
              <table className="data-table rules-table">
                <colgroup>
                  <col style={{ width: 52 }} />
                  <col style={{ width: 132 }} />
                  <col style={{ width: 86 }} />
                  <col />
                  <col style={{ width: 195 }} />
                  <col style={{ width: 84 }} />
                  <col style={{ width: 230 }} />
                  <col style={{ width: 104 }} />
                </colgroup>
                <thead>
                  <tr>
                    <th style={{ textAlign: 'center' }}>{t('启用', 'On')}</th>
                    <th>{t('软件名称', 'App Name')}</th>
                    <th>{t('匹配方式', 'Match Type')}</th>
                    <th>{t('匹配值', 'Match Value')}</th>
                    <th>{t('目标出口', 'Target Outbound')}</th>
                    <th
                      style={{ textAlign: 'center', whiteSpace: 'nowrap' }}
                      title={t(
                        '默认不勾选：该软件的全部流量（含中国大陆域名与 IP）均严格走所选出口；勾选后：该软件访问国内域名与 IP 时走直连',
                        'Unchecked by default: all traffic from this app (including CN domains & IPs) uses the selected outbound. Checked: CN domains & IPs go direct.',
                      )}
                    >
                      {t('国内直连', 'CN Direct')}
                    </th>
                    <th>{t('延迟 / 出口状态', 'Latency / Exit Status')}</th>
                    <th style={{ textAlign: 'right' }}>{t('操作', 'Actions')}</th>
                  </tr>
                </thead>
                <tbody>
                  {appRules.map((rule) => {
                    const isDirectOrBlock =
                      rule.targetNodeId === DIRECT_NODE_ID || rule.targetNodeId === BLOCK_NODE_ID;
                    const resolved = isDirectOrBlock ? undefined : resolveRuleTarget(rule.targetNodeId);
                    const tone = latencyTone(resolved?.latencyMs);
                    const toneClass =
                      tone === 'fast' || tone === 'ok'
                        ? 'chip-ok'
                        : tone === 'slow'
                          ? 'chip-warn'
                          : '';
                    const selectedSubText = !resolved
                      ? ''
                      : extractCountryCode(rule.targetNodeId)
                        ? `${t('当前选用：', 'Selected: ')}${resolved.name}${
                            resolved.lastTestedAt
                              ? t(
                                  ` · 更新于 ${formatRelative(resolved.lastTestedAt, lang)}`,
                                  ` · updated ${formatRelative(resolved.lastTestedAt, lang)}`,
                                )
                              : ''
                          }`
                        : resolved.lastTestedAt
                          ? `${t('更新于', 'Updated')} ${formatRelative(resolved.lastTestedAt, lang)}`
                          : '';
                    return (
                    <tr key={rule.id}>
                      <td style={{ textAlign: 'center' }}>
                        <input
                          type="checkbox"
                          checked={rule.enabled}
                          onChange={(e) =>
                            void handleUpdateRule({ ...rule, enabled: e.target.checked })
                          }
                        />
                      </td>
                      <td>
                        <strong className="rule-app-name" title={rule.label}>
                          {rule.label}
                        </strong>
                      </td>
                      <td style={{ whiteSpace: 'nowrap' }}>
                        <span className="chip chip-tiny">{matchTypeLabel(rule.matchType, lang)}</span>
                      </td>
                      <td>
                        <span className="rule-match-value mono" title={rule.matchValue}>
                          {rule.matchValue}
                        </span>
                      </td>
                      <td>
                        <button
                          type="button"
                          className="btn btn-sm"
                          style={{ height: 28, width: '100%', justifyContent: 'space-between', gap: 6 }}
                          title={t('选择目标出口', 'Choose target outbound')}
                          onClick={() => openOutboundPicker({ kind: 'rule', rule })}
                        >
                          <span
                            style={{
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            {outboundButtonLabel(rule.targetNodeId)}
                          </span>
                          <ChevronDownIcon size={12} />
                        </button>
                      </td>
                      <td style={{ textAlign: 'center' }}>
                        {isDirectOrBlock ? (
                          <span style={{ color: 'var(--text-dim)', fontSize: 12 }}>—</span>
                        ) : (
                          <input
                            type="checkbox"
                            checked={Boolean(rule.bypassCn)}
                            title={
                              rule.bypassCn
                                ? t(
                                    '已开启国内直连：此应用的中国大陆域名与 IP 走直连，其余走所选出口',
                                    'CN Direct enabled: Mainland China domains & IPs go direct; other traffic uses the selected outbound',
                                  )
                                : t(
                                    '默认全走所选出口（含中国大陆域名与 IP）；勾选后国内流量改走直连',
                                    'All traffic (including Mainland China domains & IPs) uses the selected outbound; check to route CN traffic direct',
                                  )
                            }
                            onChange={(e) => {
                              const nextRule: AppRouteRule = { ...rule };
                              if (e.target.checked) nextRule.bypassCn = true;
                              else delete nextRule.bypassCn;
                              void handleUpdateRule(nextRule);
                            }}
                          />
                        )}
                      </td>
                      <td>
                        {rule.targetNodeId === DIRECT_NODE_ID ? (
                          <span className="chip chip-tiny">{t('直连 · 本机 IP', 'Direct · local IP')}</span>
                        ) : rule.targetNodeId === BLOCK_NODE_ID ? (
                          <span className="chip chip-tiny chip-bad">{t('已拦截', 'Blocked')}</span>
                        ) : !resolved ? (
                          <span className="chip chip-tiny chip-bad">{t('节点不存在', 'Node missing')}</span>
                        ) : (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0 }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                              {resolved.testError ? (
                                <span className="chip chip-tiny chip-bad" title={resolved.testError}>
                                  {t('不可用 / 超时', 'Unavailable / timeout')}
                                </span>
                              ) : resolved.latencyMs ? (
                                <span className={`chip chip-tiny ${toneClass}`}>
                                  {formatLatency(resolved.latencyMs, lang)}
                                </span>
                              ) : (
                                <span className="chip chip-tiny">{t('未测速', 'Untested')}</span>
                              )}
                              {resolved.exitIp ? (
                                <span className="mono" style={{ fontSize: 11, color: 'var(--text-soft)' }}>
                                  {resolved.exitIp}
                                </span>
                              ) : null}
                            </div>
                            {selectedSubText ? (
                              <span className="rule-status-sub" title={selectedSubText}>
                                {selectedSubText}
                              </span>
                            ) : null}
                          </div>
                        )}
                        <RuleTrafficLine
                          ruleId={rule.id}
                          targetNodeId={rule.targetNodeId}
                          nodeById={nodeById}
                          countryGroupsByCode={countryGroupsByCode}
                        />
                      </td>
                      <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                        <div className="rule-actions">
                          {!isDirectOrBlock ? (
                            <button
                              type="button"
                              className="btn btn-xs"
                              disabled={Boolean(testingRuleId) || testingAll}
                              title={t('测试当前规则目标节点的延迟与出口 IP', 'Test latency and exit IP of the target node for this rule')}
                              onClick={() => void handleTestRule(rule)}
                            >
                              {testingRuleId === rule.id ? (
                                <span className="spinner spinner-xs" />
                              ) : (
                                <ZapIcon size={12} />
                              )}
                              {t('测速', 'Test')}
                            </button>
                          ) : null}
                          <ConfirmButton
                            className="btn btn-xs btn-danger-ghost"
                            confirmChildren={t('确认?', 'Confirm?')}
                            title={t('删除规则', 'Delete rule')}
                            onConfirm={() => handleDeleteRule(rule.id)}
                          >
                            <TrashIcon size={12} />
                          </ConfirmButton>
                        </div>
                      </td>
                    </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>
        ) : null}

        {/* Live Traffic & Active Connections (Clash API) */}
        <LiveTrafficPanel
          tunRunning={coreStatus.tunRunning}
          browserCoreRunning={coreStatus.browserCoreRunning}
          nodeById={nodeById}
          countryGroupsByCode={countryGroupsByCode}
          pollIntervalMs={isLiteMode ? 3000 : 2000}
        />

        {previewOpen ? (
          <section className="card">
            <div className="card-head">
              <div>
                <h2>{t('sing-box TUN 配置预览', 'sing-box TUN Config Preview')}</h2>
              </div>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void copyText(previewJson).then(() => ui.notify(t('配置已复制', 'Config copied'), 'success'))}
              >
                <CopyIcon size={13} /> {t('复制 JSON', 'Copy JSON')}
              </button>
            </div>
            <pre className="log-box" style={{ maxHeight: 320, margin: 0 }}>{previewJson}</pre>
          </section>
        ) : null}
      </div>

      {/* Manual Process Modal */}
      {manualOpen ? (
        <Modal
          id="manual-rule-modal"
          title={t('手动添加进程规则', 'Add Process Rule Manually')}
          size="md"
          onClose={() => setManualOpen(false)}
        >
          <form onSubmit={handleAddManual} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <label className="field">
              <span>{t('匹配方式', 'Match Type')}</span>
              <select
                className="select"
                value={manualMatch}
                onChange={(e) => setManualMatch(e.target.value as 'process_name' | 'process_path')}
              >
                <option value="process_name">
                  {hostPlatform === 'win32'
                    ? t('进程名（如 Telegram.exe、chrome.exe）', 'Process name (e.g. Telegram.exe, chrome.exe)')
                    : t('进程名（如 Telegram、firefox）', 'Process name (e.g. Telegram, firefox)')}
                </option>
                <option value="process_path">
                  {hostPlatform === 'win32'
                    ? t('完整路径（如 C:\\Program Files\\...\\app.exe）', 'Full path (e.g. C:\\Program Files\\...\\app.exe)')
                    : hostPlatform === 'darwin'
                      ? t(
                          '完整路径（如 /Applications/Telegram.app/Contents/MacOS/Telegram）',
                          'Full path (e.g. /Applications/Telegram.app/Contents/MacOS/Telegram)',
                        )
                      : t('完整路径（如 /usr/bin/firefox）', 'Full path (e.g. /usr/bin/firefox)')}
                </option>
              </select>
            </label>
            <label className="field">
              <span>
                {manualMatch === 'process_name'
                  ? t('进程文件名', 'Process file name')
                  : t('可执行文件完整路径', 'Full executable path')}
              </span>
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
              <span>{t('备注名称（可选）', 'Label (optional)')}</span>
              <input
                className="input"
                value={manualLabel}
                onChange={(e) => setManualLabel(e.target.value)}
                placeholder={t('例如 Telegram', 'e.g. Telegram')}
              />
            </label>
            <label className="field">
              <span>{t('目标出口', 'Target Outbound')}</span>
              <select
                className="select"
                value={manualTarget}
                onChange={(e) => setManualTarget(e.target.value)}
              >
                <option value={DIRECT_NODE_ID}>{t('直连 (Direct)', 'Direct')}</option>
                <option value={BLOCK_NODE_ID}>{t('拦截 (Block)', 'Block')}</option>
                {countryGroups.length > 0 ? (
                  <optgroup label={t('按国家自动最快', 'Fastest by country')}>
                    {countryGroups.map((g) => (
                      <option key={g.code} value={makeCountryTargetId(g.code)}>
                        {formatCountryOption(g)}
                      </option>
                    ))}
                  </optgroup>
                ) : null}
                {nodes.length > 0 ? (
                  <optgroup label={t('指定单个节点', 'Specific node')}>
                    {nodes.map((n) => (
                      <option key={n.id} value={n.id}>{formatNodeOption(n)}</option>
                    ))}
                  </optgroup>
                ) : null}
              </select>
            </label>
            {manualTarget !== DIRECT_NODE_ID && manualTarget !== BLOCK_NODE_ID ? (
              <label className="toggle-switch" style={{ marginTop: 2 }}>
                <input
                  type="checkbox"
                  checked={manualBypassCn}
                  onChange={(e) => setManualBypassCn(e.target.checked)}
                />
                <span>
                  {t(
                    '中国大陆域名与 IP 走直连（默认不勾选：该应用全部流量均走所选出口）',
                    'Bypass Mainland China domains & IPs to Direct (unchecked by default: all traffic uses the selected outbound)',
                  )}
                </span>
              </label>
            ) : null}
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 4 }}>
              <button type="button" className="btn" onClick={() => setManualOpen(false)}>
                {t('取消', 'Cancel')}
              </button>
              <button type="submit" className="btn btn-primary">{t('保存规则', 'Save Rule')}</button>
            </div>
          </form>
        </Modal>
      ) : null}

      {/* Single shared, searchable outbound picker for every app/rule row */}
      {pickerTarget ? (
        <Modal
          id="outbound-picker-modal"
          title={t('选择出口', 'Choose Outbound')}
          subtitle={pickerTarget.kind === 'app' ? pickerTarget.app.label : pickerTarget.rule.label}
          size="lg"
          onClose={() => {
            setPickerTarget(null);
            setPickerQuery('');
          }}
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <div style={{ position: 'relative', flex: 1 }}>
                <input
                  autoFocus
                  className="input"
                  style={{ width: '100%', paddingLeft: 30 }}
                  value={pickerQuery}
                  onChange={(e) => setPickerQuery(e.target.value)}
                  placeholder={t('搜索国家、节点名称、协议或服务器…', 'Search countries, node names, protocol or servers…')}
                />
                <span style={{ position: 'absolute', left: 9, top: 8, color: 'var(--text-dim)' }}>
                  <SearchIcon size={14} />
                </span>
              </div>
              {nodes.length > 0 ? (
                <button
                  type="button"
                  className="btn btn-sm"
                  style={{ flexShrink: 0, height: 32 }}
                  onClick={() => void handleTestAllNodes()}
                >
                  {testingAll ? <span className="spinner spinner-xs" /> : <ZapIcon size={13} />}
                  {testingAll
                    ? t(
                        `测速中 ${testProgress?.completed ?? 0}/${testProgress?.total ?? nodes.length}`,
                        `Testing ${testProgress?.completed ?? 0}/${testProgress?.total ?? nodes.length}`,
                      )
                    : t('全部测速', 'Test All')}
                </button>
              ) : null}
            </div>

            <div className="drawer-list" style={{ maxHeight: 420, overflowY: 'auto', paddingRight: 4 }}>
              <div style={{ fontSize: 11, color: 'var(--text-dim)', margin: '2px 4px' }}>
                {t('基础出口', 'Base outbounds')}
              </div>
              {pickerTarget.kind === 'app'
                ? renderPickerOption(
                    UNSET_VALUE,
                    t('跟随默认出口 (不接管)', 'Follow default (unmanaged)'),
                    t('移除该软件的独立规则', 'Remove this app’s dedicated rule'),
                  )
                : null}
              {renderPickerOption(DIRECT_NODE_ID, t('直连 (本机真实 IP)', 'Direct (real local IP)'))}
              {renderPickerOption(BLOCK_NODE_ID, t('拦截联网 (Block)', 'Block network'))}
              {pickerCurrentTarget !== UNSET_VALUE && !pickerKnownTargets.has(pickerCurrentTarget)
                ? renderPickerOption(
                    pickerCurrentTarget,
                    outboundButtonLabel(pickerCurrentTarget),
                    t('当前值（已失效）', 'Current value (unavailable)'),
                  )
                : null}

              {pickerCountryMatches.length > 0 ? (
                <>
                  <div style={{ fontSize: 11, color: 'var(--text-dim)', margin: '2px 4px' }}>
                    {t('按国家自动最快', 'Fastest by country')}
                  </div>
                  {pickerCountryMatches.map((group) => {
                    const liveGroup = liveGroupByCode.get(group.code.toUpperCase());
                    const liveDelay =
                      typeof liveGroup?.activeDelayMs === 'number' && liveGroup.activeDelayMs > 0
                        ? liveGroup.activeDelayMs
                        : null;
                    const displayLatency = liveDelay ?? group.bestLatencyMs;
                    const allFailed =
                      !displayLatency &&
                      group.nodes.length > 0 &&
                      group.nodes.every((node) => Boolean(node.testError));
                    const bestName = liveGroup?.activeNodeName ?? group.fastestNode?.name;
                    const countText = t(`${group.nodes.length} 节点`, `${group.nodes.length} nodes`);
                    const hintText = bestName
                      ? `${liveGroup?.activeNodeName ? t('当前：', 'Active: ') : t('最快：', 'Fastest: ')}${bestName} · ${countText}`
                      : countText;
                    return renderPickerOption(
                      makeCountryTargetId(group.code),
                      `${group.flag} ${countryName(group.code, group.name)}`,
                      hintText,
                      renderLatencyBadge(
                        displayLatency,
                        allFailed ? t('该国家全部节点超时/不可用', 'All nodes in this country failed') : undefined,
                        Boolean(liveDelay),
                      ),
                    );
                  })}
                </>
              ) : null}

              {pickerNodeMatches.length > 0 ? (
                <>
                  <div style={{ fontSize: 11, color: 'var(--text-dim)', margin: '2px 4px' }}>
                    {t('全部节点（按延迟排序）', 'All nodes (sorted by latency)')}
                  </div>
                  {pickerNodeMatches.map((node) => {
                    const liveDelay = liveMemberDelayByNodeId.get(node.id);
                    const displayLatency =
                      typeof liveDelay === 'number' && liveDelay > 0 ? liveDelay : node.latencyMs;
                    const protoLabel = PROTOCOL_LABELS[node.protocol] ?? node.protocol.toUpperCase();
                    const hintText = `${protoLabel} · ${node.exitLocation ? `${node.exitLocation} · ` : ''}${node.server}`;
                    return renderPickerOption(
                      node.id,
                      node.name,
                      hintText,
                      renderLatencyBadge(
                        displayLatency,
                        liveDelay ? undefined : node.testError,
                        Boolean(liveDelay),
                      ),
                    );
                  })}
                </>
              ) : null}

              {pickerQuery.trim() &&
              pickerCountryMatches.length === 0 &&
              pickerNodeMatches.length === 0 ? (
                <div className="empty-state">
                  {t('没有匹配的国家或节点。', 'No matching countries or nodes.')}
                </div>
              ) : null}
            </div>
          </div>
        </Modal>
      ) : null}
    </div>
  );
}
