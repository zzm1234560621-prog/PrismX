import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { RefObject } from 'react';
import type { CountryGroup, CountryInfo } from '../../shared/countryGroups';
import {
  detectNodeCountry,
  extractCountryCode,
  getCountryInfoByCode,
  makeCountryTargetId,
} from '../../shared/countryGroups';
import { getSearchEngineDisplay } from '../../shared/searchEngines';
import { formatShortcutLabel } from '../../shared/shortcuts';
import type {
  AgentActionLogEntry,
  AgentPageSnapshot,
  AgentServerStatus,
  AiAgentSettings,
  AppUpdateStatus,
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
  StealthOsProfile,
  TrafficSnapshot,
  ViewportBounds,
  BrowserProfile,
  ProxyAsset,
  AssetAuditEntry,
} from '../../shared/types';
import { api, DIRECT_NODE_ID, HOME_URL } from '../lib/api';
import { copyText } from '../lib/clipboard';
import { isAssetExpiringSoon } from '../../shared/proxyAsset';
import {
  errorMessage,
  formatBytes,
  formatClock,
  formatExit,
  formatLatency,
  formatServer,
  formatSpeed,
  latencyTone,
  nodeAccent,
  PROTOCOL_LABELS,
  truncate,
} from '../lib/format';
import { useI18n } from '../lib/i18n';
import { usePageVisible } from '../lib/usePageVisible';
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
  PowerIcon,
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
import { ConfirmButton } from './ConfirmButton';

export type RightPanelMode =
  | 'route'
  | 'menu'
  | 'bookmarks'
  | 'history'
  | 'downloads'
  | 'extensions'
  | 'ai'
  | 'profiles'
  | 'assets'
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
  profiles: BrowserProfile[];
  proxyAssets: ProxyAsset[];
  assetAudit: AssetAuditEntry[];
  browserSettings: BrowserSettings;
  aiSettings: AiAgentSettings;
  agentStatus: AgentServerStatus;
  agentLogs: AgentActionLogEntry[];
  rightPanel: RightPanelMode;
  theme: 'light' | 'dark';
  isFullscreen?: boolean;
  findOpen: boolean;
  findQuery: string;
  findResult: FindResultPayload | null;
  findInputRef: RefObject<HTMLInputElement | null>;
  updateStatus?: AppUpdateStatus | null;
  onSetRightPanel: (mode: RightPanelMode) => void;
  onCheckUpdates?: () => void;
  onToggleTheme: () => void;
  onTabsRefresh: () => Promise<void>;
  onStateRefresh: () => Promise<void>;
  onClearAgentLogs: () => Promise<void>;
  onDownloadsRefresh: () => Promise<void>;
  onCreateTab: (nodeId?: string, url?: string, incognito?: boolean) => Promise<void>;
  onResumeHistory: (item: HistoryItem) => Promise<void>;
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
  onOpenAiMode?: () => void;
}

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

/** Human labels for proxy-asset audit actions. */
function assetActionLabel(
  action: AssetAuditEntry['action'],
  t: (zh: string, en: string) => string,
): string {
  switch (action) {
    case 'rotate':
      return t('手动换 IP', 'Manual rotate');
    case 'auto-rotate':
      return t('定时换 IP', 'Scheduled rotate');
    case 'failure-rotate':
      return t('失败自动换 IP', 'Failure rotate');
    case 'rotate-failed':
      return t('换 IP 失败', 'Rotate failed');
    case 'test':
      return t('测活', 'Probe');
    case 'bind':
      return t('环境绑定', 'Bound to environment');
    case 'create':
      return t('导入', 'Imported');
    case 'delete':
      return t('删除', 'Deleted');
    case 'pause':
      return t('暂停', 'Paused');
    case 'resume':
      return t('启用', 'Enabled');
    case 'expire':
      return t('过期', 'Expired');
    default:
      return action;
  }
}

interface RouteLiveTrafficProps {
  /** Changing tabs restarts the poll without remounting the whole workspace. */
  activeTabId: string;
  activeOutboundTag: string;
}

/**
 * Isolated live-traffic panel for the route drawer.
 *
 * The 1.5s poll lives here (and only here) so opening the drawer no longer
 * re-renders the entire BrowserWorkspace tree on every snapshot; `memo` keeps
 * unrelated parent state changes from re-rendering this panel either.
 */
