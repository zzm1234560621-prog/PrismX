import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { RefObject } from 'react';
import type { CountryGroup } from '../../shared/countryGroups';
import {
  detectNodeCountry,
  extractCountryCode,
  getCountryInfoByCode,
  makeCountryTargetId,
  resolveTargetNode,
} from '../../shared/countryGroups';
import { getSearchEngineDisplay, SEARCH_ENGINE_PRESETS } from '../../shared/searchEngines';
import type {
  AgentActionLogEntry,
  AgentPageSnapshot,
  AgentServerStatus,
  AiAgentSettings,
  BookmarkItem,
  BrowserSettings,
  BrowserTabState,
  DownloadItem,
  FindResultPayload,
  HistoryItem,
  InstalledExtension,
  McpServerInfo,
  ProxyNode,
  SearchEngineId,
  ViewportBounds,
} from '../../shared/types';
import { api, DIRECT_NODE_ID, HOME_URL } from '../lib/api';
import { copyText } from '../lib/clipboard';
import {
  errorMessage,
  formatClock,
  formatExit,
  formatLatency,
  formatServer,
  latencyTone,
  nodeAccent,
  PROTOCOL_LABELS,
  truncate,
} from '../lib/format';
import {
  BotIcon,
  CameraIcon,
  CheckIcon,
  CloseIcon,
  CopyIcon,
  DownloadIcon,
  GaugeIcon,
  HistoryIcon,
  LayersIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  PrinterIcon,
  PuzzleIcon,
  ReloadIcon,
  SearchIcon,
  SettingsIcon,
  ShieldIcon,
  SplitIcon,
  StarIcon,
  TranslateIcon,
  TrashIcon,
  WindowIcon,
} from '../lib/Icons';
import { useUi } from '../lib/ui';

export type RightPanelMode =
  | 'route'
  | 'menu'
  | 'bookmarks'
  | 'history'
  | 'downloads'
  | 'extensions'
  | 'ai'
  | null;

export interface BrowserWorkspaceProps {
  activeTab: BrowserTabState | null;
  splitTab: BrowserTabState | null;
  nodes: ProxyNode[];
  countryGroups: CountryGroup[];
  bookmarks: BookmarkItem[];
  history: HistoryItem[];
  downloads: DownloadItem[];
  extensions: InstalledExtension[];
  browserSettings: BrowserSettings;
  aiSettings: AiAgentSettings;
  agentStatus: AgentServerStatus;
  agentLogs: AgentActionLogEntry[];
  rightPanel: RightPanelMode;
  theme: 'light' | 'dark';
  findOpen: boolean;
  findQuery: string;
  findResult: FindResultPayload | null;
  findInputRef: RefObject<HTMLInputElement | null>;
  onSetRightPanel: (mode: RightPanelMode) => void;
  onToggleTheme: () => void;
  onTabsRefresh: () => Promise<void>;
  onStateRefresh: () => Promise<void>;
  onClearAgentLogs: () => Promise<void>;
  onDownloadsRefresh: () => Promise<void>;
  onCreateTab: (nodeId?: string, url?: string, incognito?: boolean) => Promise<void>;
  onActivateTab: (tabId: string) => Promise<void>;
  onCloseSplit: () => void;
  onToggleSplit: () => void;
  onNavigate: (urlOrQuery: string) => Promise<void>;
  onZoomChange: (zoom: number) => Promise<void>;
  onCaptureScreenshot: () => void;
  onPrint: () => void;
  onTranslate: () => void;
  onOpenFind: () => void;
  onCloseFind: () => void;
  onFindQuery: (q: string, opts?: { forward?: boolean; findNext?: boolean }) => void;
  onOpenClearData: () => void;
  onOpenSettings: (tab?: 'nodes' | 'subs' | 'core') => void;
}

const BASE_QUICK_SITES = [
  { title: 'ip.sb 出口检测', subtitle: '查看 IP 与国家城市', url: 'https://api.ip.sb/geoip' },
  { title: 'httpbin IP', subtitle: '轻量对比多标签 IP', url: 'https://httpbin.org/ip' },
  { title: 'Whoer 匿名检测', subtitle: '检测 WebRTC 与指纹', url: 'https://whoer.net/' },
];

interface HoverCardState {
  title: string;
  subLabel: string;
  targetId: string;
  node?: ProxyNode;
  rect: { left: number; top: number; bottom: number };
}

function measureRect(el: HTMLElement): ViewportBounds {
  const r = el.getBoundingClientRect();
  return {
    x: Math.max(0, Math.round(r.left)),
    y: Math.max(0, Math.round(r.top)),
    width: Math.max(0, Math.round(r.width)),
    height: Math.max(0, Math.round(r.height)),
  };
}