const RouteLiveTraffic = memo(function RouteLiveTraffic({
  activeTabId,
  activeOutboundTag,
}: RouteLiveTrafficProps) {
  const { t } = useI18n();
  const pageVisible = usePageVisible();
  const [traffic, setTraffic] = useState<TrafficSnapshot | null>(null);

  useEffect(() => {
    if (!pageVisible) return;
    let cancelled = false;
    const load = async () => {
      try {
        const snapshot = await api.getTrafficSnapshot();
        if (!cancelled) setTraffic(snapshot);
      } catch {
        // Transient core restart; keep the previous snapshot.
      }
    };
    void load();
    const timer = window.setInterval(() => {
      void load();
    }, 2000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [activeTabId, pageVisible]);

  const activeOutboundStat = activeOutboundTag ? traffic?.byOutbound[activeOutboundTag] : undefined;
  const activeOutboundConnections = useMemo(() => {
    if (!activeOutboundTag) return [];
    return (traffic?.connections ?? [])
      .filter((conn) => conn.source === 'browser' && conn.outbound === activeOutboundTag)
      .slice(0, 5);
  }, [traffic, activeOutboundTag]);

  return (
    <div className="drawer-live-list">
      <div className="drawer-live-row" style={{ fontWeight: 600 }}>
        <span>{t('实时流量', 'Live Traffic')}</span>
        <span style={{ whiteSpace: 'nowrap' }}>
          <span className="speed-up">↑ {formatSpeed(activeOutboundStat?.upSpeedBps)}</span>{' '}
          <span className="speed-down">↓ {formatSpeed(activeOutboundStat?.downSpeedBps)}</span>
        </span>
      </div>
      <div className="drawer-live-row">
        <span style={{ color: 'var(--text-dim)' }}>
          {t('累计', 'Total')} ↑ {formatBytes(activeOutboundStat?.uploadTotal)} · ↓{' '}
          {formatBytes(activeOutboundStat?.downloadTotal)}
        </span>
        <span style={{ color: 'var(--text-dim)' }}>
          {t('活跃', 'Active')} {activeOutboundStat?.activeCount ?? 0}
        </span>
      </div>
      {activeOutboundConnections.map((conn) => (
        <div key={conn.id} className="drawer-live-row">
          <span
            style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
            title={conn.destination || conn.host}
          >
            {truncate(conn.host || conn.processName || t('连接', 'Connection'), 24)}
          </span>
          <span style={{ whiteSpace: 'nowrap' }}>
            <span className="speed-up">↑ {formatSpeed(conn.upSpeedBps)}</span>{' '}
            <span className="speed-down">↓ {formatSpeed(conn.downSpeedBps)}</span>
          </span>
        </div>
      ))}
      {activeOutboundConnections.length === 0 ? (
        <div className="drawer-live-row">
          <span style={{ color: 'var(--text-dim)' }}>{t('暂无活跃连接', 'No active connections')}</span>
        </div>
      ) : null}
    </div>
  );
});

export default function BrowserWorkspace({
  activeTab,
  splitTab,
  nodes,
  countryGroups,
  bookmarks,
  history,
  downloads,
  extensions,
  profiles,
  proxyAssets,
  assetAudit,
  browserSettings,
  aiSettings,
  agentStatus,
  agentLogs,
  rightPanel,
  theme,
  isFullscreen = false,
  findOpen,
  findQuery,
  findResult,
  findInputRef,
  updateStatus,
  onSetRightPanel,
  onCheckUpdates,
  onToggleTheme,
  onTabsRefresh,
  onStateRefresh,
  onClearAgentLogs,
  onDownloadsRefresh,
  onCreateTab,
  onResumeHistory,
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
  onOpenAiMode,
}: BrowserWorkspaceProps) {
  const ui = useUi();
  const { t, lang, countryName } = useI18n();
  const hostPlatform = api.platform ?? 'win32';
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

  const [newProfileName, setNewProfileName] = useState('');
  const [newProfileNode, setNewProfileNode] = useState<string>(DIRECT_NODE_ID);
  const [profileBusy, setProfileBusy] = useState<string | null>(null);
  const [fpReport, setFpReport] = useState<
    | {
        url: string;
        score: number;
        checks: Array<{ label: string; actual: string; expected?: string; ok: boolean }>;
      }
    | null
  >(null);
  const profilesCount = profiles.length;
  const expiringAssetCount = useMemo(
    () => proxyAssets.filter((asset) => isAssetExpiringSoon(asset)).length,
    [proxyAssets],
  );
  const [profileDrafts, setProfileDrafts] = useState<Record<string, BrowserProfile>>({});
  const [assetText, setAssetText] = useState('');
  const [assetPrefix, setAssetPrefix] = useState('');
  const [assetProtocol, setAssetProtocol] = useState<'socks' | 'http'>('socks');
  const [assetTemplate, setAssetTemplate] = useState('');
  const [assetRegion, setAssetRegion] = useState('');
  const [assetMaxConc, setAssetMaxConc] = useState('');
  const [assetExtract, setAssetExtract] = useState('');
  const [assetBusy, setAssetBusy] = useState(false);
  const [assetDrafts, setAssetDrafts] = useState<Record<string, ProxyAsset>>({});
  const [assetAuditOpen, setAssetAuditOpen] = useState(false);
  const [batchCount, setBatchCount] = useState('5');
  const [batchPrefix, setBatchPrefix] = useState('');
  const [historyQuery, setHistoryQuery] = useState('');
  const filteredHistory = useMemo(() => {
    const q = historyQuery.trim().toLowerCase();
    if (!q) return history;
    return history.filter((item) => `${item.title} ${item.url}`.toLowerCase().includes(q));
  }, [history, historyQuery]);

  const [bookmarkQuery, setBookmarkQuery] = useState('');
  const [profileQuery, setProfileQuery] = useState('');
  const [assetQuery, setAssetQuery] = useState('');

  // Prebuilt indexes: drawer/list render loops used to rescan every node and
  // re-run the country regex sweep per row; these turn that into O(1) lookups.
  const nodeById = useMemo<Map<string, ProxyNode>>(
    () => new Map(nodes.map((node) => [node.id, node] as const)),
    [nodes],
  );
  const countryByCode = useMemo<Map<string, CountryGroup>>(
    () => new Map(countryGroups.map((group) => [group.code, group] as const)),
    [countryGroups],
  );
  const nodeCountryById = useMemo<Map<string, CountryInfo>>(
    () => new Map(nodes.map((node) => [node.id, detectNodeCountry(node)] as const)),
    [nodes],
  );
  const resolveNodeByTarget = useCallback(
    (targetId: string | null | undefined): ProxyNode | undefined => {
      if (!targetId || targetId === DIRECT_NODE_ID || targetId === 'block') return undefined;
      const code = extractCountryCode(targetId);
      if (code) return countryByCode.get(code)?.fastestNode ?? undefined;
      return nodeById.get(targetId);
    },
    [countryByCode, nodeById],
  );

  const filteredBookmarks = useMemo(() => {
    const q = bookmarkQuery.trim().toLowerCase();
    if (!q) return bookmarks;
    return bookmarks.filter((item) => `${item.title} ${item.url}`.toLowerCase().includes(q));
  }, [bookmarks, bookmarkQuery]);

  const filteredProfiles = useMemo(() => {
    const q = profileQuery.trim().toLowerCase();
    if (!q) return profiles;
    return profiles.filter((item) =>
      `${item.name} ${item.group ?? ''} ${item.note ?? ''} ${item.nodeId}`.toLowerCase().includes(q),
    );
  }, [profiles, profileQuery]);

  const filteredAssets = useMemo(() => {
    const q = assetQuery.trim().toLowerCase();
    if (!q) return proxyAssets;
    return proxyAssets.filter((item) =>
      `${item.name} ${item.server} ${item.protocol} ${item.region ?? ''} ${item.note ?? ''} ${item.status}`
        .toLowerCase()
        .includes(q),
    );
  }, [proxyAssets, assetQuery]);

  const filteredCountryGroups = useMemo(() => {
    const q = drawerSearch.trim().toLowerCase();
    if (!q) return countryGroups;
    return countryGroups.filter((group) => {
      const label = `${group.code} ${group.name} ${countryName(group.code, group.name)}`.toLowerCase();
      if (label.includes(q)) return true;
      return group.nodes.some(
        (node) =>
          node.name.toLowerCase().includes(q) ||
          node.server.toLowerCase().includes(q) ||
          (node.exitIp ?? '').toLowerCase().includes(q),
      );
    });
  }, [countryGroups, countryName, drawerSearch]);

  const isSplit = Boolean(splitTab && activeTab && splitTab.id !== activeTab.id);
  const isHome = !isSplit && (!activeTab || activeTab.url === HOME_URL);
  const searchDisplay = useMemo(
    () => getSearchEngineDisplay(browserSettings),
    [browserSettings],
  );
  const quickSites = useMemo(
    () => [
      {
        title: t('ip.sb 出口检测', 'ip.sb Exit Check'),
        subtitle: t('查看 IP 与国家城市', 'View IP, country and city'),
        url: 'https://api.ip.sb/geoip',
      },
      {
        title: 'httpbin IP',
        subtitle: t('轻量对比多标签 IP', 'Lightweight multi-tab IP comparison'),
        url: 'https://httpbin.org/ip',
      },
      {
        title: t('Whoer 匿名检测', 'Whoer Anonymity Check'),
        subtitle: t('检测 WebRTC 与指纹', 'Check WebRTC and fingerprint'),
        url: 'https://whoer.net/',
      },
      {
        title: `${searchDisplay.name} ${t('搜索', 'Search')}`,
        subtitle: t('当前默认搜索引擎', 'Current default search engine'),
        url: searchDisplay.homeUrl,
      },
    ],
    [t, searchDisplay.name, searchDisplay.homeUrl],
  );

  useEffect(() => {
    const off = api.onTestProgress((progress) => setTestProgress(progress));
    return () => off();
  }, []);

  // Live traffic polling lives in <RouteLiveTraffic /> so the route drawer's
  // 1.5s snapshots never re-render the full workspace tree.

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
    // rAF 合帧 + 签名去重：一帧内多次 ResizeObserver 回调只发一次 IPC，
    // 且边界未变化时直接跳过，避免 WebContentsView.setBounds 抖动掉帧。
    let rafId = 0;
    const cancelFrame = () => {
      if (rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
    };

    if (isSplit) {
      const leftEl = splitLeftRef.current;
      const rightEl = splitRightRef.current;
      if (!leftEl || !rightEl) return;
      let lastRectSig = '';
      const pushSplit = () => {
        const left = measureRect(leftEl);
        const right = measureRect(rightEl);
        const sig = `${left.x},${left.y},${left.width},${left.height}|${right.x},${right.y},${right.width},${right.height}`;
        if (sig === lastRectSig) return;
        lastRectSig = sig;
        void api.setSplitBounds(left, right).catch(() => {});
      };
      const scheduleSplit = () => {
        if (rafId) return;
        rafId = window.requestAnimationFrame(() => {
          rafId = 0;
          pushSplit();
        });
      };
      pushSplit();
      const ro = new ResizeObserver(scheduleSplit);
      ro.observe(leftEl);
      ro.observe(rightEl);
      window.addEventListener('resize', scheduleSplit);
      return () => {
        cancelFrame();
        ro.disconnect();
        window.removeEventListener('resize', scheduleSplit);
      };
    }

    const el = viewportRef.current;
    if (!el) return;
    let lastRectSig = '';
    const pushBounds = () => {
      const rect = measureRect(el);
      const sig = `${rect.x},${rect.y},${rect.width},${rect.height}`;
      if (sig === lastRectSig) return;
      lastRectSig = sig;
      void api.setBrowserBounds(rect).catch(() => {});
    };
    const scheduleBounds = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        pushBounds();
      });
    };
    pushBounds();
    const ro = new ResizeObserver(scheduleBounds);
    ro.observe(el);
    window.addEventListener('resize', scheduleBounds);
    return () => {
      cancelFrame();
      ro.disconnect();
      window.removeEventListener('resize', scheduleBounds);
    };
  }, [isSplit, rightPanel, findOpen, activeTab?.id, splitTab?.id, isHome, isFullscreen]);

  const effectiveNodeId = switchingTarget ?? activeTab?.nodeId ?? DIRECT_NODE_ID;

  const activeResolvedNode = useMemo(
    () => (activeTab ? resolveNodeByTarget(effectiveNodeId) : undefined),
    [activeTab, resolveNodeByTarget, effectiveNodeId],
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
      return nodeById.get(hoverCard.node.id) ?? hoverCard.node;
    }
    return resolveNodeByTarget(hoverCard.targetId);
  }, [hoverCard, nodeById, resolveNodeByTarget]);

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

    const targetNode = resolvedHoverNode ?? resolveNodeByTarget(targetId);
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
    if (switchingTarget === targetId) return;
    if (activeTab.nodeId === targetId && (!reloadOnSwitch || activeTab.url === HOME_URL)) {
      return;
    }
    setSwitchingTarget(targetId);
    try {
      await api.setTabNode(activeTab.id, targetId, reloadOnSwitch && activeTab.url !== HOME_URL);
      const code = extractCountryCode(targetId);
      if (targetId === DIRECT_NODE_ID) {
        ui.notify(t('当前标签页已切换为直连', 'This tab is now using a direct connection'), 'success');
      } else if (code) {
        const picked = resolveNodeByTarget(targetId);
        const info = countryByCode.get(code) ?? getCountryInfoByCode(code);
        ui.notify(
          t(
            `${info.flag} ${countryName(info.code, info.name)}（自动最快: ${picked?.name ?? '待测速'}）`,
            `${info.flag} ${countryName(info.code, info.name)} (auto fastest: ${picked?.name ?? 'untested'})`,
          ),
          'success',
        );
      } else {
        const node = nodeById.get(targetId);
        ui.notify(
          t(`已切换出口：${node?.name ?? targetId}`, `Outbound switched to: ${node?.name ?? targetId}`),
          'success',
        );
      }
    } catch (err) {
      ui.notify(t(`切换失败：${errorMessage(err)}`, `Switch failed: ${errorMessage(err)}`), 'error');
    } finally {
      setSwitchingTarget(null);
    }
  };

  const handleProbeActiveIp = async () => {
    if (!activeTab || probingIp) return;
    const resolved = resolveNodeByTarget(activeTab.nodeId);
    if (!resolved) {
      ui.notify(
        t('直连模式或无效节点无需测试代理出口 IP', 'Direct mode or invalid nodes do not need proxy exit IP testing'),
        'info',
      );
      return;
    }
    setProbingIp(true);
    try {
      const updated = await api.testNode(resolved.id);
      await onStateRefresh();
      if (!updated) {
        ui.notify(t('节点不存在', 'Node does not exist'), 'error');
      } else if (updated.testError) {
        ui.notify(t(`探测失败：${updated.testError}`, `Probe failed: ${updated.testError}`), 'error');
      } else {
        ui.notify(
          t(
            `节点正常 (${formatLatency(updated.latencyMs, lang)})，出口 IP: ${updated.exitIp ?? '未返回'}`,
            `Node healthy (${formatLatency(updated.latencyMs, lang)}), exit IP: ${updated.exitIp ?? 'not returned'}`,
          ),
          'success',
        );
      }
    } catch (err) {
      ui.notify(t(`探测失败：${errorMessage(err)}`, `Probe failed: ${errorMessage(err)}`), 'error');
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
      ui.notify(t('已清空该标签页的 Cookie 与存储', 'Cookies and storage cleared for this tab'), 'success');
    } catch (err) {
      ui.notify(t(`清空失败：${errorMessage(err)}`, `Clear failed: ${errorMessage(err)}`), 'error');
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
      ui.notify(
        t('请先在“设置”里导入代理节点或订阅链接', 'Import proxy nodes or a subscription in Settings first'),
        'info',
      );
      onOpenSettings('nodes');
      return;
    }
    try {
      const updated = await api.testAllNodes();
      await onStateRefresh();
      const ok = updated.filter((n) => !n.testError && typeof n.latencyMs === 'number');
      ui.notify(
        t(
          `测速与 IP 检测完成：${ok.length}/${updated.length} 个可用`,
          `Speed and IP test complete: ${ok.length}/${updated.length} available`,
        ),
        'success',
      );
    } catch (err) {
      ui.notify(t(`测速失败：${errorMessage(err)}`, `Speed test failed: ${errorMessage(err)}`), 'error');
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

  const activeTargetCode = activeTab ? extractCountryCode(effectiveNodeId) : null;
  const activeCountryInfo = activeTargetCode
    ? countryByCode.get(activeTargetCode) ?? getCountryInfoByCode(activeTargetCode)
    : undefined;
  const activeModeLabel = !activeTab || effectiveNodeId === DIRECT_NODE_ID
    ? t('直连（本机网络）', 'Direct (local network)')
    : activeCountryInfo
      ? `${activeCountryInfo.code} ${countryName(
          activeCountryInfo.code,
          activeCountryInfo.name,
        )} · ${t('自动最快', 'Auto Fastest')}`
      : t('固定单节点', 'Fixed single node');

  const activeOutboundTag = !activeTab
    ? ''
    : effectiveNodeId === DIRECT_NODE_ID
      ? 'direct'
      : activeResolvedNode
        ? `out-${activeResolvedNode.id}`
        : '';

  const zoomFactor = activeTab?.zoomFactor ?? 1;
  const zoomAtMin = zoomFactor <= 0.5001;
  const zoomAtMax = zoomFactor >= 1.9999;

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
              placeholder={t('在当前页面中查找文本…', 'Find text in this page…')}
            />
            <span className="findbar-count">
              {findResult ? `${findResult.activeMatchOrdinal}/${findResult.matches}` : '0/0'}
            </span>
            <button
              type="button"
              className="icon-btn"
              title={t('上一个 (Shift+Enter)', 'Previous (Shift+Enter)')}
              onClick={() => onFindQuery(findQuery, { forward: false, findNext: true })}
            >
              ↑
            </button>
            <button
              type="button"
              className="icon-btn"
              title={t('下一个 (Enter)', 'Next (Enter)')}
              onClick={() => onFindQuery(findQuery, { forward: true, findNext: true })}
            >
              ↓
            </button>
            <button
              type="button"
              className="icon-btn"
              title={t('关闭查找 (Esc)', 'Close Find (Esc)')}
              onClick={onCloseFind}
            >
              <CloseIcon size={13} />
            </button>
          </div>
        ) : null}

        {isSplit && activeTab && splitTab ? (
          <div className="split-container">
            <div className="split-pane is-focused">
              <div className="split-pane-bar">
                <span className="split-pane-title">{activeTab.title || t('新标签页', 'New Tab')}</span>
                <span className="tab-route-badge">
                  {activeTab.nodeId === DIRECT_NODE_ID
                    ? t('直连', 'Direct')
                    : truncate(activeResolvedNode?.name ?? t('节点', 'Node'), 10)}
                </span>
              </div>
              <div id="pane-left" ref={splitLeftRef} className="split-pane-view">
                {activeTab.url === HOME_URL ? (
                  <div className="empty-state">
                    {t('左侧标签页处于新标签页，可在上方地址栏输入网址浏览', 'The left tab is on the new-tab page. Enter a URL in the address bar to browse.')}
                  </div>
                ) : null}
              </div>
            </div>

            <div className="split-pane">
              <div className="split-pane-bar">
                <button
                  type="button"
                  className="split-pane-focus-btn"
                  onClick={() => void onActivateTab(splitTab.id)}
                  title={t('点击切换主焦点到此标签页', 'Click to move focus to this tab')}
                >
                  {splitTab.title || t('右侧标签页', 'Right Tab')}
                </button>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <span className="tab-route-badge">
                    {splitTab.nodeId === DIRECT_NODE_ID
                      ? t('直连', 'Direct')
                      : truncate(resolveNodeByTarget(splitTab.nodeId)?.name ?? t('节点', 'Node'), 10)}
                  </span>
                  <button
                    type="button"
                    className="icon-btn"
                    title={t('退出分屏', 'Exit Split View')}
                    onClick={onCloseSplit}
                  >
                    <CloseIcon size={12} />
                  </button>
                </div>
              </div>
              <div id="pane-right" ref={splitRightRef} className="split-pane-view">
                {splitTab.url === HOME_URL ? (
                  <div className="empty-state">{t('右侧分屏标签页处于新标签页', 'The right split tab is on the new-tab page')}</div>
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
                    <h1>{t('PrismX 棱镜工作台', 'PrismX Workbench')}</h1>
                    <p>
                      {t('当前标签页出口：', 'Current tab outbound:')}
                      <strong style={{ color: 'var(--text)' }}>
                        {effectiveNodeId === DIRECT_NODE_ID
                          ? t(' 直连 (本机 IP)', ' Direct (local IP)')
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
                      placeholder={t(
                        `在 ${searchDisplay.name} 上搜索，或输入网址…`,
                        `Search on ${searchDisplay.name}, or enter a URL…`,
                      )}
                    />
                    <select
                      className="select"
                      aria-label={t('切换默认搜索引擎', 'Switch default search engine')}
                      title={t('切换默认搜索引擎', 'Switch default search engine')}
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
                      <option value="bing">{t('Bing（必应）', 'Bing')}</option>
                      <option value="google">{t('Google（Chrome 默认）', 'Google (Chrome default)')}</option>
                      <option value="duckduckgo">DuckDuckGo</option>
                      <option value="baidu">{t('百度', 'Baidu')}</option>
                      {browserSettings?.searchEngine === 'custom' ? (
                        <option value="custom">{t('自定义搜索引擎', 'Custom search engine')}</option>
                      ) : null}
                    </select>
                    <button type="submit" className="btn btn-primary btn-sm">
                      {t('前往', 'Go')}
                    </button>
                  </form>

                  <section className="newtab-section">
                    <div className="newtab-section-head">
                      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                        <h2>{t('节点选择（悬停查看真实出口 IP）', 'Node Selection (hover to view the real exit IP)')}</h2>
                        <div className="seg-tabs" role="tablist">
                          <button
                            type="button"
                            className={`seg-tab${newTabMode === 'country' ? ' is-active' : ''}`}
                            onClick={() => setNewTabMode('country')}
                          >
                            {t('按国家归类', 'By Country')}
                          </button>
                          <button
                            type="button"
                            className={`seg-tab${newTabMode === 'list' ? ' is-active' : ''}`}
                            onClick={() => setNewTabMode('list')}
                          >
                            {t(`显示全部节点 (${nodes.length})`, `All Nodes (${nodes.length})`)}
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
                              ? t(
                                  `停止测速 (${testProgress.completed}/${testProgress.total})`,
                                  `Stop Test (${testProgress.completed}/${testProgress.total})`,
                                )
                              : t('并行测速 + 查 IP', 'Parallel Speed Test + IP Lookup')}
                          </span>
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => onOpenSettings('nodes')}
                        >
                          {t(`管理节点 (${nodes.length})`, `Manage Nodes (${nodes.length})`)}
                        </button>
                      </div>
                    </div>

                    {newTabMode === 'country' ? (
                      <div className="country-grid">
                        <button
                          type="button"
                          className={`country-pill${effectiveNodeId === DIRECT_NODE_ID ? ' is-active' : ''}`}
                          onClick={() => void applyRouteTarget(DIRECT_NODE_ID)}
                        >
                          <span className="cc-badge">LOC</span>
                          <span>{t('直连 (本机 IP)', 'Direct (local IP)')}</span>
                        </button>

                        {countryGroups.map((group) => {
                          const targetId = makeCountryTargetId(group.code);
                          const isSelected = effectiveNodeId === targetId;
                          const fastLatency = group.fastestNode?.latencyMs;
                          const fastIp = group.fastestNode?.exitIp;
                          const groupLabel = countryName(group.code, group.name);
                          return (
                            <button
                              key={group.code}
                              type="button"
                              className={`country-pill${isSelected ? ' is-active' : ''}`}
                              onClick={() => void applyRouteTarget(targetId)}
                              onMouseEnter={(e) =>
                                handlePillEnter(
                                  e.currentTarget,
                                  t(
                                    `${groupLabel} (${group.nodes.length} 个节点 · 自动最快)`,
                                    `${groupLabel} (${group.nodes.length} node(s) · auto fastest)`,
                                  ),
                                  group.fastestNode
                                    ? t(`最优节点: ${group.fastestNode.name}`, `Best node: ${group.fastestNode.name}`)
                                    : t('待测速', 'Not tested yet'),
                                  targetId,
                                  group.fastestNode,
                                )
                              }
                              onMouseLeave={handlePillLeave}
                            >
                              <span className="cc-badge">{group.code}</span>
                              <span>{groupLabel}</span>
                              <span className="country-count">
                                {typeof fastLatency === 'number'
                                  ? `${formatLatency(fastLatency, lang)}${fastIp ? ` · ${fastIp}` : ''}`
                                  : t(`${group.nodes.length}节点`, `${group.nodes.length} node(s)`)}
                              </span>
                            </button>
                          );
                        })}

                        {countryGroups.length === 0 ? (
                          <div className="empty-inline" style={{ padding: '10px 4px', border: 'none' }}>
                            {t(
                              '尚未导入节点，点击右上角「设置」添加代理节点或订阅链接。',
                              'No nodes imported yet. Open Settings in the top-right to add proxy nodes or a subscription.',
                            )}
                          </div>
                        ) : null}
                      </div>
                    ) : (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                        <input
                          value={newTabFilter}
                          onChange={(e) => setNewTabFilter(e.target.value)}
                          placeholder={t(
                            `搜索全部 ${nodes.length} 个节点（名称 / 国家 / 域名 / 出口 IP）…`,
                            `Search all ${nodes.length} node(s) (name / country / host / exit IP)…`,
                          )}
                          style={{ maxWidth: 420 }}
                        />
                        <div className="country-grid" style={{ maxHeight: 280, overflowY: 'auto', paddingRight: 4 }}>
                          <button
                            type="button"
                            className={`country-pill${effectiveNodeId === DIRECT_NODE_ID ? ' is-active' : ''}`}
                            onClick={() => void applyRouteTarget(DIRECT_NODE_ID)}
                          >
                            <span className="cc-badge">LOC</span>
                            <span>{t('直连 (本机 IP)', 'Direct (local IP)')}</span>
                          </button>

                          {filteredNewTabNodes.map((node) => {
                            const isSelected = effectiveNodeId === node.id;
                            const badge = nodeCountryById.get(node.id)?.code ?? node.protocol.slice(0, 3).toUpperCase();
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
                                    ? t('超时', 'Timeout')
                                    : typeof node.latencyMs === 'number'
                                      ? `${formatLatency(node.latencyMs, lang)}${node.exitIp ? ` · ${node.exitIp}` : ''}`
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
                      <h2>{t('快速访问与 IP 验证', 'Quick Access & IP Verification')}</h2>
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
                {t('出口 IP: ', 'Exit IP: ')}<strong>{hoveredLatestNode.exitIp}</strong>
                {hoveredLatestNode.exitLocation ? ` (${hoveredLatestNode.exitLocation})` : ''}
              </span>
            ) : hoveredLatestNode && probingHoverIds[hoveredLatestNode.id] ? (
              <span>{t('正在探测真实出口 IP…', 'Probing the real exit IP…')}</span>
            ) : hoveredLatestNode?.testError ? (
              <span style={{ color: 'var(--danger)' }}>
                {t('探测失败: ', 'Probe failed: ')}
                {truncate(hoveredLatestNode.testError, 32)}
              </span>
            ) : (
              <span>{t('正在准备出口 IP 信息…', 'Preparing exit IP information…')}</span>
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
                <h3>{t('标签页出口与隔离', 'Tab Outbound & Isolation')}</h3>
                <button
                  type="button"
                  className="icon-btn"
                  title={t('关闭', 'Close')}
                  onClick={() => onSetRightPanel(null)}
                >
                  <CloseIcon size={15} />
                </button>
              </div>

              <div className="drawer-body">
                <div className="drawer-box">
                  <div className="kv-row">
                    <span>{t('出口模式', 'Outbound Mode')}</span>
                    <strong>{activeModeLabel}</strong>
                  </div>
                  <div className="kv-row">
                    <span>{t('实际节点', 'Actual Node')}</span>
                    <strong>
                      {activeTab?.nodeId === DIRECT_NODE_ID
                        ? t('本机网络', 'Local network')
                        : truncate(activeResolvedNode?.name ?? t('未找到可用节点', 'No available node found'), 22)}
                    </strong>
                  </div>
                  {activeResolvedNode ? (
                    <>
                      <div className="kv-row">
                        <span>{t('协议 / 端口', 'Protocol / Port')}</span>
                        <span className="mono">
                          {PROTOCOL_LABELS[activeResolvedNode.protocol]} · {formatServer(activeResolvedNode)}
                        </span>
                      </div>
                      <div className="kv-row">
                        <span>{t('出口 IP', 'Exit IP')}</span>
                        <span className="mono">
                          {activeResolvedNode.exitIp
                            ? formatExit(activeResolvedNode)
                            : probingIp
                              ? t('自动查询中…', 'Looking up…')
                              : t('未查 IP', 'IP not checked')}
                        </span>
                      </div>
                    </>
                  ) : null}

                  <div className="drawer-badges">
                    <span className="badge badge-success">
                      <ShieldIcon size={11} /> {activeTab?.incognito ? t('隐私无痕', 'Incognito') : t('独立 Cookie', 'Isolated Cookies')}
                    </span>
                    <span className="badge badge-success">
                      <LayersIcon size={11} /> {t('WebRTC 防泄漏', 'WebRTC Leak Protection')}
                    </span>
                    {browserSettings.ultimateStealthMode ? (
                      <span className="badge badge-success">
                        <ShieldIcon size={11} /> {t('伪装已开启', 'Stealth ON')}
                      </span>
                    ) : activeTab?.fingerprintProtection ? (
                      <span className="badge badge-success">
                        <ShieldIcon size={11} /> {t('指纹保护', 'Fingerprint Protection')}
                      </span>
                    ) : null}
                  </div>

                  <label className="drawer-toggle">
                    <input
                      type="checkbox"
                      checked={Boolean(browserSettings.ultimateStealthMode)}
                      onChange={(e) => {
                        const enabled = e.target.checked;
                        void api
                          .updateBrowserSettings({ ultimateStealthMode: enabled })
                          .then(async () => {
                            await Promise.all([onStateRefresh(), onTabsRefresh()]);
                            if (reloadOnSwitch && activeTab && activeTab.url !== HOME_URL) {
                              await api.reloadTab(activeTab.id, true).catch(() => {});
                            }
                            ui.notify(
                              enabled
                                ? t('已开启伪装模式', 'Stealth Mode enabled')
                                : t('已关闭伪装模式', 'Stealth Mode disabled'),
                              'success',
                            );
                          })
                          .catch((err) => ui.notify(errorMessage(err), 'error'));
                      }}
                    />
                    <span>{t('伪装模式（全维度指纹 / 时区语言定位 / OS 匹配）', 'Stealth Mode (Full Fingerprint / Locale & Geo / OS Match)')}</span>
                  </label>

                  {browserSettings.ultimateStealthMode ? (
                    <div className="kv-row" style={{ marginTop: 4 }}>
                      <span>{t('OS 伪装策略', 'OS Persona')}</span>
                      <select
                        className="select"
                        style={{ maxWidth: 195, height: 28, fontSize: 12 }}
                        value={browserSettings.stealthOsProfile ?? 'auto'}
                        onChange={(e) => {
                          const osProfile = e.target.value as StealthOsProfile;
                          void api
                            .updateBrowserSettings({ stealthOsProfile: osProfile })
                            .then(async () => {
                              await onStateRefresh();
                              if (reloadOnSwitch && activeTab && activeTab.url !== HOME_URL) {
                                await api.reloadTab(activeTab.id, true).catch(() => {});
                              }
                              ui.notify(
                                t('已更新伪装 OS 策略', 'Stealth OS persona updated'),
                                'success',
                              );
                            })
                            .catch((err) => ui.notify(errorMessage(err), 'error'));
                        }}
                      >
                        <option value="auto">{t('自动 (代理用 Linux / 直连用本机)', 'Auto (Linux on Proxy / Host on Direct)')}</option>
                        <option value="linux">Linux (Chrome 134)</option>
                        <option value="win">Windows 10/11 (Chrome 134)</option>
                        <option value="mac">macOS (Chrome 134)</option>
                        <option value="host">{t('始终跟随本机系统', 'Always Match Host OS')}</option>
                      </select>
                    </div>
                  ) : null}

                  <label className="drawer-toggle">
                    <input
                      type="checkbox"
                      disabled={!activeTab || Boolean(browserSettings.ultimateStealthMode)}
                      checked={Boolean(browserSettings.ultimateStealthMode || activeTab?.fingerprintProtection)}
                      onChange={(e) => {
                        if (!activeTab) return;
                        const enabled = e.target.checked;
                        void api
                          .setTabFingerprint(activeTab.id, enabled, reloadOnSwitch)
                          .then(onTabsRefresh)
                          .then(() =>
                            ui.notify(
                              enabled
                                ? t('已开启强防关联指纹保护', 'Strong anti-correlation fingerprint protection enabled')
                                : t('已关闭强防关联指纹保护', 'Strong anti-correlation fingerprint protection disabled'),
                              'success',
                            ),
                          )
                          .catch((err) =>
                            ui.notify(
                              t(`设置指纹保护失败：${errorMessage(err)}`, `Failed to set fingerprint protection: ${errorMessage(err)}`),
                              'error',
                            ),
                          );
                      }}
                    />
                    <span>
                      {t('强防关联指纹保护（Canvas / WebGL / UA）', 'Strong anti-correlation fingerprint protection (Canvas / WebGL / UA)')}
                      {browserSettings.ultimateStealthMode ? t(' · 已由伪装模式全局接管', ' · Managed by Stealth') : ''}
                    </span>
                  </label>

                  {activeTab ? (
                    <RouteLiveTraffic
                      activeTabId={activeTab.id}
                      activeOutboundTag={activeOutboundTag}
                    />
                  ) : null}

                  <div className="drawer-btn-row">
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={probingIp || !activeResolvedNode}
                      onClick={() => void handleProbeActiveIp()}
                    >
                      <GaugeIcon size={13} />
                      <span>{probingIp ? t('查询中…', 'Checking…') : t('测速查 IP', 'Test & Check IP')}</span>
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      disabled={clearingTab || !activeTab}
                      onClick={() => void handleClearTabData()}
                    >
                      <TrashIcon size={13} />
                      <span>{t('清空数据', 'Clear Data')}</span>
                    </button>
                  </div>
                </div>

                <div className="seg-tabs" role="tablist">
                  <button
                    type="button"
                    className={`seg-tab${drawerMode === 'country' ? ' is-active' : ''}`}
                    onClick={() => setDrawerMode('country')}
                  >
                    {t('按国家最快', 'Fastest by Country')}
                  </button>
                  <button
                    type="button"
                    className={`seg-tab${drawerMode === 'node' ? ' is-active' : ''}`}
                    onClick={() => setDrawerMode('node')}
                  >
                    {t(`单节点 (${nodes.length})`, `Single Node (${nodes.length})`)}
                  </button>
                </div>

                <input
                  value={drawerSearch}
                  onChange={(e) => setDrawerSearch(e.target.value)}
                  placeholder={
                    drawerMode === 'country'
                      ? t('过滤国家 / 地区代码或节点…', 'Filter country, region code or node…')
                      : t('过滤节点名称 / 服务器 / IP…', 'Filter node name / server / IP…')
                  }
                />

                <label className="drawer-toggle">
                  <input
                    type="checkbox"
                    checked={reloadOnSwitch}
                    onChange={(e) => setReloadOnSwitch(e.target.checked)}
                  />
                  <span>{t('切换出口后自动刷新页面', 'Reload the page after switching outbound')}</span>
                </label>

                <div className="drawer-list">
                  <div
                    className={`drawer-row${effectiveNodeId === DIRECT_NODE_ID ? ' is-selected' : ''}`}
                  >
                    <button
                      type="button"
                      className="drawer-row-main"
                      disabled={switchingTarget === DIRECT_NODE_ID}
                      onClick={() => void applyRouteTarget(DIRECT_NODE_ID)}
                    >
                      <span className="drawer-row-name">
                        <span className="cc-badge" style={{ marginRight: 6 }}>LOC</span>
                        {t('直连 (本机 IP)', 'Direct (local IP)')}
                      </span>
                      {effectiveNodeId === DIRECT_NODE_ID ? <CheckIcon size={14} /> : null}
                    </button>
                    <button
                      type="button"
                      className="icon-btn"
                      title={t('用直连新建标签页', 'New tab with direct connection')}
                      onClick={() => void onCreateTab(DIRECT_NODE_ID)}
                    >
                      <PlusIcon size={13} />
                    </button>
                  </div>

                  {drawerMode === 'country'
                    ? filteredCountryGroups.map((group) => {
                        const targetId = makeCountryTargetId(group.code);
                        const isCur = effectiveNodeId === targetId;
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
                                <span>{countryName(group.code, group.name)}</span>
                                <span style={{ color: 'var(--text-subtle)', marginLeft: 5, fontSize: 11.5 }}>
                                  ({group.nodes.length})
                                </span>
                              </span>
                              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                                {fast ? (
                                  <span className={`pill-latency ${latencyTone(fast.latencyMs)}`}>
                                    {fast.exitIp ? fast.exitIp : formatLatency(fast.latencyMs, lang)}
                                  </span>
                                ) : null}
                                {isCur ? <CheckIcon size={14} /> : null}
                              </span>
                            </button>
                            <button
                              type="button"
                              className="icon-btn"
                              title={t(
                                `用 ${countryName(group.code, group.name)} 最快节点新建标签页`,
                                `New tab with the fastest ${countryName(group.code, group.name)} node`,
                              )}
                              onClick={() => void onCreateTab(targetId)}
                            >
                              <PlusIcon size={13} />
                            </button>
                          </div>
                        );
                      })
                    : filteredDrawerNodes.map((node) => {
                        const isCur = effectiveNodeId === node.id;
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
                                    ? `${formatLatency(node.latencyMs, lang)} · ${node.exitIp}`
                                    : formatLatency(node.latencyMs, lang)}
                                </span>
                                {isCur ? <CheckIcon size={14} /> : null}
                              </span>
                            </button>
                            <button
                              type="button"
                              className="icon-btn"
                              title={t(`用 ${node.name} 新建标签页`, `New tab with ${node.name}`)}
                              onClick={() => void onCreateTab(node.id)}
                            >
                              <PlusIcon size={13} />
                            </button>
                          </div>
                        );
                      })}
                  {drawerSearch.trim() &&
                  (drawerMode === 'country' ? filteredCountryGroups.length : filteredDrawerNodes.length) === 0 ? (
                    <div className="empty-inline">
                      {t('没有匹配的国家或节点。', 'No matching country or node.')}
                    </div>
                  ) : null}
                </div>
              </div>
            </>
          ) : rightPanel === 'menu' ? (
            <>
              <div className="drawer-head">
                <h3>{t('设置及其他', 'Settings & More')}</h3>
                <button
                  type="button"
                  className="icon-btn"
                  title={t('关闭', 'Close')}
                  onClick={() => onSetRightPanel(null)}
                >
                  <CloseIcon size={15} />
                </button>
              </div>
              <div className="drawer-body">
                <div className="edge-menu-list">
                  <button
                    type="button"
                    data-nav="settings"
                    className="edge-menu-item"
                    onClick={() => {
                      onSetRightPanel(null);
                      onOpenSettings('nodes');
                    }}
                  >
                    <span className="edge-menu-left">
                      <SettingsIcon size={15} />
                      <span>{t(`设置与节点订阅 (${nodes.length})`, `Settings & Node Subscriptions (${nodes.length})`)}</span>
                    </span>
                    <span className="edge-menu-kbd">{t('节点 / 内核', 'Nodes / Core')}</span>
                  </button>

                  <button
                    type="button"
                    data-nav="extensions"
                    className="edge-menu-item"
                    onClick={() => onSetRightPanel('extensions')}
                  >
                    <span className="edge-menu-left">
                      <PuzzleIcon size={15} />
                      <span>{t(`扩展程序 (${extensions.length})`, `Extensions (${extensions.length})`)}</span>
                    </span>
                    <span className="edge-menu-kbd">.zip / .crx</span>
                  </button>

                  <button
                    type="button"
                    data-nav="profiles"
                    className="edge-menu-item"
                    onClick={() => onSetRightPanel('profiles')}
                  >
                    <span className="edge-menu-left">
                      <ShieldIcon size={15} />
                      <span>{t(`环境 (Profile) 管理 (${profilesCount})`, `Environments (${profilesCount})`)}</span>
                    </span>
                    <span className="edge-menu-kbd">{t('多账号隔离', 'Isolated identities')}</span>
                  </button>

                  <button
                    type="button"
                    data-nav="assets"
                    className="edge-menu-item"
                    onClick={() => onSetRightPanel('assets')}
                  >
                    <span className="edge-menu-left">
                      <LayersIcon size={15} />
                      <span>{t(`代理资产 (${proxyAssets.length})`, `Proxy assets (${proxyAssets.length})`)}</span>
                    </span>
                    <span className="edge-menu-kbd">
                      {expiringAssetCount > 0
                        ? t(`${expiringAssetCount} 个即将到期`, `${expiringAssetCount} expiring`)
                        : t('住宅 / 静态 IP', 'Residential / static')}
                    </span>
                  </button>

                  <div className="edge-menu-sep" />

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
                      <span>{t('新建标签页', 'New Tab')}</span>
                    </span>
                    <span className="edge-menu-kbd">{formatShortcutLabel('new-tab', hostPlatform)}</span>
                  </button>

                  <button
                    type="button"
                    className="edge-menu-item"
                    onClick={() => {
                      void api.reopenClosedTab();
                      onSetRightPanel(null);
                    }}
                  >
                    <span className="edge-menu-left">
                      <HistoryIcon size={15} />
                      <span>{t('重新打开关闭的标签页', 'Reopen Closed Tab')}</span>
                    </span>
                    <span className="edge-menu-kbd">{formatShortcutLabel('reopen-closed-tab', hostPlatform)}</span>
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
                      <span>{t('新建窗口', 'New Window')}</span>
                    </span>
                    <span className="edge-menu-kbd">{formatShortcutLabel('new-window', hostPlatform)}</span>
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
                      <span>{t('新建 InPrivate 隐私标签页', 'New InPrivate Tab')}</span>
                    </span>
                    <span className="edge-menu-kbd">{formatShortcutLabel('new-incognito-tab', hostPlatform)}</span>
                  </button>

                  <div className="edge-menu-sep" />

                  <div className="edge-zoom-row">
                    <span>{t('缩放', 'Zoom')}</span>
                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={!activeTab || zoomAtMin}
                        title={t('缩小', 'Zoom out')}
                        onClick={() => {
                          if (!activeTab) return;
                          void onZoomChange(zoomFactor - 0.1).catch((err) =>
                            ui.notify(errorMessage(err), 'error'),
                          );
                        }}
                      >
                        −
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm mono"
                        style={{ minWidth: 50 }}
                        disabled={!activeTab}
                        title={t('重置为 100%', 'Reset zoom to 100%')}
                        onClick={() => {
                          if (!activeTab) return;
                          void onZoomChange(1).catch((err) =>
                            ui.notify(errorMessage(err), 'error'),
                          );
                        }}
                      >
                        {Math.round(zoomFactor * 100)}%
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={!activeTab || zoomAtMax}
                        title={t('放大', 'Zoom in')}
                        onClick={() => {
                          if (!activeTab) return;
                          void onZoomChange(zoomFactor + 0.1).catch((err) =>
                            ui.notify(errorMessage(err), 'error'),
                          );
                        }}
                      >
                        +
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        title={t(
                          `切换全屏 (${formatShortcutLabel('toggle-fullscreen', hostPlatform)})`,
                          `Toggle Fullscreen (${formatShortcutLabel('toggle-fullscreen', hostPlatform)})`,
                        )}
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
                      <span>{t(`收藏夹 (${bookmarks.length})`, `Bookmarks (${bookmarks.length})`)}</span>
                    </span>
                    <span className="edge-menu-kbd">{formatShortcutLabel('toggle-bookmarks', hostPlatform)}</span>
                  </button>

                  <button
                    type="button"
                    className="edge-menu-item"
                    onClick={() => onSetRightPanel('history')}
                  >
                    <span className="edge-menu-left">
                      <HistoryIcon size={15} />
                      <span>{t('历史记录', 'History')}</span>
                    </span>
                    <span className="edge-menu-kbd">{formatShortcutLabel('toggle-history', hostPlatform)}</span>
                  </button>

                  <button
                    type="button"
                    className="edge-menu-item"
                    onClick={() => onSetRightPanel('downloads')}
                  >
                    <span className="edge-menu-left">
                      <DownloadIcon size={15} />
                      <span>{t(`下载内容 (${downloads.length})`, `Downloads (${downloads.length})`)}</span>
                    </span>
                    <span className="edge-menu-kbd">{formatShortcutLabel('toggle-downloads', hostPlatform)}</span>
                  </button>

                  <button
                    type="button"
                    data-nav="ai"
                    className="edge-menu-item"
                    title={t('AI 多 IP 工作台 · 技能 / 已连接 Agent / 历史 / MCP', 'AI Multi-IP Hub · Skills / Agents / History / MCP')}
                    onClick={() => {
                      onSetRightPanel(null);
                      onOpenAiMode?.();
                    }}
                  >
                    <span className="edge-menu-left">
                      <BotIcon size={15} />
                      <span>{t('AI 模式', 'AI Mode')}</span>
                    </span>
                    <span className="edge-menu-kbd" style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                      <span
                        className={`ai-dot${
                          !agentStatus?.running ? ' is-off' : agentStatus.paused ? ' is-paused' : ''
                        }`}
                      />
                      {t('工作台', 'Hub')}
                    </span>
                  </button>

                  <button
                    type="button"
                    className="edge-menu-item"
                    onClick={() => onSetRightPanel('ai')}
                  >
                    <span className="edge-menu-left">
                      <BotIcon size={15} />
                      <span>{t('AI Agent 控制与 MCP', 'AI Agent Control & MCP')}</span>
                    </span>
                    <span className="edge-menu-kbd">
                      {agentStatus.paused
                        ? t('已暂停', 'Paused')
                        : agentStatus.running
                          ? `:${agentStatus.port}`
                          : t('已关闭', 'Off')}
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
                      <span>{t('删除浏览数据', 'Clear Browsing Data')}</span>
                    </span>
                    <span className="edge-menu-kbd">{formatShortcutLabel('clear-browsing-data', hostPlatform)}</span>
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
                      <span>{t('打印', 'Print')}</span>
                    </span>
                    <span className="edge-menu-kbd">{formatShortcutLabel('print-page', hostPlatform)}</span>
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
                      <span>{t('翻译网页', 'Translate Page')}</span>
                    </span>
                    <span className="edge-menu-kbd">{t('中文', 'Chinese')}</span>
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
                      <span>{isSplit ? t('退出分屏', 'Exit Split View') : t('分屏', 'Split View')}</span>
                    </span>
                    <span className="edge-menu-kbd">{t('双标签', 'Dual Tab')}</span>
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
                      <span>{t('网页截图', 'Screenshot')}</span>
                    </span>
                    <span className="edge-menu-kbd">{formatShortcutLabel('capture-screenshot', hostPlatform)}</span>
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
                      <span>{t('在页面上查找', 'Find on Page')}</span>
                    </span>
                    <span className="edge-menu-kbd">{formatShortcutLabel('find-in-page', hostPlatform)}</span>
                  </button>

                  <div className="edge-menu-sep" />

                  <button
                    type="button"
                    className="edge-menu-item"
                    onClick={() => {
                      onSetRightPanel(null);
                      if (onCheckUpdates) {
                        onCheckUpdates();
                      } else {
                        onOpenSettings('core');
                      }
                    }}
                  >
                    <span className="edge-menu-left">
                      <ReloadIcon size={15} />
                      <span>
                        {updateStatus?.stage === 'available' || updateStatus?.stage === 'downloaded'
                          ? t(
                              `发现新版本 v${updateStatus.latestVersion ?? ''}`,
                              `Update available v${updateStatus.latestVersion ?? ''}`,
                            )
                          : t('检查软件更新', 'Check for Updates')}
                      </span>
                    </span>
                    <span className="edge-menu-kbd">
                      {updateStatus?.stage === 'downloaded'
                        ? t('可安装', 'Ready')
                        : updateStatus?.currentVersion
                          ? `v${updateStatus.currentVersion}`
                          : ''}
                    </span>
                  </button>

                  <button type="button" className="edge-menu-item" onClick={onToggleTheme}>
                    <span className="edge-menu-left">
                      <span>{theme === 'light' ? '🌙' : '☀️'}</span>
                      <span>{theme === 'light' ? t('切换到深色外观', 'Switch to Dark Theme') : t('切换到浅色外观', 'Switch to Light Theme')}</span>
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
                      <span>
                        {browserSettings?.keepRunningInBackground !== false
                          ? t('关闭窗口（保持后台运行）', 'Close Window (Keep in Background)')
                          : t('关闭 PrismX 棱镜工作台', 'Close PrismX Workbench')}
                      </span>
                    </span>
                    <span className="edge-menu-kbd">{formatShortcutLabel('close-window', hostPlatform)}</span>
                  </button>

                  <button
                    type="button"
                    className="edge-menu-item"
                    onClick={() => void (api.quitApp?.() ?? api.windowClose())}
                  >
                    <span className="edge-menu-left">
                      <PowerIcon size={15} />
                      <span>{t('彻底退出 PrismX', 'Quit PrismX Completely')}</span>
                    </span>
                    <span className="edge-menu-kbd">{hostPlatform === 'darwin' ? '⌘Q' : ''}</span>
                  </button>
                </div>
              </div>
            </>
          ) : rightPanel === 'extensions' ? (
            <>
              <div className="drawer-head">
                <h3>{t(`扩展程序 (${extensions.length})`, `Extensions (${extensions.length})`)}</h3>
                <button
                  type="button"
                  className="icon-btn"
                  title={t('关闭', 'Close')}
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
                          ui.notify(
                            t(`已安装扩展：${added.name} v${added.version}`, `Extension installed: ${added.name} v${added.version}`),
                            'success',
                          );
                        }
                      } catch (err) {
                        ui.notify(t(`安装失败：${errorMessage(err)}`, `Install failed: ${errorMessage(err)}`), 'error');
                      } finally {
                        setInstallingExt(false);
                      }
                    }}
                  >
                    <PuzzleIcon size={13} />
                    <span>{installingExt ? t('安装中…', 'Installing…') : t('导入 .zip / .crx', 'Import .zip / .crx')}</span>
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
                          ui.notify(
                            t(`已加载扩展：${added.name} v${added.version}`, `Extension loaded: ${added.name} v${added.version}`),
                            'success',
                          );
                        }
                      } catch (err) {
                        ui.notify(t(`加载失败：${errorMessage(err)}`, `Load failed: ${errorMessage(err)}`), 'error');
                      } finally {
                        setInstallingExt(false);
                      }
                    }}
                  >
                    <span>{t('加载解压目录', 'Load Unpacked Folder')}</span>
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
                      ui.notify(
                        t(
                          '请拖入包含 manifest.json 的 Chrome 扩展 .zip 或 .crx 文件',
                          'Drop a Chrome extension .zip or .crx file that contains manifest.json',
                        ),
                        'error',
                      );
                      return;
                    }
                    const filePath = api.getPathForFile(file);
                    if (!filePath) {
                      ui.notify(
                        t(
                          '无法读取拖入文件路径，请点击「导入 .zip / .crx」选择',
                          'Could not read the dropped file path. Click "Import .zip / .crx" to choose it instead.',
                        ),
                        'error',
                      );
                      return;
                    }
                    setInstallingExt(true);
                    try {
                      const added = await api.installExtensionZip(filePath);
                      if (added) {
                        await onStateRefresh();
                        ui.notify(
                          t(`已安装扩展：${added.name} v${added.version}`, `Extension installed: ${added.name} v${added.version}`),
                          'success',
                        );
                      }
                    } catch (err) {
                      ui.notify(t(`安装失败：${errorMessage(err)}`, `Install failed: ${errorMessage(err)}`), 'error');
                    } finally {
                      setInstallingExt(false);
                    }
                  }}
                >
                  {t('把 Chrome 插件 ', 'Drop a Chrome extension ')}<strong>.zip</strong>
                  {t(' 或 ', ' or ')}<strong>.crx</strong>
                  {t(' 拖放到此处即可安装', ' here to install it')}
                </div>

                {extensions.length === 0 ? (
                  <div className="empty-inline">
                    {t('暂未安装插件。支持导入任意含 ', 'No extensions installed. Import any Chrome / Edge extension containing ')}
                    <code>manifest.json</code>
                    {t(
                      ' 的 Chrome / Edge 扩展 .zip / .crx 包或已解压目录，所有持久标签页自动加载。',
                      ' as a .zip / .crx package or unpacked folder; all persistent tabs load it automatically.',
                    )}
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
                                  {t('已挂载', 'Mounted')}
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
                                {t('加载警告：', 'Load warning: ')}
                                {ext.lastError}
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
                            <span>{ext.enabled ? t('已启用', 'Enabled') : t('已停用', 'Disabled')}</span>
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
                                  {t('弹窗', 'Popup')}
                                </button>
                                <button
                                  type="button"
                                  className="btn btn-secondary btn-sm"
                                  disabled={!ext.enabled}
                                  title={t('在新标签页中打开扩展页面', 'Open the extension page in a new tab')}
                                  onClick={async () => {
                                    try {
                                      await api.openExtensionPage(ext.id, 'popup');
                                      await onTabsRefresh();
                                    } catch (err) {
                                      ui.notify(errorMessage(err), 'error');
                                    }
                                  }}
                                >
                                  {t('标签页', 'Tab')}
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
                                {t('选项', 'Options')}
                              </button>
                            ) : null}
                            <button
                              type="button"
                              className="icon-btn"
                              title={t('重载扩展', 'Reload extension')}
                              onClick={async () => {
                                try {
                                  await api.reloadExtension(ext.id);
                                  await onStateRefresh();
                                  ui.notify(t(`已重载扩展：${ext.name}`, `Extension reloaded: ${ext.name}`), 'success');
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
                              title={t('打开扩展目录', 'Open extension folder')}
                              onClick={() => void api.openExtensionFolder(ext.id)}
                            >
                              {t('目录', 'Folder')}
                            </button>
                            <ConfirmButton
                              className="icon-btn"
                              title={t('卸载扩展', 'Uninstall extension')}
                              onConfirm={() =>
                                api
                                  .removeExtension(ext.id)
                                  .then(() => onStateRefresh())
                                  .then(() =>
                                    ui.notify(
                                      t(`已卸载扩展：${ext.name}`, `Extension removed: ${ext.name}`),
                                      'info',
                                    ),
                                  )
                                  .catch((err) => ui.notify(errorMessage(err), 'error'))
                              }
                            >
                              <TrashIcon size={13} />
                            </ConfirmButton>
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
                <h3>{t('AI Agent 浏览器控制', 'AI Agent Browser Control')}</h3>
                <button
                  type="button"
                  className="icon-btn"
                  title={t('关闭', 'Close')}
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
                      {agentStatus.running ? agentStatus.url : t('未运行', 'Not running')}
                    </strong>
                  </div>
                  <div className="kv-row">
                    <span>{t('CDP 远程调试', 'CDP Remote Debugging')}</span>
                    <strong className="mono">
                      {agentStatus.cdpActive ? agentStatus.cdpUrl : t('未启用（需重启）', 'Disabled (restart required)')}
                    </strong>
                  </div>
                  <div className="drawer-badges">
                    <span className={`badge ${agentStatus.running ? 'badge-success' : ''}`}>
                      {agentStatus.running ? t('API 就绪', 'API Ready') : t('API 停止', 'API Stopped')}
                    </span>
                    <span className={`badge ${agentStatus.paused ? 'badge-warn' : 'badge-success'}`}>
                      {agentStatus.paused ? t('已人工暂停', 'Manually Paused') : t('允许执行', 'Allowed')}
                    </span>
                  </div>
                  <div className="drawer-btn-row">
                    <button
                      type="button"
                      className={`btn btn-sm ${agentStatus.paused ? 'btn-primary' : 'btn-secondary'}`}
                      onClick={async () => {
                        await api.setAgentPaused(!agentStatus.paused);
                        await onStateRefresh();
                        ui.notify(
                          agentStatus.paused
                            ? t('已恢复 AI 控制', 'AI control resumed')
                            : t('已暂停 AI 控制', 'AI control paused'),
                          'info',
                        );
                      }}
                    >
                      {agentStatus.paused ? <PlayIcon size={13} /> : <PauseIcon size={13} />}
                      <span>{agentStatus.paused ? t('恢复 AI 控制', 'Resume AI Control') : t('暂停 AI 控制', 'Pause AI Control')}</span>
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
                          ui.notify(
                            t(
                              `已解析 ${snap.elements.length} 个可交互元素 (@e1..@e${snap.elements.length})`,
                              `Parsed ${snap.elements.length} interactive element(s) (@e1..@e${snap.elements.length})`,
                            ),
                            'success',
                          );
                        } catch (err) {
                          ui.notify(t(`快照失败：${errorMessage(err)}`, `Snapshot failed: ${errorMessage(err)}`), 'error');
                        } finally {
                          setCapturingSnapshot(false);
                        }
                      }}
                    >
                      <BotIcon size={13} />
                      <span>{capturingSnapshot ? t('解析中…', 'Parsing…') : t('测试当前页快照', 'Test Current Page Snapshot')}</span>
                    </button>
                  </div>
                </div>

                {snapshotPreview ? (
                  <div className="drawer-box">
                    <div className="kv-row">
                      <span>{t('快照元素', 'Snapshot Elements')}</span>
                      <strong>
                        {t(
                          `${snapshotPreview.elements.length} 个 (@e1..@e${snapshotPreview.elements.length})`,
                          `${snapshotPreview.elements.length} element(s) (@e1..@e${snapshotPreview.elements.length})`,
                        )}
                      </strong>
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
                    <span>{t('启用本地 Agent HTTP API (127.0.0.1)', 'Enable local Agent HTTP API (127.0.0.1)')}</span>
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
                    <span>{t('Agent 点击 / 输入时蓝色高亮目标元素', 'Highlight target elements in blue when the Agent clicks / types')}</span>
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
                    <span>{t('要求 Bearer Token 鉴权', 'Require Bearer Token authentication')}</span>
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
                          ui.notify(t('已复制 Token', 'Token copied'), 'success');
                        }}
                      >
                        <CopyIcon size={12} />
                      </button>
                    </div>
                  ) : null}

                  <div className="ai-port-row">
                    <label>
                      <span>{t('API 端口', 'API Port')}</span>
                      <input
                        value={aiPortDraft}
                        onChange={(e) => setAiPortDraft(e.target.value)}
                        style={{ width: 82 }}
                      />
                    </label>
                    <label>
                      <span>{t('CDP 端口', 'CDP Port')}</span>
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
                          ui.notify(
                            t(
                              'AI 端口配置已更新（CDP 端口变更将在下次重启生效）',
                              'AI port settings updated (CDP port changes take effect after the next restart)',
                            ),
                            'success',
                          );
                        } catch (err) {
                          ui.notify(errorMessage(err), 'error');
                        } finally {
                          setSavingAi(false);
                        }
                      }}
                    >
                      {t('应用', 'Apply')}
                    </button>
                  </div>
                </div>

                {mcpInfo ? (
                  <div className="drawer-box">
                    <div className="kv-row">
                      <span>{t('MCP / Agent 接入配置', 'MCP / Agent Connection Config')}</span>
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
                            2
                          );
                          await copyText(cfg);
                          ui.notify(t('已复制 MCP Server JSON 配置', 'MCP Server JSON config copied'), 'success');
                        }}
                      >
                        <CopyIcon size={12} />
                        <span>{t('复制 MCP 配置', 'Copy MCP Config')}</span>
                      </button>
                    </div>
                    <pre className="ai-code-block">{`# HTTP API (${t('任意 Agent / Python / curl', 'any Agent / Python / curl')})
curl ${mcpInfo.apiUrl}/api/v1/tabs/active/snapshot

# Playwright / Puppeteer CDP
chromium.connectOverCDP("${mcpInfo.cdpUrl}")

# Built-in MCP Script (无需安装 Node，Electron 自带运行时)
ELECTRON_RUN_AS_NODE=1 "${mcpInfo.nodePath}" "${mcpInfo.serverScriptPath}"`}</pre>
                  </div>
                ) : null}

                <div className="kv-row" style={{ marginTop: 4 }}>
                  <strong>{t(`实时 AI 操作日志 (${agentLogs.length})`, `Live AI Action Logs (${agentLogs.length})`)}</strong>
                  {agentLogs.length > 0 ? (
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => void onClearAgentLogs()}
                    >
                      {t('清空', 'Clear')}
                    </button>
                  ) : null}
                </div>
                {agentLogs.length === 0 ? (
                  <div className="empty-inline">
                    {t('等待外部 Agent 通过 HTTP API 或 MCP 接入…', 'Waiting for an external Agent to connect via HTTP API or MCP…')}
                  </div>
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
                <h3>{t(`收藏夹 (${bookmarks.length})`, `Bookmarks (${bookmarks.length})`)}</h3>
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    title={t('从 Chrome / Edge / Firefox 导入书签 HTML', 'Import bookmarks HTML from Chrome / Edge / Firefox')}
                    onClick={() =>
                      void api
                        .importBookmarks()
                        .then((res) => {
                          void onStateRefresh();
                          if (!res.canceled) {
                            ui.notify(
                              t(`已导入 ${res.added} 个书签`, `Imported ${res.added} bookmarks`),
                              res.added > 0 ? 'success' : 'info'
                            );
                          }
                        })
                        .catch((err) => ui.notify(errorMessage(err), 'error'))
                    }
                  >
                    {t('导入', 'Import')}
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    disabled={bookmarks.length === 0}
                    title={t('导出为浏览器可导入的 HTML', 'Export as browser-importable HTML')}
                    onClick={() =>
                      void api
                        .exportBookmarks()
                        .then((res) => {
                          if (res.canceled) return;
                          ui.notify(
                            t(`已导出 ${res.count} 个书签`, `Exported ${res.count} bookmarks`),
                            'success'
                          );
                        })
                        .catch((err) => ui.notify(errorMessage(err), 'error'))
                    }
                  >
                    {t('导出', 'Export')}
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    title={t('关闭', 'Close')}
                    onClick={() => onSetRightPanel(null)}
                  >
                    <CloseIcon size={15} />
                  </button>
                </div>
              </div>
              <div className="drawer-body">
                <input
                  className="input"
                  placeholder={t('搜索收藏夹…', 'Search bookmarks…')}
                  value={bookmarkQuery}
                  onChange={(e) => setBookmarkQuery(e.target.value)}
                  style={{ marginBottom: 8 }}
                />
                {bookmarks.length === 0 ? (
                  <div className="empty-inline">
                    {t('点击地址栏右侧 ☆ 即可收藏当前网页。', 'Click ☆ on the right side of the address bar to bookmark the current page.')}
                  </div>
                ) : filteredBookmarks.length === 0 ? (
                  <div className="empty-inline">
                    {t('没有匹配的书签。', 'No matching bookmarks.')}
                  </div>
                ) : (
                  <div className="drawer-list">
                    {filteredBookmarks.map((item) => (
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
                          title={t('在新标签页打开', 'Open in new tab')}
                          onClick={() => void onCreateTab(activeTab?.nodeId, item.url)}
                        >
                          <PlusIcon size={13} />
                        </button>
                        <button
                          type="button"
                          className="icon-btn"
                          title={t('删除', 'Delete')}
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
                <h3>{t(`历史记录 (${history.length})`, `History (${history.length})`)}</h3>
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  {history.length > 0 ? (
                    <ConfirmButton
                      className="btn btn-ghost btn-sm"
                      onConfirm={() =>
                        api
                          .clearHistory()
                          .then(onStateRefresh)
                          .catch((err) => ui.notify(errorMessage(err), 'error'))
                      }
                    >
                      {t('清空', 'Clear')}
                    </ConfirmButton>
                  ) : null}
                  <button
                    type="button"
                    className="icon-btn"
                    title={t('关闭', 'Close')}
                    onClick={() => onSetRightPanel(null)}
                  >
                    <CloseIcon size={15} />
                  </button>
                </div>
              </div>
              <div className="drawer-body">
                <input
                  className="input"
                  placeholder={t('搜索历史记录…', 'Search history…')}
                  value={historyQuery}
                  onChange={(e) => setHistoryQuery(e.target.value)}
                  style={{ marginBottom: 8 }}
                />
                {history.length === 0 ? (
                  <div className="empty-inline">{t('暂无浏览历史记录。', 'No browsing history yet.')}</div>
                ) : filteredHistory.length === 0 ? (
                  <div className="empty-inline">{t('没有匹配的历史记录。', 'No matching history entries.')}</div>
                ) : (
                  <>
                    <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginBottom: 8 }}>
                      {t(
                        '点击记录将恢复当时的 Cookie、登录态与出口环境继续浏览',
                        'Click an entry to resume with its original cookies, login session, and outbound route',
                      )}
                    </div>
                    <div className="drawer-list">
                      {filteredHistory.map((item) => {
                        const histCode = extractCountryCode(item.nodeId);
                        const histNode = resolveNodeByTarget(item.nodeId);
                        const histInfo = histCode
                          ? countryByCode.get(histCode) ?? getCountryInfoByCode(histCode)
                          : null;
                        const routeBadge =
                          item.nodeId === DIRECT_NODE_ID || !item.nodeId
                            ? t('直连', 'Direct')
                            : histInfo
                              ? `${histInfo.code} ${countryName(histInfo.code, histInfo.name)}`
                              : histNode
                                ? truncate(histNode.name, 14)
                                : item.nodeId;
                        return (
                          <div key={item.id} className="panel-list-item">
                            <button
                              type="button"
                              className="panel-list-main"
                              onClick={() => void onResumeHistory(item)}
                            >
                              <span className="panel-list-title">{truncate(item.title || item.url, 26)}</span>
                              <span className="panel-list-sub" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 4 }}>
                                <span>{formatClock(new Date(item.visitedAt).toISOString())}</span>
                                <span className="cc-badge">{routeBadge}</span>
                                {item.partition ? (
                                  <span
                                    style={{
                                      fontSize: 10.5,
                                      padding: '1px 5px',
                                      borderRadius: 4,
                                      background: 'rgba(16, 185, 129, 0.14)',
                                      color: 'var(--success, #10b981)',
                                    }}
                                  >
                                    {t('Cookie 会话', 'Cookie Session')}
                                  </span>
                                ) : null}
                                <span>{truncate(item.url, 24)}</span>
                              </span>
                            </button>
                            <button
                              type="button"
                              className="icon-btn"
                              title={t('用全新独立环境打开（不含历史 Cookie）', 'Open in a fresh isolated session (without historical cookies)')}
                              onClick={() => void onCreateTab(activeTab?.nodeId, item.url)}
                            >
                              <PlusIcon size={13} />
                            </button>
                            <button
                              type="button"
                              className="icon-btn"
                              title={t('删除这条历史记录', 'Remove this history entry')}
                              onClick={() => void api.removeHistoryEntry(item.id).then(onStateRefresh)}
                            >
                              <TrashIcon size={13} />
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  </>
                )}
              </div>
            </>
          ) : rightPanel === 'assets' ? (
            <>
              <div className="drawer-head">
                <h3>{t(`代理资产 (${proxyAssets.length})`, `Proxy assets (${proxyAssets.length})`)}</h3>
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    disabled={proxyAssets.length === 0}
                    onClick={() => {
                      setAssetBusy(true);
                      void api
                        .testAllAssets()
                        .then((res) => {
                          void onStateRefresh();
                          ui.notify(
                            t(`测活完成：${res.tested - res.failed}/${res.tested} 可用`, `Tested: ${res.tested - res.failed}/${res.tested} healthy`),
                            res.failed > 0 ? 'info' : 'success',
                          );
                        })
                        .catch((err) => ui.notify(errorMessage(err), 'error'))
                        .finally(() => setAssetBusy(false));
                    }}
                  >
                    {assetBusy ? t('测活中…', 'Testing…') : t('全部测活', 'Test all')}
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    disabled={proxyAssets.length === 0}
                    onClick={() =>
                      void api
                        .exportAssets()
                        .then((res) => {
                          if (res.canceled) return;
                          ui.notify(t(`已导出 ${res.count} 个代理资产`, `Exported ${res.count} assets`), 'success');
                        })
                        .catch((err) => ui.notify(errorMessage(err), 'error'))
                    }
                  >
                    {t('导出', 'Export')}
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    title={t('关闭', 'Close')}
                    onClick={() => onSetRightPanel(null)}
                  >
                    <CloseIcon size={15} />
                  </button>
                </div>
              </div>
              <div className="drawer-body">
                <input
                  className="input"
                  placeholder={t('搜索代理资产…', 'Search proxy assets…')}
                  value={assetQuery}
                  onChange={(e) => setAssetQuery(e.target.value)}
                  style={{ marginBottom: 8 }}
                />
                <div className="drawer-box" style={{ marginBottom: 10 }}>
                  <div className="profile-card-sub" style={{ marginBottom: 6 }}>
                    {t(
                      '每行一条：host:port、host:port:user:pass、user:pass@host:port 或 socks5://user:pass@host:port。导入后即可在环境/标签页里选择。',
                      'One per line: host:port, host:port:user:pass, user:pass@host:port or socks5://user:pass@host:port.',
                    )}
                  </div>
                  <textarea
                    className="input"
                    rows={4}
                    placeholder={'gate.provider.com:8000:user:pass\n1.2.3.4:1080\nsocks5://user:pass@5.6.7.8:1080#US-LA-01'}
                    value={assetText}
                    onChange={(e) => setAssetText(e.target.value)}
                    style={{ fontFamily: 'monospace', fontSize: 11.5, marginBottom: 6 }}
                  />
                  <div style={{ display: 'flex', gap: 6, marginBottom: 6 }}>
                    <input
                      className="input"
                      style={{ flex: 1 }}
                      placeholder={t('名称前缀（可选）', 'Name prefix (optional)')}
                      value={assetPrefix}
                      onChange={(e) => setAssetPrefix(e.target.value)}
                    />
                    <select
                      className="input"
                      style={{ width: 110 }}
                      value={assetProtocol}
                      onChange={(e) => setAssetProtocol(e.target.value === 'http' ? 'http' : 'socks')}
                    >
                      <option value="socks">SOCKS5</option>
                      <option value="http">HTTP</option>
                    </select>
                  </div>
                  <div style={{ display: 'flex', gap: 6, marginBottom: 6 }}>
                    <input
                      className="input"
                      style={{ flex: 1 }}
                      placeholder={t('区域 (US/JP，可选)', 'Region (US/JP, optional)')}
                      maxLength={2}
                      value={assetRegion}
                      onChange={(e) => setAssetRegion(e.target.value.toUpperCase())}
                    />
                    <input
                      className="input"
                      style={{ flex: 1 }}
                      placeholder={t('并发上限（可选）', 'Max concurrency (optional)')}
                      value={assetMaxConc}
                      onChange={(e) => setAssetMaxConc(e.target.value.replace(/[^0-9]/g, ''))}
                    />
                  </div>
                  <input
                    className="input"
                    style={{ marginBottom: 6 }}
                    placeholder={t('粘性会话模板，如 user-session-{sid}（可选）', 'Sticky session template, e.g. user-session-{sid}')}
                    value={assetTemplate}
                    onChange={(e) => setAssetTemplate(e.target.value)}
                  />
                  <input
                    className="input"
                    style={{ marginBottom: 6 }}
                    placeholder={t('供应商提取链接（可选，用于一键换 IP）', 'Vendor extract URL (optional, for one-click rotation)')}
                    value={assetExtract}
                    onChange={(e) => setAssetExtract(e.target.value)}
                  />
                  <div className="drawer-btn-row">
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={assetBusy || !assetText.trim()}
                      onClick={() => {
                        setAssetBusy(true);
                        void api
                          .importAssets({
                            text: assetText,
                            defaultProtocol: assetProtocol,
                            namePrefix: assetPrefix.trim(),
                            region: assetRegion.trim(),
                            ...(assetMaxConc ? { maxConcurrency: Number(assetMaxConc) } : {}),
                            ...(assetTemplate.trim() ? { sessionTemplate: assetTemplate.trim() } : {}),
                            ...(assetExtract.trim() ? { extractUrl: assetExtract.trim() } : {}),
                          })
                          .then((res) => {
                            void onStateRefresh();
                            setAssetText('');
                            ui.notify(
                              t(
                                `已导入 ${res.added} 个代理资产${res.skipped ? `，跳过重复 ${res.skipped} 条` : ''}${res.errors.length ? `，${res.errors.length} 条失败` : ''}`,
                                `Imported ${res.added} assets${res.skipped ? `, ${res.skipped} duplicates skipped` : ''}${res.errors.length ? `, ${res.errors.length} failed` : ''}`,
                              ),
                              res.added > 0 ? 'success' : 'error',
                            );
                            if (res.errors.length > 0) {
                              ui.notify(res.errors[0], 'error');
                            }
                          })
                          .catch((err) => ui.notify(errorMessage(err), 'error'))
                          .finally(() => setAssetBusy(false));
                      }}
                    >
                      {t('导入代理', 'Import')}
                    </button>
                  </div>
                </div>

                <div className="drawer-box" style={{ marginBottom: 10 }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => setAssetAuditOpen((prev) => !prev)}
                    >
                      {assetAuditOpen
                        ? t('收起审计日志', 'Hide audit log')
                        : t(`审计日志 (${assetAudit.length})`, `Audit log (${assetAudit.length})`)}
                    </button>
                    {assetAuditOpen && assetAudit.length > 0 ? (
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() =>
                          void api
                            .clearAssetAudit()
                            .then(() => onStateRefresh())
                            .catch((err) => ui.notify(errorMessage(err), 'error'))
                        }
                      >
                        {t('清空', 'Clear')}
                      </button>
                    ) : null}
                  </div>
                  {assetAuditOpen ? (
                    <div
                      className="drawer-list"
                      style={{ marginTop: 6, maxHeight: 220, overflowY: 'auto' }}
                    >
                      {assetAudit.length === 0 ? (
                        <div className="empty-inline">
                          {t('暂无审计记录', 'No audit entries yet')}
                        </div>
                      ) : (
                        assetAudit.slice(0, 80).map((entry) => (
                          <div key={entry.id} className="fp-report-row">
                            <span className={entry.ok ? 'fp-report-ok' : 'fp-report-bad'}>
                              {entry.ok ? '✓' : '✕'}
                            </span>
                            <span style={{ flex: 1, minWidth: 0 }}>
                              <div>
                                {truncate(entry.assetName, 22)} ·{' '}
                                {assetActionLabel(entry.action, t)}
                              </div>
                              <div
                                className="mono"
                                style={{ fontSize: 10.5, color: 'var(--text-muted)' }}
                              >
                                {formatClock(new Date(entry.at).toISOString())}
                                {entry.profileName ? ` · ${truncate(entry.profileName, 18)}` : ''}
                                {entry.detail ? ` · ${truncate(entry.detail, 52)}` : ''}
                              </div>
                            </span>
                          </div>
                        ))
                      )}
                    </div>
                  ) : null}
                </div>

                {proxyAssets.length === 0 ? (
                  <div className="empty-inline">
                    {t(
                      '还没有代理资产。导入住宅/静态代理后，环境与标签页就能直接绑定它们，且不会随订阅刷新消失。',
                      'No proxy assets yet. Import residential/static proxies so environments and tabs can bind them permanently.',
                    )}
                  </div>
                ) : filteredAssets.length === 0 ? (
                  <div className="empty-inline">
                    {t('没有匹配的代理资产。', 'No matching proxy assets.')}
                  </div>
                ) : (
                  <div className="drawer-list">
                    {filteredAssets.map((asset) => {
                      const draft = assetDrafts[asset.id] ?? asset;
                      const health = asset.health ?? {};
                      const statusLabel =
                        asset.status === 'active'
                          ? t('可用', 'Active')
                          : asset.status === 'paused'
                            ? t('已暂停', 'Paused')
                            : asset.status === 'expired'
                              ? t('已过期', 'Expired')
                              : t('已失效', 'Dead');
                      const statusClass =
                        asset.status === 'active' ? 'chip-ok' : asset.status === 'paused' ? '' : 'chip-warn';
                      return (
                        <div key={asset.id} className="profile-card">
                          <div className="profile-card-head">
                            <span className="tab-route-dot" style={{ background: nodeAccent(`asset_${asset.id}`).color }} />
                            <span className="profile-card-name" style={{ flex: 1 }}>
                              {asset.name}
                            </span>
                            <span className="cc-badge">{asset.protocol.toUpperCase()}</span>
                            {asset.region ? <span className="cc-badge">{asset.region}</span> : null}
                            <span className={`chip chip-tiny ${statusClass}`}>{statusLabel}</span>
                          </div>
                          <div className="profile-card-sub mono">
                            {asset.server}:{asset.port}
                            {health.latencyMs ? ` · ${formatLatency(health.latencyMs, lang)}` : ''}
                            {health.exitIp ? ` · ${health.exitIp}${health.exitLocation ? ` (${health.exitLocation})` : ''}` : ''}
                          </div>
                          {health.lastError ? (
                            <div className="profile-card-sub" style={{ color: 'var(--red-text)' }}>
                              {truncate(health.lastError, 90)}
                            </div>
                          ) : null}
                          <div className="profile-card-actions">
                            <button
                              type="button"
                              className="btn btn-primary btn-sm"
                              onClick={() =>
                                void onCreateTab(`asset_${asset.id}`).catch((err) =>
                                  ui.notify(errorMessage(err), 'error'),
                                )
                              }
                            >
                              {t('开标签页', 'Open tab')}
                            </button>
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              onClick={() =>
                                void api
                                  .testAsset(asset.id)
                                  .then(() => onStateRefresh())
                                  .catch((err) => ui.notify(errorMessage(err), 'error'))
                              }
                            >
                              {t('测活', 'Test')}
                            </button>
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              onClick={() =>
                                void api
                                  .rotateAsset(asset.id)
                                  .then(() => onStateRefresh())
                                  .then(() => ui.notify(t('已换 IP', 'IP rotated'), 'success'))
                                  .catch((err) => ui.notify(errorMessage(err), 'error'))
                              }
                            >
                              {t('换 IP', 'Rotate')}
                            </button>
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm"
                              onClick={() =>
                                void api
                                  .updateAsset({
                                    ...asset,
                                    status: asset.status === 'paused' ? 'active' : 'paused',
                                  })
                                  .then(() => onStateRefresh())
                                  .catch((err) => ui.notify(errorMessage(err), 'error'))
                              }
                            >
                              {asset.status === 'paused' ? t('启用', 'Enable') : t('暂停', 'Pause')}
                            </button>
                            <ConfirmButton
                              className="icon-btn"
                              title={t('删除该资产', 'Delete asset')}
                              onConfirm={() =>
                                api
                                  .deleteAsset(asset.id)
                                  .then(() => onStateRefresh())
                                  .catch((err) => ui.notify(errorMessage(err), 'error'))
                              }
                            >
                              <TrashIcon size={13} />
                            </ConfirmButton>
                          </div>
                          <details>
                            <summary style={{ cursor: 'pointer', fontSize: 11.5, color: 'var(--text-muted)' }}>
                              {t('高级设置（粘性会话 / 提取链接 / 并发）', 'Advanced (sticky session / extract URL / concurrency)')}
                            </summary>
                            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 6 }}>
                              <input
                                className="input"
                                placeholder={t('粘性会话模板，如 user-session-{sid}', 'Sticky template, e.g. user-session-{sid}')}
                                value={draft.sessionTemplate ?? ''}
                                onChange={(e) =>
                                  setAssetDrafts((prev) => ({
                                    ...prev,
                                    [asset.id]: { ...draft, sessionTemplate: e.target.value },
                                  }))
                                }
                              />
                              <input
                                className="input"
                                placeholder={t('供应商提取链接', 'Vendor extract URL')}
                                value={draft.extractUrl ?? ''}
                                onChange={(e) =>
                                  setAssetDrafts((prev) => ({
                                    ...prev,
                                    [asset.id]: { ...draft, extractUrl: e.target.value },
                                  }))
                                }
                              />
                              <div style={{ display: 'flex', gap: 6 }}>
                                <input
                                  className="input"
                                  style={{ flex: 1 }}
                                  placeholder={t('区域 (US/JP)', 'Region (US/JP)')}
                                  maxLength={2}
                                  value={draft.region ?? ''}
                                  onChange={(e) =>
                                    setAssetDrafts((prev) => ({
                                      ...prev,
                                      [asset.id]: { ...draft, region: e.target.value.toUpperCase() },
                                    }))
                                  }
                                />
                                <input
                                  className="input"
                                  style={{ flex: 1 }}
                                  placeholder={t('并发上限', 'Max concurrency')}
                                  value={draft.maxConcurrency ?? ''}
                                  onChange={(e) =>
                                    setAssetDrafts((prev) => ({
                                      ...prev,
                                      [asset.id]: {
                                        ...draft,
                                        maxConcurrency: e.target.value
                                          ? Number(e.target.value.replace(/[^0-9]/g, ''))
                                          : undefined,
                                      },
                                    }))
                                  }
                                />
                                <input
                                  className="input"
                                  style={{ flex: 1 }}
                                  placeholder={t('粘性分钟', 'Sticky minutes')}
                                  value={draft.stickyMinutes ?? ''}
                                  onChange={(e) =>
                                    setAssetDrafts((prev) => ({
                                      ...prev,
                                      [asset.id]: {
                                        ...draft,
                                        stickyMinutes: e.target.value
                                          ? Number(e.target.value.replace(/[^0-9]/g, ''))
                                          : undefined,
                                      },
                                    }))
                                  }
                                />
                              </div>
                              <label className="drawer-toggle">
                                <input
                                  type="checkbox"
                                  checked={draft.autoRotate !== false}
                                  onChange={(e) =>
                                    setAssetDrafts((prev) => ({
                                      ...prev,
                                      [asset.id]: { ...draft, autoRotate: e.target.checked },
                                    }))
                                  }
                                />
                                <span>{t('到期自动换 IP（需粘性分钟/提取链接）', 'Auto-rotate when sticky session expires')}</span>
                              </label>
                              <label className="drawer-toggle">
                                <input
                                  type="checkbox"
                                  checked={draft.rotateOnFailure !== false}
                                  onChange={(e) =>
                                    setAssetDrafts((prev) => ({
                                      ...prev,
                                      [asset.id]: { ...draft, rotateOnFailure: e.target.checked },
                                    }))
                                  }
                                />
                                <span>{t('连续 3 次失败后自动换 IP', 'Auto-rotate after 3 consecutive failures')}</span>
                              </label>
                              <input
                                className="input"
                                placeholder={t('备注', 'Note')}
                                value={draft.note ?? ''}
                                onChange={(e) =>
                                  setAssetDrafts((prev) => ({
                                    ...prev,
                                    [asset.id]: { ...draft, note: e.target.value },
                                  }))
                                }
                              />
                              <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                onClick={() =>
                                  void api
                                    .updateAsset(draft)
                                    .then(() => {
                                      setAssetDrafts((prev) => {
                                        const next = { ...prev };
                                        delete next[asset.id];
                                        return next;
                                      });
                                      return onStateRefresh();
                                    })
                                    .then(() => ui.notify(t('资产已更新', 'Asset updated'), 'success'))
                                    .catch((err) => ui.notify(errorMessage(err), 'error'))
                                }
                              >
                                {t('保存资产设置', 'Save asset')}
                              </button>
                            </div>
                          </details>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </>
          ) : rightPanel === 'profiles' ? (
            <>
              <div className="drawer-head">
                <h3>{t(`环境管理 (${profiles.length})`, `Environments (${profiles.length})`)}</h3>
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    title={t('对当前标签页做指纹自检', 'Run a fingerprint self-check on the active tab')}
                    onClick={() => {
                      if (!activeTab) return;
                      void api
                        .fingerprintReport(activeTab.id)
                        .then((report) => {
                          setFpReport({
                            url: report.url,
                            score: report.score,
                            checks: report.checks,
                          });
                        })
                        .catch((err) => ui.notify(errorMessage(err), 'error'));
                    }}
                  >
                    {t('指纹自检', 'Self-check')}
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    title={t('关闭', 'Close')}
                    onClick={() => onSetRightPanel(null)}
                  >
                    <CloseIcon size={15} />
                  </button>
                </div>
              </div>
              <div className="drawer-body">
                <input
                  className="input"
                  placeholder={t('搜索环境…', 'Search environments…')}
                  value={profileQuery}
                  onChange={(e) => setProfileQuery(e.target.value)}
                  style={{ marginBottom: 8 }}
                />
                {fpReport ? (
                  <div className="drawer-box" style={{ marginBottom: 10 }}>
                    <div className="drawer-head" style={{ padding: 0, border: 0 }}>
                      <h3>
                        {t('指纹自检得分：', 'Fingerprint score: ')}
                        <span className={fpReport.score >= 80 ? 'fp-report-ok' : 'fp-report-bad'}>
                          {fpReport.score}
                        </span>
                      </h3>
                      <button
                        type="button"
                        className="icon-btn"
                        title={t('关闭', 'Close')}
                        onClick={() => setFpReport(null)}
                      >
                        <CloseIcon size={13} />
                      </button>
                    </div>
                    <div className="profile-card-sub" style={{ marginBottom: 4 }}>
                      {truncate(fpReport.url, 42)}
                    </div>
                    {fpReport.checks.map((check) => (
                      <div key={check.label} className="fp-report-row">
                        <span className={check.ok ? 'fp-report-ok' : 'fp-report-bad'}>
                          {check.ok ? '✓' : '✕'}
                        </span>
                        <span style={{ flex: 1, minWidth: 0 }}>
                          <div>{check.label}</div>
                          <div
                            className="mono"
                            style={{ fontSize: 10.5, color: 'var(--text-muted)', wordBreak: 'break-all' }}
                          >
                            {truncate(check.actual, 90)}
                          </div>
                        </span>
                      </div>
                    ))}
                  </div>
                ) : null}

                <div className="drawer-box" style={{ marginBottom: 10 }}>
                  <div className="profile-card-sub" style={{ marginBottom: 6 }}>
                    {t(
                      '环境 = 独立 Chromium 分区（独立 Cookie / 登录态）+ 独立出口 + 独立指纹，可反复复用',
                      'An environment is its own Chromium partition (cookies / logins) plus its own exit and fingerprint.'
                    )}
                  </div>
                  <input
                    className="input"
                    placeholder={t('新环境名称，如：亚马逊-美国-01', 'New environment name, e.g. Amazon-US-01')}
                    value={newProfileName}
                    onChange={(e) => setNewProfileName(e.target.value)}
                    style={{ marginBottom: 6 }}
                  />
                  <select
                    className="input"
                    value={newProfileNode}
                    onChange={(e) => setNewProfileNode(e.target.value)}
                    style={{ marginBottom: 6 }}
                  >
                    <option value={DIRECT_NODE_ID}>{t('直连 (本机 IP)', 'Direct (local IP)')}</option>
                    {countryGroups.map((group) => (
                      <option key={group.code} value={`country:${group.code}`}>
                        {group.code} · {countryName(group.code, group.name)}
                      </option>
                    ))}
                    {nodes.map((node) => (
                      <option key={node.id} value={node.id}>
                        {truncate(node.name, 40)}
                      </option>
                    ))}
                  </select>
                  <div className="drawer-btn-row">
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={profileBusy === 'create'}
                      onClick={() => {
                        setProfileBusy('create');
                        void api
                          .createProfile({
                            name: newProfileName.trim() || t('新环境', 'New environment'),
                            nodeId: newProfileNode,
                            fingerprintProtection: Boolean(browserSettings?.fingerprintProtectionByDefault),
                          })
                          .then(() => {
                            setNewProfileName('');
                            return onStateRefresh();
                          })
                          .then(() => ui.notify(t('环境已创建', 'Environment created'), 'success'))
                          .catch((err) => ui.notify(errorMessage(err), 'error'))
                          .finally(() => setProfileBusy(null));
                      }}
                    >
                      {t('创建环境', 'Create')}
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() =>
                        void api
                          .importProfiles('merge')
                          .then((res) => {
                            void onStateRefresh();
                            ui.notify(
                              t(`已导入环境：新增 ${res.added} / 更新 ${res.updated}`, `Imported: +${res.added} / updated ${res.updated}`),
                              'success'
                            );
                          })
                          .catch((err) => ui.notify(errorMessage(err), 'error'))
                      }
                    >
                      {t('导入环境', 'Import')}
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={profiles.length === 0}
                      onClick={() =>
                        void api
                          .exportProfiles()
                          .then((res) => {
                            if (res.canceled) return;
                            ui.notify(t(`已导出 ${res.count} 个环境`, `Exported ${res.count} environments`), 'success');
                          })
                          .catch((err) => ui.notify(errorMessage(err), 'error'))
                      }
                    >
                      {t('导出环境', 'Export')}
                    </button>
                  </div>
                  <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
                    <input
                      className="input"
                      style={{ width: 64 }}
                      value={batchCount}
                      onChange={(e) => setBatchCount(e.target.value.replace(/[^0-9]/g, ''))}
                      placeholder={t('数量', 'Count')}
                    />
                    <input
                      className="input"
                      style={{ flex: 1 }}
                      value={batchPrefix}
                      onChange={(e) => setBatchPrefix(e.target.value)}
                      placeholder={t('批量前缀，如 Amazon-US', 'Batch prefix, e.g. Amazon-US')}
                    />
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => {
                        const count = Math.min(100, Math.max(1, Number(batchCount) || 1));
                        void api
                          .createProfilesBatch({
                            count,
                            namePrefix: batchPrefix.trim() || t('环境', 'Env'),
                            nodeId: newProfileNode,
                            fingerprintProtection: Boolean(
                              browserSettings?.fingerprintProtectionByDefault,
                            ),
                          })
                          .then((res) => {
                            void onStateRefresh();
                            ui.notify(
                              t(`已批量创建 ${res.created} 个环境`, `Created ${res.created} environments`),
                              'success',
                            );
                          })
                          .catch((err) => ui.notify(errorMessage(err), 'error'));
                      }}
                    >
                      {t('批量创建', 'Batch create')}
                    </button>
                  </div>
                </div>

                {profiles.length === 0 ? (
                  <div className="empty-inline">
                    {t(
                      '还没有环境。创建后可为每个账号分配独立 IP、独立 Cookie 与独立指纹。',
                      'No environments yet. Create one to give each account its own IP, cookies and fingerprint.'
                    )}
                  </div>
                ) : filteredProfiles.length === 0 ? (
                  <div className="empty-inline">
                    {t('没有匹配的环境。', 'No matching environments.')}
                  </div>
                ) : (
                  <div className="drawer-list">
                    {filteredProfiles.map((profile) => {
                      const draft = profileDrafts[profile.id] ?? profile;
                      const resolved = resolveNodeByTarget(profile.nodeId);
                      const groupCode = extractCountryCode(profile.nodeId);
                      const groupInfo = groupCode
                        ? countryByCode.get(groupCode) ?? getCountryInfoByCode(groupCode)
                        : null;
                      const routeLabel =
                        profile.nodeId === DIRECT_NODE_ID
                          ? t('直连', 'Direct')
                          : groupInfo
                            ? `${groupInfo.code} ${countryName(groupInfo.code, groupInfo.name)}`
                            : resolved
                              ? truncate(resolved.name, 16)
                              : t('节点失效', 'Node missing');
                      return (
                        <div key={profile.id} className="profile-card">
                          <div className="profile-card-head">
                            <span
                              className="tab-route-dot"
                              style={{
                                background: profile.color || nodeAccent(profile.nodeId).color,
                              }}
                            />
                            <span className="profile-card-name" style={{ flex: 1 }}>
                              {profile.name}
                            </span>
                            <span className="cc-badge">{routeLabel}</span>
                          </div>
                          <div className="profile-card-sub">
                            {groupCode || profile.nodeId === DIRECT_NODE_ID ? '' : ''}
                            {profile.lastUsedAt
                              ? t(
                                  `上次使用 ${formatClock(new Date(profile.lastUsedAt).toISOString())} · 共 ${profile.runCount ?? 0} 次`,
                                  `Last used ${formatClock(new Date(profile.lastUsedAt).toISOString())} · ${profile.runCount ?? 0} runs`
                                )
                              : t('尚未使用', 'Never used')}
                            {profile.fingerprintProtection ? t(' · 指纹伪装', ' · Fingerprint') : ''}
                          </div>
                          <div className="profile-card-actions">
                            <button
                              type="button"
                              className="btn btn-primary btn-sm"
                              disabled={profileBusy === profile.id}
                              onClick={() => {
                                setProfileBusy(profile.id);
                                void api
                                  .launchProfile(profile.id)
                                  .then(() => onStateRefresh())
                                  .catch((err) => ui.notify(errorMessage(err), 'error'))
                                  .finally(() => setProfileBusy(null));
                              }}
                            >
                              {t('打开', 'Launch')}
                            </button>
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              onClick={() =>
                                void api
                                  .exportProfileCookies(profile.id)
                                  .then((res) => {
                                    if (res.canceled) return;
                                    ui.notify(
                                      t(`已导出 ${res.count} 条 Cookie`, `Exported ${res.count} cookies`),
                                      'success'
                                    );
                                  })
                                  .catch((err) => ui.notify(errorMessage(err), 'error'))
                              }
                            >
                              {t('导出 Cookie', 'Export cookies')}
                            </button>
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              onClick={() =>
                                void api
                                  .importProfileCookies(profile.id)
                                  .then((res) => {
                                    if (res.canceled) return;
                                    ui.notify(
                                      t(`已导入 ${res.count} 条 Cookie`, `Imported ${res.count} cookies`),
                                      'success'
                                    );
                                  })
                                  .catch((err) => ui.notify(errorMessage(err), 'error'))
                              }
                            >
                              {t('导入 Cookie', 'Import cookies')}
                            </button>
                            <ConfirmButton
                              className="icon-btn"
                              title={t('删除环境（不影响已打开的标签页）', 'Delete environment (open tabs keep running)')}
                              onConfirm={() =>
                                api
                                  .deleteProfile(profile.id)
                                  .then(() => onStateRefresh())
                                  .catch((err) => ui.notify(errorMessage(err), 'error'))
                              }
                            >
                              <TrashIcon size={13} />
                            </ConfirmButton>
                          </div>
                          <details>
                            <summary style={{ cursor: 'pointer', fontSize: 11.5, color: 'var(--text-muted)' }}>
                              {t('指纹与出口微调', 'Fingerprint & exit overrides')}
                            </summary>
                            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 6 }}>
                              <label className="drawer-toggle">
                                <input
                                  type="checkbox"
                                  checked={Boolean(draft.fingerprintProtection)}
                                  onChange={(e) =>
                                    setProfileDrafts((prev) => ({
                                      ...prev,
                                      [profile.id]: { ...draft, fingerprintProtection: e.target.checked },
                                    }))
                                  }
                                />
                                <span>{t('启用指纹伪装', 'Enable fingerprint masking')}</span>
                              </label>
                              <input
                                className="input"
                                placeholder={t('时区，如 Asia/Tokyo（留空自动跟随出口）', 'Timezone, e.g. Asia/Tokyo (empty = follow exit)')}
                                value={draft.fingerprint?.timezone ?? ''}
                                onChange={(e) =>
                                  setProfileDrafts((prev) => ({
                                    ...prev,
                                    [profile.id]: {
                                      ...draft,
                                      fingerprint: { ...(draft.fingerprint ?? {}), timezone: e.target.value },
                                    },
                                  }))
                                }
                              />
                              <input
                                className="input"
                                placeholder={t('语言，如 ja-JP,ja;q=0.9', 'Languages, e.g. ja-JP,ja;q=0.9')}
                                value={draft.fingerprint?.acceptLanguage ?? ''}
                                onChange={(e) =>
                                  setProfileDrafts((prev) => ({
                                    ...prev,
                                    [profile.id]: {
                                      ...draft,
                                      fingerprint: { ...(draft.fingerprint ?? {}), acceptLanguage: e.target.value },
                                    },
                                  }))
                                }
                              />
                              <input
                                className="input"
                                placeholder={t('WebGL 渲染器，如 ANGLE (NVIDIA, RTX 3060)', 'WebGL renderer, e.g. ANGLE (NVIDIA, RTX 3060)')}
                                value={draft.fingerprint?.webglRenderer ?? ''}
                                onChange={(e) =>
                                  setProfileDrafts((prev) => ({
                                    ...prev,
                                    [profile.id]: {
                                      ...draft,
                                      fingerprint: { ...(draft.fingerprint ?? {}), webglRenderer: e.target.value },
                                    },
                                  }))
                                }
                              />
                              <label className="drawer-toggle">
                                <input
                                  type="checkbox"
                                  checked={draft.fingerprint?.canvasNoise !== false}
                                  onChange={(e) =>
                                    setProfileDrafts((prev) => ({
                                      ...prev,
                                      [profile.id]: {
                                        ...draft,
                                        fingerprint: { ...(draft.fingerprint ?? {}), canvasNoise: e.target.checked },
                                      },
                                    }))
                                  }
                                />
                                <span>{t('注入 Canvas 噪声', 'Inject canvas noise')}</span>
                              </label>
                              <select
                                className="input"
                                value={draft.fingerprint?.webrtc ?? 'proxy-only'}
                                onChange={(e) =>
                                  setProfileDrafts((prev) => ({
                                    ...prev,
                                    [profile.id]: {
                                      ...draft,
                                      fingerprint: {
                                        ...(draft.fingerprint ?? {}),
                                        webrtc: e.target.value === 'real' ? 'real' : 'proxy-only',
                                      },
                                    },
                                  }))
                                }
                              >
                                <option value="proxy-only">{t('WebRTC：仅代理（最安全）', 'WebRTC: proxy only')}</option>
                                <option value="real">{t('WebRTC：真实网络', 'WebRTC: real network')}</option>
                              </select>
                              <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                onClick={() =>
                                  void api
                                    .updateProfile({
                                      ...draft,
                                      name: draft.name,
                                      nodeId: draft.nodeId,
                                    })
                                    .then(() => {
                                      setProfileDrafts((prev) => {
                                        const next = { ...prev };
                                        delete next[profile.id];
                                        return next;
                                      });
                                      return onStateRefresh();
                                    })
                                    .then(() => ui.notify(t('环境已更新', 'Environment updated'), 'success'))
                                    .catch((err) => ui.notify(errorMessage(err), 'error'))
                                }
                              >
                                {t('保存环境设置', 'Save environment')}
                              </button>
                            </div>
                          </details>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </>
          ) : (
            <>
              <div className="drawer-head">
                <h3>{t(`下载内容 (${downloads.length})`, `Downloads (${downloads.length})`)}</h3>
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  {downloads.length > 0 ? (
                    <ConfirmButton
                      className="btn btn-ghost btn-sm"
                      onConfirm={() =>
                        api
                          .clearDownloads()
                          .then(onDownloadsRefresh)
                          .catch((err) => ui.notify(errorMessage(err), 'error'))
                      }
                    >
                      {t('清空', 'Clear')}
                    </ConfirmButton>
                  ) : null}
                  <button
                    type="button"
                    className="icon-btn"
                    title={t('关闭', 'Close')}
                    onClick={() => onSetRightPanel(null)}
                  >
                    <CloseIcon size={15} />
                  </button>
                </div>
              </div>
              <div className="drawer-body">
                {downloads.length === 0 ? (
                  <div className="empty-inline">{t('暂无下载文件记录。', 'No download history yet.')}</div>
                ) : (
                  <div className="drawer-list">
                    {downloads.map((d) => {
                      const pct =
                        d.totalBytes > 0
                          ? Math.min(100, Math.round((d.receivedBytes / d.totalBytes) * 100))
                          : 0;
                      const isActive = d.state === 'progressing';
                      const isPaused = Boolean(d.paused);
                      const isResumableInterrupted =
                        d.state === 'interrupted' && Boolean(d.canResume);
                      const showControls = isActive || isResumableInterrupted;
                      const speedText =
                        !isPaused && isActive && (d.speedBps ?? 0) > 0
                          ? ` · ${formatSpeed(d.speedBps ?? 0)}`
                          : '';

                      return (
                        <div key={d.id} className="panel-list-item download-item">
                          <div className="download-item-top">
                            <div className="panel-list-main" style={{ cursor: 'default' }}>
                              <div className="panel-list-title" title={d.filename}>
                                {truncate(d.filename, 26)}
                              </div>
                              <div className="panel-list-sub">
                                {isActive
                                  ? isPaused
                                    ? d.totalBytes > 0
                                      ? t(
                                          `已暂停 ${pct}% (${formatBytes(d.receivedBytes)} / ${formatBytes(d.totalBytes)})`,
                                          `Paused ${pct}% (${formatBytes(d.receivedBytes)} / ${formatBytes(d.totalBytes)})`,
                                        )
                                      : t(
                                          `已暂停 (${formatBytes(d.receivedBytes)})`,
                                          `Paused (${formatBytes(d.receivedBytes)})`,
                                        )
                                    : d.totalBytes > 0
                                      ? t(
                                          `下载中 ${pct}% (${formatBytes(d.receivedBytes)} / ${formatBytes(d.totalBytes)})${speedText}`,
                                          `Downloading ${pct}% (${formatBytes(d.receivedBytes)} / ${formatBytes(d.totalBytes)})${speedText}`,
                                        )
                                      : t(
                                          `下载中 (${formatBytes(d.receivedBytes)})${speedText}`,
                                          `Downloading (${formatBytes(d.receivedBytes)})${speedText}`,
                                        )
                                  : isResumableInterrupted
                                    ? t(
                                        `已中断 (${formatBytes(d.receivedBytes)}${d.totalBytes > 0 ? ` / ${formatBytes(d.totalBytes)}` : ''})`,
                                        `Interrupted (${formatBytes(d.receivedBytes)}${d.totalBytes > 0 ? ` / ${formatBytes(d.totalBytes)}` : ''})`,
                                      )
                                    : d.state === 'completed'
                                      ? t(
                                          `已完成 (${formatBytes(d.totalBytes)})`,
                                          `Completed (${formatBytes(d.totalBytes)})`,
                                        )
                                      : d.state === 'cancelled'
                                        ? t('已取消', 'Canceled')
                                        : t('下载失败 / 已中断', 'Failed / interrupted')}
                              </div>
                            </div>

                            <div className="download-actions">
                              {showControls ? (
                                <>
                                  {isPaused || isResumableInterrupted ? (
                                    <button
                                      type="button"
                                      className="btn btn-secondary btn-sm"
                                      title={t('继续下载', 'Resume download')}
                                      onClick={() =>
                                        void api.resumeDownload(d.id).then(onDownloadsRefresh)
                                      }
                                    >
                                      <PlayIcon size={12} />
                                      {t('继续', 'Resume')}
                                    </button>
                                  ) : (
                                    <button
                                      type="button"
                                      className="btn btn-secondary btn-sm"
                                      title={t('暂停下载', 'Pause download')}
                                      onClick={() =>
                                        void api.pauseDownload(d.id).then(onDownloadsRefresh)
                                      }
                                    >
                                      <PauseIcon size={12} />
                                      {t('暂停', 'Pause')}
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    className="btn btn-ghost btn-sm"
                                    title={t('取消下载', 'Cancel download')}
                                    onClick={() =>
                                      void api.cancelDownload(d.id).then(onDownloadsRefresh)
                                    }
                                  >
                                    <CloseIcon size={12} />
                                    {t('取消', 'Cancel')}
                                  </button>
                                </>
                              ) : d.state === 'completed' ? (
                                <>
                                  <button
                                    type="button"
                                    className="btn btn-secondary btn-sm"
                                    onClick={() => void api.openDownload(d.id)}
                                  >
                                    {t('打开', 'Open')}
                                  </button>
                                  <button
                                    type="button"
                                    className="btn btn-ghost btn-sm"
                                    onClick={() => void api.showDownloadInFolder(d.id)}
                                  >
                                    {t('目录', 'Folder')}
                                  </button>
                                </>
                              ) : null}
                            </div>
                          </div>

                          {showControls ? (
                            <div className="download-progress-track">
                              <div
                                className={`download-progress-fill${isPaused || isResumableInterrupted ? ' is-paused' : d.totalBytes <= 0 ? ' is-indeterminate' : ''}`}
                                style={d.totalBytes > 0 ? { width: `${pct}%` } : undefined}
                              />
                            </div>
                          ) : null}
                        </div>
                      );
                    })}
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