export default function BrowserWorkspace({
  activeTab,
  splitTab,
  nodes,
  countryGroups,
  bookmarks,
  history,
  downloads,
  extensions,
  browserSettings,
  aiSettings,
  agentStatus,
  agentLogs,
  rightPanel,
  theme,
  findOpen,
  findQuery,
  findResult,
  findInputRef,
  onSetRightPanel,
  onToggleTheme,
  onTabsRefresh,
  onStateRefresh,
  onClearAgentLogs,
  onDownloadsRefresh,
  onCreateTab,
  onActivateTab,
  onCloseSplit,
  onToggleSplit,
  onNavigate,
  onZoomChange,
  onCaptureScreenshot,
  onPrint,
  onTranslate,
  onOpenFind,
  onCloseFind,
  onFindQuery,
  onOpenClearData,
  onOpenSettings,
}: BrowserWorkspaceProps) {
  const ui = useUi();
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const splitLeftRef = useRef<HTMLDivElement | null>(null);
  const splitRightRef = useRef<HTMLDivElement | null>(null);

  const [homeQuery, setHomeQuery] = useState('');
  const [newTabMode, setNewTabMode] = useState<'country' | 'list'>('country');
  const [newTabFilter, setNewTabFilter] = useState('');

  const [drawerMode, setDrawerMode] = useState<'country' | 'node'>('country');
  const [drawerSearch, setDrawerSearch] = useState('');
  const [reloadOnSwitch, setReloadOnSwitch] = useState(true);

  const [switchingTarget, setSwitchingTarget] = useState<string | null>(null);
  const [probingIp, setProbingIp] = useState(false);
  const [clearingTab, setClearingTab] = useState(false);
  const [installingExt, setInstallingExt] = useState(false);
  const [extDragOver, setExtDragOver] = useState(false);

  const [aiPortDraft, setAiPortDraft] = useState(String(aiSettings.apiPort));
  const [cdpPortDraft, setCdpPortDraft] = useState(String(aiSettings.cdpPort));
  const [savingAi, setSavingAi] = useState(false);
  const [mcpInfo, setMcpInfo] = useState<McpServerInfo | null>(null);
  const [snapshotPreview, setSnapshotPreview] = useState<AgentPageSnapshot | null>(null);
  const [capturingSnapshot, setCapturingSnapshot] = useState(false);

  const [testProgress, setTestProgress] = useState({ running: false, completed: 0, total: 0 });
  const [hoverCard, setHoverCard] = useState<HoverCardState | null>(null);
  const hoverTimerRef = useRef<number | null>(null);
  const [probingHoverIds, setProbingHoverIds] = useState<Record<string, boolean>>({});

  const isSplit = Boolean(splitTab && activeTab && splitTab.id !== activeTab.id);
  const isHome = !isSplit && (!activeTab || activeTab.url === HOME_URL);
  const searchDisplay = useMemo(
    () => getSearchEngineDisplay(browserSettings),
    [browserSettings],
  );
  const quickSites = useMemo(
    () => [
      ...BASE_QUICK_SITES,
      {
        title: `${searchDisplay.name} 搜索`,
        subtitle: '当前默认搜索引擎',
        url: searchDisplay.homeUrl,
      },
    ],
    [searchDisplay.name, searchDisplay.homeUrl],
  );

  useEffect(() => {
    const off = api.onTestProgress((progress) => setTestProgress(progress));
    return () => off();
  }, []);

  useEffect(() => {
    setAiPortDraft(String(aiSettings.apiPort));
    setCdpPortDraft(String(aiSettings.cdpPort));
  }, [aiSettings.apiPort, aiSettings.cdpPort]);

  useEffect(() => {
    if (rightPanel !== 'ai') return;
    void api.getMcpServerInfo().then(setMcpInfo).catch(() => {});
  }, [rightPanel, agentStatus.port, agentStatus.cdpPort, aiSettings.requireAuth, aiSettings.authToken]);

  // 同步单视图 / 分屏视口边界到 Electron WebContentsView
  useEffect(() => {
    if (isSplit) {
      const leftEl = splitLeftRef.current;
      const rightEl = splitRightRef.current;
      if (!leftEl || !rightEl) return;
      const pushSplit = () => {
        void api.setSplitBounds(measureRect(leftEl), measureRect(rightEl)).catch(() => {});
      };
      pushSplit();
      const ro = new ResizeObserver(pushSplit);
      ro.observe(leftEl);
      ro.observe(rightEl);
      window.addEventListener('resize', pushSplit);
      return () => {
        ro.disconnect();
        window.removeEventListener('resize', pushSplit);
      };
    }

    const el = viewportRef.current;
    if (!el) return;
    const pushBounds = () => {
      void api.setBrowserBounds(measureRect(el)).catch(() => {});
    };
    pushBounds();
    const ro = new ResizeObserver(pushBounds);
    ro.observe(el);
    window.addEventListener('resize', pushBounds);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', pushBounds);
    };
  }, [isSplit, rightPanel, findOpen, activeTab?.id, splitTab?.id, isHome]);

  const activeResolvedNode = useMemo(
    () => (activeTab ? resolveTargetNode(nodes, activeTab.nodeId) : undefined),
    [activeTab, nodes],
  );

  // 打开路线抽屉时若当前节点缺少真实出口 IP，自动触发后台探测
  useEffect(() => {
    if (rightPanel !== 'route' || !activeResolvedNode || activeResolvedNode.exitIp || probingIp) {
      return;
    }
    let cancelled = false;
    setProbingIp(true);
    void api
      .lookupNodeExitIp(activeResolvedNode.id)
      .then(() => onStateRefresh())
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setProbingIp(false);
      });
    return () => {
      cancelled = true;
    };
  }, [rightPanel, activeResolvedNode?.id, activeResolvedNode?.exitIp]);

  // 当 nodes 更新时同步悬停卡片中展示的节点信息
  const hoveredLatestNode = useMemo(() => {
    if (!hoverCard) return undefined;
    if (hoverCard.node) {
      return nodes.find((n) => n.id === hoverCard.node!.id) ?? hoverCard.node;
    }
    return resolveTargetNode(nodes, hoverCard.targetId);
  }, [hoverCard, nodes]);

  const handlePillEnter = (
    el: HTMLElement,
    title: string,
    subLabel: string,
    targetId: string,
    node?: ProxyNode | null,
  ) => {
    if (hoverTimerRef.current) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    const resolvedHoverNode = node ?? undefined;
    const rect = el.getBoundingClientRect();
    setHoverCard({
      title,
      subLabel,
      targetId,
      node: resolvedHoverNode,
      rect: {
        left: Math.max(12, Math.min(window.innerWidth - 292, rect.left)),
        top: rect.top,
        bottom: rect.bottom,
      },
    });

    const targetNode = resolvedHoverNode ?? resolveTargetNode(nodes, targetId);
    if (targetNode && !targetNode.exitIp && !probingHoverIds[targetNode.id]) {
      hoverTimerRef.current = window.setTimeout(() => {
        setProbingHoverIds((prev) => ({ ...prev, [targetNode.id]: true }));
        void api
          .lookupNodeExitIp(targetNode.id)
          .then(() => onStateRefresh())
          .catch(() => {})
          .finally(() => {
            setProbingHoverIds((prev) => ({ ...prev, [targetNode.id]: false }));
          });
      }, 200);
    }
  };

  const handlePillLeave = () => {
    if (hoverTimerRef.current) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    setHoverCard(null);
  };

  const applyRouteTarget = async (targetId: string) => {
    if (!activeTab) {
      await onCreateTab(targetId);
      return;
    }
    setSwitchingTarget(targetId);
    try {
      await api.setTabNode(activeTab.id, targetId);
      if (reloadOnSwitch && activeTab.url !== HOME_URL) {
        await api.reloadTab(activeTab.id);
      }
      await Promise.all([onTabsRefresh(), onStateRefresh()]);
      const code = extractCountryCode(targetId);
      if (targetId === DIRECT_NODE_ID) {
        ui.notify('当前标签页已切换为直连', 'success');
      } else if (code) {
        const picked = resolveTargetNode(nodes, targetId);
        const info = getCountryInfoByCode(code);
        ui.notify(
          `${info.flag} ${info.name}（自动最快: ${picked?.name ?? '待测速'}）`,
          'success',
        );
      } else {
        const node = nodes.find((n) => n.id === targetId);
        ui.notify(`已切换出口：${node?.name ?? targetId}`, 'success');
      }
    } catch (err) {
      ui.notify(`切换失败：${errorMessage(err)}`, 'error');
    } finally {
      setSwitchingTarget(null);
    }
  };

  const handleProbeActiveIp = async () => {
    if (!activeTab || probingIp) return;
    const resolved = resolveTargetNode(nodes, activeTab.nodeId);
    if (!resolved) {
      ui.notify('直连模式或无效节点无需测试代理出口 IP', 'info');
      return;
    }
    setProbingIp(true);
    try {
      const updated = await api.testNode(resolved.id);
      await onStateRefresh();
      if (!updated) {
        ui.notify('节点不存在', 'error');
      } else if (updated.testError) {
        ui.notify(`探测失败：${updated.testError}`, 'error');
      } else {
        ui.notify(
          `节点正常 (${formatLatency(updated.latencyMs)})，出口 IP: ${updated.exitIp ?? '未返回'}`,
          'success',
        );
      }
    } catch (err) {
      ui.notify(`探测失败：${errorMessage(err)}`, 'error');
    } finally {
      setProbingIp(false);
    }
  };

  const handleClearTabData = async () => {
    if (!activeTab || clearingTab) return;
    setClearingTab(true);
    try {
      await api.clearTabData(activeTab.id);
      if (activeTab.url !== HOME_URL) {
        await api.reloadTab(activeTab.id);
      }
      await onTabsRefresh();
      ui.notify('已清空该标签页的 Cookie 与存储', 'success');
    } catch (err) {
      ui.notify(`清空失败：${errorMessage(err)}`, 'error');
    } finally {
      setClearingTab(false);
    }
  };

  const handleBatchSpeedTest = async () => {
    if (testProgress.running) {
      await api.cancelTestAll();
      return;
    }
    if (nodes.length === 0) {
      ui.notify('请先在“设置”里导入代理节点或订阅链接', 'info');
      onOpenSettings('nodes');
      return;
    }
    try {
      const updated = await api.testAllNodes();
      await onStateRefresh();
      const ok = updated.filter((n) => !n.testError && typeof n.latencyMs === 'number');
      ui.notify(`测速与 IP 检测完成：${ok.length}/${updated.length} 个可用`, 'success');
    } catch (err) {
      ui.notify(`测速失败：${errorMessage(err)}`, 'error');
    }
  };

  const filteredNewTabNodes = useMemo(() => {
    const q = newTabFilter.trim().toLowerCase();
    const list = q
      ? nodes.filter(
          (n) =>
            n.name.toLowerCase().includes(q) ||
            n.server.toLowerCase().includes(q) ||
            (n.exitIp ?? '').toLowerCase().includes(q),
        )
      : [...nodes];
    return list.sort((a, b) => {
      const la = typeof a.latencyMs === 'number' && !a.testError ? a.latencyMs : Number.MAX_SAFE_INTEGER;
      const lb = typeof b.latencyMs === 'number' && !b.testError ? b.latencyMs : Number.MAX_SAFE_INTEGER;
      if (la !== lb) return la - lb;
      return a.name.localeCompare(b.name);
    });
  }, [newTabFilter, nodes]);

  const filteredDrawerNodes = useMemo(() => {
    const q = drawerSearch.trim().toLowerCase();
    const list = q
      ? nodes.filter(
          (n) =>
            n.name.toLowerCase().includes(q) ||
            n.server.toLowerCase().includes(q) ||
            (n.exitIp ?? '').toLowerCase().includes(q),
        )
      : [...nodes];
    return list.sort((a, b) => {
      const la = typeof a.latencyMs === 'number' && !a.testError ? a.latencyMs : Number.MAX_SAFE_INTEGER;
      const lb = typeof b.latencyMs === 'number' && !b.testError ? b.latencyMs : Number.MAX_SAFE_INTEGER;
      if (la !== lb) return la - lb;
      return a.name.localeCompare(b.name);
    });
  }, [drawerSearch, nodes]);

  const activeTargetCode = activeTab ? extractCountryCode(activeTab.nodeId) : null;
  const activeModeLabel = !activeTab || activeTab.nodeId === DIRECT_NODE_ID
    ? '直连（本机网络）'
    : activeTargetCode
      ? `${getCountryInfoByCode(activeTargetCode).code} ${getCountryInfoByCode(activeTargetCode).name} · 自动最快`
      : '固定单节点';

  const hoverAnchorTop = hoverCard
    ? hoverCard.rect.bottom + 140 > window.innerHeight
      ? Math.max(12, hoverCard.rect.top - 134)
      : hoverCard.rect.bottom + 8
    : 0;

  return (
    <div className="browser-body">
      {/* Main Viewport Column */}
      <div className="viewport-col">
        {findOpen && activeTab && activeTab.url !== HOME_URL ? (
          <div className="findbar">
            <SearchIcon size={14} />
            <input
              ref={findInputRef}
              value={findQuery}
              onChange={(e) => onFindQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  onFindQuery(findQuery, { forward: !e.shiftKey, findNext: true });
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  onCloseFind();
                }
              }}
              placeholder="在当前页面中查找文本…"
            />
            <span className="findbar-count">
              {findResult ? `${findResult.activeMatchOrdinal}/${findResult.matches}` : '0/0'}
            </span>
            <button
              type="button"
              className="icon-btn"
              title="上一个 (Shift+Enter)"
              onClick={() => onFindQuery(findQuery, { forward: false, findNext: true })}
            >
              ↑
            </button>
            <button
              type="button"
              className="icon-btn"
              title="下一个 (Enter)"
              onClick={() => onFindQuery(findQuery, { forward: true, findNext: true })}
            >
              ↓
            </button>
            <button type="button" className="icon-btn" title="关闭查找 (Esc)" onClick={onCloseFind}>
              <CloseIcon size={13} />
            </button>
          </div>
        ) : null}

        {isSplit && activeTab && splitTab ? (
          <div className="split-container">
            <div className="split-pane is-focused">
              <div className="split-pane-bar">
                <span className="split-pane-title">{activeTab.title || '新标签页'}</span>
                <span className="tab-route-badge">
                  {activeTab.nodeId === DIRECT_NODE_ID ? '直连' : truncate(activeResolvedNode?.name ?? '节点', 10)}
                </span>
              </div>
              <div id="pane-left" ref={splitLeftRef} className="split-pane-view">
                {activeTab.url === HOME_URL ? (
                  <div className="empty-state">左侧标签页处于新标签页，可在上方地址栏输入网址浏览</div>
                ) : null}
              </div>
            </div>

            <div className="split-pane">
              <div className="split-pane-bar">
                <button
                  type="button"
                  className="split-pane-focus-btn"
                  onClick={() => void onActivateTab(splitTab.id)}
                  title="点击切换主焦点到此标签页"
                >
                  {splitTab.title || '右侧标签页'}
                </button>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <span className="tab-route-badge">
                    {splitTab.nodeId === DIRECT_NODE_ID
                      ? '直连'
                      : truncate(resolveTargetNode(nodes, splitTab.nodeId)?.name ?? '节点', 10)}
                  </span>
                  <button type="button" className="icon-btn" title="退出分屏" onClick={onCloseSplit}>
                    <CloseIcon size={12} />
                  </button>
                </div>
              </div>
              <div id="pane-right" ref={splitRightRef} className="split-pane-view">
                {splitTab.url === HOME_URL ? (
                  <div className="empty-state">右侧分屏标签页处于新标签页</div>
                ) : null}
              </div>
            </div>
          </div>
        ) : (
          <div id="browser-viewport" ref={viewportRef}>
            {isHome ? (
              <div className="newtab-page">
                <div className="newtab-inner">
                  <div className="newtab-brand">
                    <div className="newtab-logo">PX</div>
                    <h1>PrismX 棱镜工作台</h1>
                    <p>
                      当前标签页出口：
                      <strong style={{ color: 'var(--text)' }}>
                        {activeTab?.nodeId === DIRECT_NODE_ID
                          ? ' 直连 (本机 IP)'
                          : ` ${activeModeLabel}${
                              activeResolvedNode
                                ? ` · ${activeResolvedNode.name}${
                                    activeResolvedNode.exitIp ? ` · ${activeResolvedNode.exitIp}` : ''
                                  }`
                                : ''
                            }`}
                      </strong>
                    </p>
                  </div>

                  <form
                    className="newtab-search"
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (homeQuery.trim()) {
                        void onNavigate(homeQuery);
                        setHomeQuery('');
                      }
                    }}
                  >
                    <SearchIcon size={17} />
                    <input
                      value={homeQuery}
                      onChange={(e) => setHomeQuery(e.target.value)}
                      placeholder={`在 ${searchDisplay.name} 上搜索，或输入网址…`}
                    />
                    <select
                      className="select"
                      aria-label="切换默认搜索引擎"
                      title="切换默认搜索引擎"
                      style={{
                        height: 28,
                        fontSize: 12,
                        border: 'none',
                        background: 'var(--surface-0)',
                        color: 'var(--text-soft)',
                        borderRadius: 99,
                        padding: '0 8px',
                      }}
                      value={browserSettings?.searchEngine ?? 'bing'}
                      onChange={(e) => {
                        const next = e.target.value as SearchEngineId;
                        void api.updateBrowserSettings({ searchEngine: next }).then(() => onStateRefresh());
                      }}
                    >
                      <option value="bing">{SEARCH_ENGINE_PRESETS.bing.label}</option>
                      <option value="google">{SEARCH_ENGINE_PRESETS.google.label}</option>
                      <option value="duckduckgo">{SEARCH_ENGINE_PRESETS.duckduckgo.label}</option>
                      <option value="baidu">{SEARCH_ENGINE_PRESETS.baidu.label}</option>
                      {browserSettings?.searchEngine === 'custom' ? (
                        <option value="custom">{SEARCH_ENGINE_PRESETS.custom.label}</option>
                      ) : null}
                    </select>
                    <button type="submit" className="btn btn-primary btn-sm">
                      前往
                    </button>
                  </form>

                  <section className="newtab-section">
                    <div className="newtab-section-head">
                      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                        <h2>节点选择（悬停查看真实出口 IP）</h2>
                        <div className="seg-tabs" role="tablist">
                          <button
                            type="button"
                            className={`seg-tab${newTabMode === 'country' ? ' is-active' : ''}`}
                            onClick={() => setNewTabMode('country')}
                          >
                            按国家归类
                          </button>
                          <button
                            type="button"
                            className={`seg-tab${newTabMode === 'list' ? ' is-active' : ''}`}
                            onClick={() => setNewTabMode('list')}
                          >
                            显示全部节点 ({nodes.length})
                          </button>
                        </div>
                      </div>

                      <div className="action-row">
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() => void handleBatchSpeedTest()}
                        >
                          <GaugeIcon size={14} />
                          <span>
                            {testProgress.running
                              ? `停止测速 (${testProgress.completed}/${testProgress.total})`
                              : '并行测速 + 查 IP'}
                          </span>
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => onOpenSettings('nodes')}
                        >
                          管理节点 ({nodes.length})
                        </button>
                      </div>
                    </div>

                    {newTabMode === 'country' ? (
                      <div className="country-grid">
                        <button
                          type="button"
                          className={`country-pill${activeTab?.nodeId === DIRECT_NODE_ID ? ' is-active' : ''}`}
                          onClick={() => void applyRouteTarget(DIRECT_NODE_ID)}
                        >
                          <span className="cc-badge">LOC</span>
                          <span>直连 (本机 IP)</span>
                        </button>

                        {countryGroups.map((group) => {
                          const targetId = makeCountryTargetId(group.code);
                          const isSelected = activeTab?.nodeId === targetId;
                          const fastLatency = group.fastestNode?.latencyMs;
                          const fastIp = group.fastestNode?.exitIp;
                          return (
                            <button
                              key={group.code}
                              type="button"
                              className={`country-pill${isSelected ? ' is-active' : ''}`}
                              onClick={() => void applyRouteTarget(targetId)}
                              onMouseEnter={(e) =>
                                handlePillEnter(
                                  e.currentTarget,
                                  `${group.name} (${group.nodes.length} 个节点 · 自动最快)`,
                                  group.fastestNode ? `最优节点: ${group.fastestNode.name}` : '待测速',
                                  targetId,
                                  group.fastestNode,
                                )
                              }
                              onMouseLeave={handlePillLeave}
                            >
                              <span className="cc-badge">{group.code}</span>
                              <span>{group.name}</span>
                              <span className="country-count">
                                {typeof fastLatency === 'number'
                                  ? `${formatLatency(fastLatency)}${fastIp ? ` · ${fastIp}` : ''}`
                                  : `${group.nodes.length}节点`}
                              </span>
                            </button>
                          );
                        })}

                        {countryGroups.length === 0 ? (
                          <div className="empty-inline" style={{ padding: '10px 4px', border: 'none' }}>
                            尚未导入节点，点击右上角「设置」添加代理节点或订阅链接。
                          </div>
                        ) : null}
                      </div>
                    ) : (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                        <input
                          value={newTabFilter}
                          onChange={(e) => setNewTabFilter(e.target.value)}
                          placeholder={`搜索全部 ${nodes.length} 个节点（名称 / 国家 / 域名 / 出口 IP）…`}
                          style={{ maxWidth: 420 }}
                        />
                        <div className="country-grid" style={{ maxHeight: 280, overflowY: 'auto', paddingRight: 4 }}>
                          <button
                            type="button"
                            className={`country-pill${activeTab?.nodeId === DIRECT_NODE_ID ? ' is-active' : ''}`}
                            onClick={() => void applyRouteTarget(DIRECT_NODE_ID)}
                          >
                            <span className="cc-badge">LOC</span>
                            <span>直连 (本机 IP)</span>
                          </button>

                          {filteredNewTabNodes.map((node) => {
                            const isSelected = activeTab?.nodeId === node.id;
                            const badge = detectNodeCountry(node)?.code ?? node.protocol.slice(0, 3).toUpperCase();
                            return (
                              <button
                                key={node.id}
                                type="button"
                                className={`country-pill${isSelected ? ' is-active' : ''}`}
                                onClick={() => void applyRouteTarget(node.id)}
                                onMouseEnter={(e) =>
                                  handlePillEnter(
                                    e.currentTarget,
                                    node.name,
                                    `${PROTOCOL_LABELS[node.protocol]} · ${formatServer(node)}`,
                                    node.id,
                                    node,
                                  )
                                }
                                onMouseLeave={handlePillLeave}
                              >
                                <span className="cc-badge">{badge}</span>
                                <span>{truncate(node.name, 24)}</span>
                                <span className={`country-count ${latencyTone(node.latencyMs)}`}>
                                  {node.testError
                                    ? '超时'
                                    : typeof node.latencyMs === 'number'
                                      ? `${formatLatency(node.latencyMs)}${node.exitIp ? ` · ${node.exitIp}` : ''}`
                                      : node.exitIp || PROTOCOL_LABELS[node.protocol]}
                                </span>
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </section>

                  <section className="newtab-section">
                    <div className="newtab-section-head">
                      <h2>快速访问与 IP 验证</h2>
                    </div>
                    <div className="quick-tiles">
                      {quickSites.map((site) => (
                        <button
                          key={site.url}
                          type="button"
                          className="quick-tile"
                          onClick={() => void onNavigate(site.url)}
                        >
                          <div className="quick-tile-title">{site.title}</div>
                          <div className="quick-tile-sub">{site.subtitle}</div>
                        </button>
                      ))}
                    </div>
                  </section>
                </div>
              </div>
            ) : null}
          </div>
        )}
      </div>

      {/* Floating Exit-IP Hover Card */}
      {hoverCard && isHome ? (
        <div
          className="exit-hover-card"
          style={{ left: hoverCard.rect.left, top: hoverAnchorTop }}
        >
          <div style={{ fontWeight: 600, fontSize: 13 }}>{hoverCard.title}</div>
          <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 2 }}>{hoverCard.subLabel}</div>
          <div className="exit-hover-ip" style={{ marginTop: 6 }}>
            {hoveredLatestNode?.exitIp ? (
              <span>
                出口 IP: <strong>{hoveredLatestNode.exitIp}</strong>
                {hoveredLatestNode.exitLocation ? ` (${hoveredLatestNode.exitLocation})` : ''}
              </span>
            ) : hoveredLatestNode && probingHoverIds[hoveredLatestNode.id] ? (
              <span>正在探测真实出口 IP…</span>
            ) : hoveredLatestNode?.testError ? (
              <span style={{ color: 'var(--danger)' }}>探测失败: {truncate(hoveredLatestNode.testError, 32)}</span>
            ) : (
              <span>正在准备出口 IP 信息…</span>
            )}
          </div>
        </div>
      ) : null}

      {/* Edge-style Right Side Panel (in-flow so WebContentsView shrinks without occlusion) */}
      {rightPanel ? (
        <aside className="proxy-drawer">
          {rightPanel === 'route' ? (
            <>
              <div className="drawer-head">
                <h3>标签页出口与隔离</h3>
                <button
                  type="button"
                  className="icon-btn"
                  title="关闭"
                  onClick={() => onSetRightPanel(null)}
                >
                  <CloseIcon size={15} />
                </button>
              </div>

              <div className="drawer-body">
                <div className="drawer-box">
                  <div className="kv-row">
                    <span>出口模式</span>
                    <strong>{activeModeLabel}</strong>
                  </div>
                  <div className="kv-row">
                    <span>实际节点</span>
                    <strong>
                      {activeTab?.nodeId === DIRECT_NODE_ID
                        ? '本机网络'
                        : truncate(activeResolvedNode?.name ?? '未找到可用节点', 22)}
                    </strong>
                  </div>
                  {activeResolvedNode ? (
                    <>
                      <div className="kv-row">
                        <span>协议 / 端口</span>
                        <span className="mono">
                          {PROTOCOL_LABELS[activeResolvedNode.protocol]} · {formatServer(activeResolvedNode)}
                        </span>
                      </div>
                      <div className="kv-row">
                        <span>出口 IP</span>
                        <span className="mono">
                          {activeResolvedNode.exitIp
                            ? formatExit(activeResolvedNode)
                            : probingIp
                              ? '自动查询中…'
                              : '未查 IP'}
                        </span>
                      </div>
                    </>
                  ) : null}

                  <div className="drawer-badges">
                    <span className="badge badge-success">
                      <ShieldIcon size={11} /> {activeTab?.incognito ? '隐私无痕' : '独立 Cookie'}
                    </span>
                    <span className="badge badge-success">
                      <LayersIcon size={11} /> WebRTC 防泄漏
                    </span>
                  </div>

                  <div className="drawer-btn-row">
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={probingIp || !activeResolvedNode}
                      onClick={() => void handleProbeActiveIp()}
                    >
                      <GaugeIcon size={13} />
                      <span>{probingIp ? '查询中…' : '测速查 IP'}</span>
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      disabled={clearingTab || !activeTab}
                      onClick={() => void handleClearTabData()}
                    >
                      <TrashIcon size={13} />
                      <span>清空数据</span>
                    </button>
                  </div>
                </div>

                <div className="seg-tabs" role="tablist">
                  <button
                    type="button"
                    className={`seg-tab${drawerMode === 'country' ? ' is-active' : ''}`}
                    onClick={() => setDrawerMode('country')}
                  >
                    按国家最快
                  </button>
                  <button
                    type="button"
                    className={`seg-tab${drawerMode === 'node' ? ' is-active' : ''}`}
                    onClick={() => setDrawerMode('node')}
                  >
                    单节点 ({nodes.length})
                  </button>
                </div>

                {drawerMode === 'node' ? (
                  <input
                    value={drawerSearch}
                    onChange={(e) => setDrawerSearch(e.target.value)}
                    placeholder="过滤节点名称 / 服务器 / IP…"
                  />
                ) : null}

                <label className="drawer-toggle">
                  <input
                    type="checkbox"
                    checked={reloadOnSwitch}
                    onChange={(e) => setReloadOnSwitch(e.target.checked)}
                  />
                  <span>切换出口后自动刷新页面</span>
                </label>

                <div className="drawer-list">
                  <div
                    className={`drawer-row${activeTab?.nodeId === DIRECT_NODE_ID ? ' is-selected' : ''}`}
                  >
                    <button
                      type="button"
                      className="drawer-row-main"
                      disabled={switchingTarget === DIRECT_NODE_ID}
                      onClick={() => void applyRouteTarget(DIRECT_NODE_ID)}
                    >
                      <span className="drawer-row-name">
                        <span className="cc-badge" style={{ marginRight: 6 }}>LOC</span>
                        直连 (本机 IP)
                      </span>
                      {activeTab?.nodeId === DIRECT_NODE_ID ? <CheckIcon size={14} /> : null}
                    </button>
                    <button
                      type="button"
                      className="icon-btn"
                      title="用直连新建标签页"
                      onClick={() => void onCreateTab(DIRECT_NODE_ID)}
                    >
                      <PlusIcon size={13} />
                    </button>
                  </div>

                  {drawerMode === 'country'
                    ? countryGroups.map((group) => {
                        const targetId = makeCountryTargetId(group.code);
                        const isCur = activeTab?.nodeId === targetId;
                        const fast = group.fastestNode;
                        return (
                          <div key={group.code} className={`drawer-row${isCur ? ' is-selected' : ''}`}>
                            <button
                              type="button"
                              className="drawer-row-main"
                              disabled={switchingTarget === targetId}
                              onClick={() => void applyRouteTarget(targetId)}
                            >
                              <span className="drawer-row-name">
                                <span className="cc-badge" style={{ marginRight: 6 }}>{group.code}</span>
                                <span>{group.name}</span>
                                <span style={{ color: 'var(--text-subtle)', marginLeft: 5, fontSize: 11.5 }}>
                                  ({group.nodes.length})
                                </span>
                              </span>
                              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                                {fast ? (
                                  <span className={`pill-latency ${latencyTone(fast.latencyMs)}`}>
                                    {fast.exitIp ? fast.exitIp : formatLatency(fast.latencyMs)}
                                  </span>
                                ) : null}
                                {isCur ? <CheckIcon size={14} /> : null}
                              </span>
                            </button>
                            <button
                              type="button"
                              className="icon-btn"
                              title={`用 ${group.name} 最快节点新建标签页`}
                              onClick={() => void onCreateTab(targetId)}
                            >
                              <PlusIcon size={13} />
                            </button>
                          </div>
                        );
                      })
                    : filteredDrawerNodes.map((node) => {
                        const isCur = activeTab?.nodeId === node.id;
                        return (
                          <div key={node.id} className={`drawer-row${isCur ? ' is-selected' : ''}`}>
                            <button
                              type="button"
                              className="drawer-row-main"
                              disabled={switchingTarget === node.id}
                              onClick={() => void applyRouteTarget(node.id)}
                            >
                              <span className="drawer-row-name">
                                <span
                                  className="node-dot"
                                  style={{ background: nodeAccent(node.id).color, marginRight: 6 }}
                                />
                                {truncate(node.name, 20)}
                              </span>
                              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                                <span className={`pill-latency ${latencyTone(node.latencyMs)}`}>
                                  {node.exitIp
                                    ? `${formatLatency(node.latencyMs)} · ${node.exitIp}`
                                    : formatLatency(node.latencyMs)}
                                </span>
                                {isCur ? <CheckIcon size={14} /> : null}
                              </span>
                            </button>
                            <button
                              type="button"
                              className="icon-btn"
                              title={`用 ${node.name} 新建标签页`}
                              onClick={() => void onCreateTab(node.id)}
                            >
                              <PlusIcon size={13} />
                            </button>
                          </div>
                        );
                      })}
                </div>
              </div>
            </>
          ) : rightPanel === 'menu' ? (
            <>
              <div className="drawer-head">
                <h3>设置及其他</h3>
                <button
                  type="button"
                  className="icon-btn"
                  title="关闭"
                  onClick={() => onSetRightPanel(null)}
                >
                  <CloseIcon size={15} />
                </button>
              </div>
              <div className="drawer-body">
                <div className="edge-menu-list">
                  <button
                    type="button"
                    className="edge-menu-item"
                    onClick={() => {
                      void onCreateTab();
                      onSetRightPanel(null);
                    }}
                  >
                    <span className="edge-menu-left">
                      <PlusIcon size={15} />
                      <span>新建标签页</span>
                    </span>
                    <span className="edge-menu-kbd">Ctrl+T</span>
                  </button>

                  <button
                    type="button"
                    className="edge-menu-item"
                    onClick={() => {
                      void api.createNewWindow();
                      onSetRightPanel(null);
                    }}
                  >
                    <span className="edge-menu-left">
                      <WindowIcon size={15} />
                      <span>新建窗口</span>
                    </span>
                    <span className="edge-menu-kbd">Ctrl+N</span>
                  </button>

                  <button
                    type="button"
                    className="edge-menu-item"
                    onClick={() => {
                      void onCreateTab(undefined, undefined, true);
                      onSetRightPanel(null);
                    }}
                  >
                    <span className="edge-menu-left">
                      <ShieldIcon size={15} />
                      <span>新建 InPrivate 隐私标签页</span>
                    </span>
                    <span className="edge-menu-kbd">Ctrl+Shift+N</span>
                  </button>

                  <div className="edge-menu-sep" />

                  <div className="edge-zoom-row">
                    <span>缩放</span>
                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={!activeTab}
                        onClick={() => activeTab && void onZoomChange((activeTab.zoomFactor ?? 1) - 0.1)}
                      >
                        −
                      </button>
                      <span className="mono" style={{ minWidth: 44, textAlign: 'center' }}>
                        {Math.round((activeTab?.zoomFactor ?? 1) * 100)}%
                      </span>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={!activeTab}
                        onClick={() => activeTab && void onZoomChange((activeTab.zoomFactor ?? 1) + 0.1)}
                      >
                        +
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        title="切换全屏 (F11)"
                        onClick={() => void api.windowToggleFullscreen()}
                      >
                        ⛶
                      </button>
                    </div>
                  </div>

                  <div className="edge-menu-sep" />

                  <button
                    type="button"
                    className="edge-menu-item"
                    onClick={() => onSetRightPanel('bookmarks')}
                  >
                    <span className="edge-menu-left">
                      <StarIcon size={15} />
                      <span>收藏夹 ({bookmarks.length})</span>
                    </span>
                    <span className="edge-menu-kbd">Ctrl+Shift+O</span>
                  </button>

                  <button
                    type="button"
                    className="edge-menu-item"
                    onClick={() => onSetRightPanel('history')}
                  >
                    <span className="edge-menu-left">
                      <HistoryIcon size={15} />
                      <span>历史记录</span>
                    </span>
                    <span className="edge-menu-kbd">Ctrl+H</span>
                  </button>

                  <button
                    type="button"
                    className="edge-menu-item"
                    onClick={() => onSetRightPanel('downloads')}
                  >
                    <span className="edge-menu-left">
                      <DownloadIcon size={15} />
                      <span>下载内容 ({downloads.length})</span>
                    </span>
                    <span className="edge-menu-kbd">Ctrl+J</span>
                  </button>

                  <button
                    type="button"
                    className="edge-menu-item"
                    onClick={() => onSetRightPanel('extensions')}
                  >
                    <span className="edge-menu-left">
                      <PuzzleIcon size={15} />
                      <span>扩展程序 ({extensions.length})</span>
                    </span>
                    <span className="edge-menu-kbd">.zip / .crx</span>
                  </button>

                  <button
                    type="button"
                    className="edge-menu-item"
                    onClick={() => onSetRightPanel('ai')}
                  >
                    <span className="edge-menu-left">
                      <BotIcon size={15} />
                      <span>AI Agent 控制与 MCP</span>
                    </span>
                    <span className="edge-menu-kbd">
                      {agentStatus.paused ? '已暂停' : agentStatus.running ? `:${agentStatus.port}` : '已关闭'}
                    </span>
                  </button>

                  <div className="edge-menu-sep" />

                  <button
                    type="button"
                    className="edge-menu-item"
                    onClick={() => {
                      onSetRightPanel(null);
                      onOpenClearData();
                    }}
                  >
                    <span className="edge-menu-left">
                      <TrashIcon size={15} />
                      <span>删除浏览数据</span>
                    </span>
                    <span className="edge-menu-kbd">Ctrl+Shift+Del</span>
                  </button>

                  <button
                    type="button"
                    className="edge-menu-item"
                    onClick={() => {
                      onSetRightPanel(null);
                      onPrint();
                    }}
                  >
                    <span className="edge-menu-left">
                      <PrinterIcon size={15} />
                      <span>打印</span>
                    </span>
                    <span className="edge-menu-kbd">Ctrl+P</span>
                  </button>

                  <button
                    type="button"
                    className="edge-menu-item"
                    onClick={() => {
                      onSetRightPanel(null);
                      onTranslate();
                    }}
                  >
                    <span className="edge-menu-left">
                      <TranslateIcon size={15} />
                      <span>翻译网页</span>
                    </span>
                    <span className="edge-menu-kbd">中文</span>
                  </button>

                  <button
                    type="button"
                    className="edge-menu-item"
                    onClick={() => {
                      onSetRightPanel(null);
                      onToggleSplit();
                    }}
                  >
                    <span className="edge-menu-left">
                      <SplitIcon size={15} />
                      <span>{isSplit ? '退出分屏' : '分屏'}</span>
                    </span>
                    <span className="edge-menu-kbd">双标签</span>
                  </button>

                  <button
                    type="button"
                    className="edge-menu-item"
                    onClick={() => {
                      onSetRightPanel(null);
                      onCaptureScreenshot();
                    }}
                  >
                    <span className="edge-menu-left">
                      <CameraIcon size={15} />
                      <span>网页截图</span>
                    </span>
                    <span className="edge-menu-kbd">Ctrl+Shift+S</span>
                  </button>

                  <button
                    type="button"
                    className="edge-menu-item"
                    onClick={() => {
                      onSetRightPanel(null);
                      onOpenFind();
                    }}
                  >
                    <span className="edge-menu-left">
                      <SearchIcon size={15} />
                      <span>在页面上查找</span>
                    </span>
                    <span className="edge-menu-kbd">Ctrl+F</span>
                  </button>

                  <div className="edge-menu-sep" />

                  <button type="button" className="edge-menu-item" onClick={onToggleTheme}>
                    <span className="edge-menu-left">
                      <span>{theme === 'light' ? '🌙' : '☀️'}</span>
                      <span>{theme === 'light' ? '切换到深色外观' : '切换到浅色外观'}</span>
                    </span>
                  </button>

                  <button
                    type="button"
                    className="edge-menu-item"
                    onClick={() => {
                      onSetRightPanel(null);
                      onOpenSettings('nodes');
                    }}
                  >
                    <span className="edge-menu-left">
                      <SettingsIcon size={15} />
                      <span>设置与节点订阅 ({nodes.length})</span>
                    </span>
                  </button>

                  <div className="edge-menu-sep" />

                  <button
                    type="button"
                    className="edge-menu-item"
                    onClick={() => void api.windowClose()}
                  >
                    <span className="edge-menu-left">
                      <CloseIcon size={15} />
                      <span>关闭 PrismX 棱镜工作台</span>
                    </span>
                  </button>
                </div>
              </div>
            </>
          ) : rightPanel === 'extensions' ? (
            <>
              <div className="drawer-head">
                <h3>扩展程序 ({extensions.length})</h3>
                <button
                  type="button"
                  className="icon-btn"
                  title="关闭"
                  onClick={() => onSetRightPanel(null)}
                >
                  <CloseIcon size={15} />
                </button>
              </div>
              <div className="drawer-body">
                <div className="drawer-btn-row">
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={installingExt}
                    onClick={async () => {
                      setInstallingExt(true);
                      try {
                        const added = await api.installExtensionZip();
                        if (added) {
                          await onStateRefresh();
                          ui.notify(`已安装扩展：${added.name} v${added.version}`, 'success');
                        }
                      } catch (err) {
                        ui.notify(`安装失败：${errorMessage(err)}`, 'error');
                      } finally {
                        setInstallingExt(false);
                      }
                    }}
                  >
                    <PuzzleIcon size={13} />
                    <span>{installingExt ? '安装中…' : '导入 .zip / .crx'}</span>
                  </button>

                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={installingExt}
                    onClick={async () => {
                      setInstallingExt(true);
                      try {
                        const added = await api.installExtensionFolder();
                        if (added) {
                          await onStateRefresh();
                          ui.notify(`已加载扩展：${added.name} v${added.version}`, 'success');
                        }
                      } catch (err) {
                        ui.notify(`加载失败：${errorMessage(err)}`, 'error');
                      } finally {
                        setInstallingExt(false);
                      }
                    }}
                  >
                    <span>加载解压目录</span>
                  </button>
                </div>

                <div
                  className={`ext-dropzone${extDragOver ? ' is-dragover' : ''}`}
                  onDragOver={(e) => {
                    e.preventDefault();
                    setExtDragOver(true);
                  }}
                  onDragLeave={() => setExtDragOver(false)}
                  onDrop={async (e) => {
                    e.preventDefault();
                    setExtDragOver(false);
                    const file = Array.from(e.dataTransfer.files).find((f) => {
                      const low = f.name.toLowerCase();
                      return low.endsWith('.zip') || low.endsWith('.crx');
                    });
                    if (!file) {
                      ui.notify('请拖入包含 manifest.json 的 Chrome 扩展 .zip 或 .crx 文件', 'error');
                      return;
                    }
                    const filePath = api.getPathForFile(file);
                    if (!filePath) {
                      ui.notify('无法读取拖入文件路径，请点击「导入 .zip / .crx」选择', 'error');
                      return;
                    }
                    setInstallingExt(true);
                    try {
                      const added = await api.installExtensionZip(filePath);
                      if (added) {
                        await onStateRefresh();
                        ui.notify(`已安装扩展：${added.name} v${added.version}`, 'success');
                      }
                    } catch (err) {
                      ui.notify(`安装失败：${errorMessage(err)}`, 'error');
                    } finally {
                      setInstallingExt(false);
                    }
                  }}
                >
                  把 Chrome 插件 <strong>.zip</strong> 或 <strong>.crx</strong> 拖放到此处即可安装
                </div>

                {extensions.length === 0 ? (
                  <div className="empty-inline">
                    暂未安装插件。支持导入任意含 <code>manifest.json</code> 的 Chrome / Edge 扩展 <code>.zip</code> / <code>.crx</code> 包或已解压目录，所有持久标签页自动加载。
                  </div>
                ) : (
                  <div className="drawer-list">
                    {extensions.map((ext) => (
                      <div key={ext.id} className="ext-card">
                        <div className="ext-card-head">
                          <div className="ext-icon">
                            {ext.iconDataUrl ? (
                              <img src={ext.iconDataUrl} alt="" />
                            ) : (
                              <PuzzleIcon size={15} />
                            )}
                          </div>
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
                              <span style={{ fontWeight: 600, fontSize: 12.5 }}>
                                {truncate(ext.name, 20)}
                              </span>
                              <span style={{ fontWeight: 400, color: 'var(--text-dim)', fontSize: 11 }}>
                                v{ext.version}
                              </span>
                              {ext.manifestVersion ? (
                                <span className="badge" style={{ fontSize: 10 }}>
                                  MV{ext.manifestVersion}
                                </span>
                              ) : null}
                              {ext.enabled && ext.chromeId ? (
                                <span className="badge badge-success" style={{ fontSize: 10 }}>
                                  已挂载
                                </span>
                              ) : null}
                            </div>
                            {ext.description ? (
                              <div className="panel-list-sub" style={{ whiteSpace: 'normal', marginTop: 2 }}>
                                {truncate(ext.description, 72)}
                              </div>
                            ) : null}
                            {ext.lastError ? (
                              <div style={{ color: 'var(--red-text)', fontSize: 11, marginTop: 3 }}>
                                加载警告：{ext.lastError}
                              </div>
                            ) : null}
                          </div>
                        </div>

                        <div className="ext-actions">
                          <label className="drawer-toggle" style={{ fontSize: 11.5 }}>
                            <input
                              type="checkbox"
                              checked={ext.enabled}
                              onChange={async (e) => {
                                await api.toggleExtension(ext.id, e.target.checked);
                                await onStateRefresh();
                              }}
                            />
                            <span>{ext.enabled ? '已启用' : '已停用'}</span>
                          </label>

                          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
                            {ext.popupPath ? (
                              <>
                                <button
                                  type="button"
                                  className="btn btn-primary btn-sm"
                                  disabled={!ext.enabled}
                                  onClick={async () => {
                                    try {
                                      await api.openExtensionPopupWindow(ext.id);
                                    } catch (err) {
                                      ui.notify(errorMessage(err), 'error');
                                    }
                                  }}
                                >
                                  弹窗
                                </button>
                                <button
                                  type="button"
                                  className="btn btn-secondary btn-sm"
                                  disabled={!ext.enabled}
                                  title="在新标签页中打开扩展页面"
                                  onClick={async () => {
                                    try {
                                      await api.openExtensionPage(ext.id, 'popup');
                                      await onTabsRefresh();
                                    } catch (err) {
                                      ui.notify(errorMessage(err), 'error');
                                    }
                                  }}
                                >
                                  标签页
                                </button>
                              </>
                            ) : null}
                            {ext.optionsPath ? (
                              <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                disabled={!ext.enabled}
                                onClick={async () => {
                                  try {
                                    await api.openExtensionPage(ext.id, 'options');
                                    await onTabsRefresh();
                                  } catch (err) {
                                    ui.notify(errorMessage(err), 'error');
                                  }
                                }}
                              >
                                选项
                              </button>
                            ) : null}
                            <button
                              type="button"
                              className="icon-btn"
                              title="重载扩展"
                              onClick={async () => {
                                try {
                                  await api.reloadExtension(ext.id);
                                  await onStateRefresh();
                                  ui.notify(`已重载扩展：${ext.name}`, 'success');
                                } catch (err) {
                                  ui.notify(errorMessage(err), 'error');
                                }
                              }}
                            >
                              <ReloadIcon size={13} />
                            </button>
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm"
                              title="打开扩展目录"
                              onClick={() => void api.openExtensionFolder(ext.id)}
                            >
                              目录
                            </button>
                            <button
                              type="button"
                              className="icon-btn"
                              title="卸载扩展"
                              onClick={async () => {
                                await api.removeExtension(ext.id);
                                await onStateRefresh();
                                ui.notify(`已卸载扩展：${ext.name}`, 'info');
                              }}
                            >
                              <TrashIcon size={13} />
                            </button>
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </>
          ) : rightPanel === 'ai' ? (
            <>
              <div className="drawer-head">
                <h3>AI Agent 浏览器控制</h3>
                <button
                  type="button"
                  className="icon-btn"
                  title="关闭"
                  onClick={() => onSetRightPanel(null)}
                >
                  <CloseIcon size={15} />
                </button>
              </div>
              <div className="drawer-body">
                <div className="drawer-box">
                  <div className="kv-row">
                    <span>HTTP API</span>
                    <strong className="mono">
                      {agentStatus.running ? agentStatus.url : '未运行'}
                    </strong>
                  </div>
                  <div className="kv-row">
                    <span>CDP 远程调试</span>
                    <strong className="mono">
                      {agentStatus.cdpActive ? agentStatus.cdpUrl : '未启用（需重启）'}
                    </strong>
                  </div>
                  <div className="drawer-badges">
                    <span className={`badge ${agentStatus.running ? 'badge-success' : ''}`}>
                      {agentStatus.running ? 'API 就绪' : 'API 停止'}
                    </span>
                    <span className={`badge ${agentStatus.paused ? 'badge-warn' : 'badge-success'}`}>
                      {agentStatus.paused ? '已人工暂停' : '允许执行'}
                    </span>
                  </div>
                  <div className="drawer-btn-row">
                    <button
                      type="button"
                      className={`btn btn-sm ${agentStatus.paused ? 'btn-primary' : 'btn-secondary'}`}
                      onClick={async () => {
                        await api.setAgentPaused(!agentStatus.paused);
                        await onStateRefresh();
                        ui.notify(agentStatus.paused ? '已恢复 AI 控制' : '已暂停 AI 控制', 'info');
                      }}
                    >
                      {agentStatus.paused ? <PlayIcon size={13} /> : <PauseIcon size={13} />}
                      <span>{agentStatus.paused ? '恢复 AI 控制' : '暂停 AI 控制'}</span>
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={capturingSnapshot || !activeTab}
                      onClick={async () => {
                        if (!activeTab) return;
                        setCapturingSnapshot(true);
                        try {
                          const snap = await api.previewTabSnapshot(activeTab.id);
                          setSnapshotPreview(snap);
                          ui.notify(`已解析 ${snap.elements.length} 个可交互元素 (@e1..@e${snap.elements.length})`, 'success');
                        } catch (err) {
                          ui.notify(`快照失败：${errorMessage(err)}`, 'error');
                        } finally {
                          setCapturingSnapshot(false);
                        }
                      }}
                    >
                      <BotIcon size={13} />
                      <span>{capturingSnapshot ? '解析中…' : '测试当前页快照'}</span>
                    </button>
                  </div>
                </div>

                {snapshotPreview ? (
                  <div className="drawer-box">
                    <div className="kv-row">
                      <span>快照元素</span>
                      <strong>{snapshotPreview.elements.length} 个 (@e1..@e{snapshotPreview.elements.length})</strong>
                    </div>
                    <pre className="ai-code-block">{truncate(snapshotPreview.markdown, 650)}</pre>
                  </div>
                ) : null}

                <div className="drawer-box">
                  <label className="drawer-toggle">
                    <input
                      type="checkbox"
                      checked={aiSettings.apiEnabled}
                      onChange={async (e) => {
                        await api.updateAiSettings({ apiEnabled: e.target.checked });
                        await onStateRefresh();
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
                        await onStateRefresh();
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
                        await onStateRefresh();
                      }}
                    />
                    <span>要求 Bearer Token 鉴权</span>
                  </label>

                  {aiSettings.requireAuth ? (
                    <div className="drawer-btn-row">
                      <input
                        readOnly
                        value={aiSettings.authToken}
                        style={{ flex: 1, fontSize: 11.5 }}
                        className="mono"
                      />
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={async () => {
                          await copyText(aiSettings.authToken);
                          ui.notify('已复制 Token', 'success');
                        }}
                      >
                        <CopyIcon size={12} />
                      </button>
                    </div>
                  ) : null}

                  <div className="ai-port-row">
                    <label>
                      <span>API 端口</span>
                      <input
                        value={aiPortDraft}
                        onChange={(e) => setAiPortDraft(e.target.value)}
                        style={{ width: 82 }}
                      />
                    </label>
                    <label>
                      <span>CDP 端口</span>
                      <input
                        value={cdpPortDraft}
                        onChange={(e) => setCdpPortDraft(e.target.value)}
                        style={{ width: 82 }}
                      />
                    </label>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={savingAi}
                      onClick={async () => {
                        setSavingAi(true);
                        try {
                          await api.updateAiSettings({
                            apiPort: Number(aiPortDraft) || 19222,
                            cdpPort: Number(cdpPortDraft) || 9222,
                          });
                          await onStateRefresh();
                          ui.notify('AI 端口配置已更新（CDP 端口变更将在下次重启生效）', 'success');
                        } catch (err) {
                          ui.notify(errorMessage(err), 'error');
                        } finally {
                          setSavingAi(false);
                        }
                      }}
                    >
                      应用
                    </button>
                  </div>
                </div>

                {mcpInfo ? (
                  <div className="drawer-box">
                    <div className="kv-row">
                      <span>MCP / Agent 接入配置</span>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={async () => {
                          const cfg = JSON.stringify(
                            {
                              mcpServers: {
                                prismx: {
                                  command: mcpInfo.nodePath,
                                  args: [mcpInfo.serverScriptPath],
                                  env: {
                                    PRISMX_API_URL: mcpInfo.apiUrl,
                                    ...(mcpInfo.requireAuth && mcpInfo.authToken
                                      ? { PRISMX_API_TOKEN: mcpInfo.authToken }
                                      : {}),
                                  },
                                },
                              },
                            },
                            null,
                            2
                          );
                          await copyText(cfg);
                          ui.notify('已复制 MCP Server JSON 配置', 'success');
                        }}
                      >
                        <CopyIcon size={12} />
                        <span>复制 MCP 配置</span>
                      </button>
                    </div>
                    <pre className="ai-code-block">{`# HTTP API (任意 Agent / Python / curl)
curl ${mcpInfo.apiUrl}/api/v1/tabs/active/snapshot

# Playwright / Puppeteer CDP
chromium.connectOverCDP("${mcpInfo.cdpUrl}")

# Built-in MCP Script
node "${mcpInfo.serverScriptPath}"`}</pre>
                  </div>
                ) : null}

                <div className="kv-row" style={{ marginTop: 4 }}>
                  <strong>实时 AI 操作日志 ({agentLogs.length})</strong>
                  {agentLogs.length > 0 ? (
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => void onClearAgentLogs()}
                    >
                      清空
                    </button>
                  ) : null}
                </div>
                {agentLogs.length === 0 ? (
                  <div className="empty-inline">等待外部 Agent 通过 HTTP API 或 MCP 接入…</div>
                ) : (
                  <div className="ai-log-list">
                    {agentLogs.slice(0, 40).map((entry) => (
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
              </div>
            </>
          ) : rightPanel === 'bookmarks' ? (
            <>
              <div className="drawer-head">
                <h3>收藏夹 ({bookmarks.length})</h3>
                <button
                  type="button"
                  className="icon-btn"
                  title="关闭"
                  onClick={() => onSetRightPanel(null)}
                >
                  <CloseIcon size={15} />
                </button>
              </div>
              <div className="drawer-body">
                {bookmarks.length === 0 ? (
                  <div className="empty-inline">点击地址栏右侧 ☆ 即可收藏当前网页。</div>
                ) : (
                  <div className="drawer-list">
                    {bookmarks.map((item) => (
                      <div key={item.id} className="panel-list-item">
                        <button
                          type="button"
                          className="panel-list-main"
                          onClick={() => void onNavigate(item.url)}
                        >
                          <span className="panel-list-title">{truncate(item.title, 26)}</span>
                          <span className="panel-list-sub">{truncate(item.url, 34)}</span>
                        </button>
                        <button
                          type="button"
                          className="icon-btn"
                          title="在新标签页打开"
                          onClick={() => void onCreateTab(activeTab?.nodeId, item.url)}
                        >
                          <PlusIcon size={13} />
                        </button>
                        <button
                          type="button"
                          className="icon-btn"
                          title="删除"
                          onClick={() => void api.removeBookmark(item.id).then(onStateRefresh)}
                        >
                          <TrashIcon size={13} />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </>
          ) : rightPanel === 'history' ? (
            <>
              <div className="drawer-head">
                <h3>历史记录 ({history.length})</h3>
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  {history.length > 0 ? (
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => void api.clearHistory().then(onStateRefresh)}
                    >
                      清空
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="icon-btn"
                    title="关闭"
                    onClick={() => onSetRightPanel(null)}
                  >
                    <CloseIcon size={15} />
                  </button>
                </div>
              </div>
              <div className="drawer-body">
                {history.length === 0 ? (
                  <div className="empty-inline">暂无浏览历史记录。</div>
                ) : (
                  <div className="drawer-list">
                    {history.map((item) => (
                      <div key={item.id} className="panel-list-item">
                        <button
                          type="button"
                          className="panel-list-main"
                          onClick={() => void onNavigate(item.url)}
                        >
                          <span className="panel-list-title">{truncate(item.title || item.url, 26)}</span>
                          <span className="panel-list-sub">
                            {formatClock(new Date(item.visitedAt).toISOString())} · {truncate(item.url, 28)}
                          </span>
                        </button>
                        <button
                          type="button"
                          className="icon-btn"
                          title="在新标签页打开"
                          onClick={() => void onCreateTab(activeTab?.nodeId, item.url)}
                        >
                          <PlusIcon size={13} />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </>
          ) : (
            <>
              <div className="drawer-head">
                <h3>下载内容 ({downloads.length})</h3>
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  {downloads.length > 0 ? (
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => void api.clearDownloads().then(onDownloadsRefresh)}
                    >
                      清空
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="icon-btn"
                    title="关闭"
                    onClick={() => onSetRightPanel(null)}
                  >
                    <CloseIcon size={15} />
                  </button>
                </div>
              </div>
              <div className="drawer-body">
                {downloads.length === 0 ? (
                  <div className="empty-inline">暂无下载文件记录。</div>
                ) : (
                  <div className="drawer-list">
                    {downloads.map((d) => (
                      <div key={d.id} className="panel-list-item">
                        <div className="panel-list-main" style={{ cursor: 'default' }}>
                          <span className="panel-list-title">{truncate(d.filename, 26)}</span>
                          <span className="panel-list-sub">
                            {d.state === 'progressing'
                              ? `下载中 ${d.totalBytes > 0 ? Math.round((d.receivedBytes / d.totalBytes) * 100) : 0}%`
                              : d.state === 'completed'
                                ? `已完成 (${Math.max(1, Math.round(d.totalBytes / 1024))} KB)`
                                : '已取消 / 失败'}
                          </span>
                        </div>
                        {d.state === 'completed' ? (
                          <>
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              onClick={() => void api.openDownload(d.id)}
                            >
                              打开
                            </button>
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm"
                              onClick={() => void api.showDownloadInFolder(d.id)}
                            >
                              目录
                            </button>
                          </>
                        ) : null}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </>
          )}
        </aside>
      ) : null}
    </div>
  );
}
