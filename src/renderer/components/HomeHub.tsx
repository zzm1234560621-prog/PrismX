import type { AppStateSnapshot, BrowserTabState } from '../../shared/types';
import {
  CheckIcon,
  GlobeIcon,
  ImportIcon,
  PlusIcon,
  PowerIcon,
  RouteIcon,
  SettingsIcon,
  ShieldIcon,
  ZapIcon,
} from '../lib/Icons';
import { formatLatency, latencyTone, nodeAccent, truncate } from '../lib/format';
import { useI18n } from '../lib/i18n';

export interface HomeHubProps {
  snapshot: AppStateSnapshot;
  tabs: BrowserTabState[];
  onNavigateView: (view: 'browser' | 'routing' | 'settings', settingsTab?: 'nodes' | 'subs' | 'core') => void;
  onCreateTab: (nodeId?: string) => Promise<void>;
  onToggleTun: () => Promise<void>;
  tunBusy: boolean;
}

export default function HomeHub({
  snapshot,
  tabs,
  onNavigateView,
  onCreateTab,
  onToggleTun,
  tunBusy,
}: HomeHubProps) {
  const { t, lang } = useI18n();
  const { nodes, subscriptions, appRules, coreStatus } = snapshot;
  const enabledRules = appRules.filter((r) => r.enabled).length;

  return (
    <div className="view">
      <div className="view-scroll">
        <div className="hub">
          {/* Top Software Banner */}
          <header className="hub-header">
            <div className="hub-title-row">
              <span className="brand-mark brand-mark-lg" aria-hidden="true">PX</span>
              <div>
                <h1>{t('PrismX 棱镜工作台', 'PrismX Workbench')}</h1>
                <p>{t('多 IP 隔离网页、本机软件 TUN 分流与 AI 多 IP 自动化中枢', 'Multi-IP isolated browsing, per-app TUN routing and a multi-IP AI automation hub')}</p>
              </div>
            </div>
            <div className="hub-status-strip">
              <span className={`chip ${coreStatus.singboxAvailable ? 'chip-ok' : 'chip-bad'}`}>
                <span className={`status-dot ${coreStatus.singboxAvailable ? 'is-ok' : 'is-bad'}`} />
                sing-box {coreStatus.singboxVersion ?? t(coreStatus.singboxAvailable ? '就绪' : '缺失', coreStatus.singboxAvailable ? 'Ready' : 'Missing')}
              </span>
              <span className={`chip ${coreStatus.browserCoreRunning ? 'chip-ok' : 'chip-warn'}`}>
                <ZapIcon size={12} />
                {t('浏览器分流：', 'Browser routing: ')}
                {coreStatus.browserCoreRunning
                  ? t('运行中', 'Running')
                  : nodes.length > 0
                    ? t('待启动', 'Idle')
                    : t('暂无节点', 'No nodes')}
              </span>
              <span className={`chip ${coreStatus.tunRunning ? 'chip-ok' : ''}`}>
                <ShieldIcon size={12} />
                {t('TUN 网卡：', 'TUN adapter: ')}
                {coreStatus.tunRunning ? t('已开启', 'On') : t('未开启', 'Off')}
              </span>
            </div>
          </header>

          {/* 3 Primary Software Modules */}
          <section className="hub-grid" aria-label={t('核心功能模块', 'Core feature modules')}>
            {/* 1. Multi-IP Browser */}
            <article className="module-card">
              <div>
                <div className="module-card-top">
                  <div className="module-icon is-browser">
                    <GlobeIcon size={22} />
                  </div>
                  <span className="chip chip-accent">{t(`${tabs.length} 个标签页`, `${tabs.length} tab(s)`)}</span>
                </div>
                <h2>{t('多 IP 浏览器', 'Multi-IP Browser')}</h2>
                <p className="module-desc">
                  {t(
                    '每个标签页独立分配一条代理线路与独立的 Cookie / 存储空间，互不串号、互不关联 IP。',
                    'Each tab gets its own proxy route plus isolated cookies and storage, so sessions and IPs never bleed together.',
                  )}
                </p>
                <ul className="module-bullets">
                  <li><CheckIcon size={13} /> {t('单标签页绑定不同节点或直连', 'Bind each tab to a different node or direct')}</li>
                  <li><CheckIcon size={13} /> {t('独立 Chromium Session 隔离缓存与 Cookie', 'Isolated Chromium sessions for cache and cookies')}</li>
                  <li><CheckIcon size={13} /> {t('禁用非代理 WebRTC UDP 防止真 IP 泄漏', 'Block non-proxied WebRTC UDP to prevent real-IP leaks')}</li>
                </ul>
              </div>
              <div className="module-actions">
                <button type="button" className="btn btn-primary" onClick={() => onNavigateView('browser')}>
                  <GlobeIcon size={14} /> {t('进入浏览器', 'Open Browser')}
                </button>
                <button type="button" className="btn" onClick={() => void onCreateTab()}>
                  <PlusIcon size={14} /> {t('新建标签页', 'New Tab')}
                </button>
              </div>
            </article>

            {/* 2. Per-App Routing */}
            <article className="module-card">
              <div>
                <div className="module-card-top">
                  <div className="module-icon is-routing">
                    <RouteIcon size={22} />
                  </div>
                  <span className={`chip ${coreStatus.tunRunning ? 'chip-ok' : ''}`}>
                    {coreStatus.tunRunning
                      ? t('TUN 运行中', 'TUN running')
                      : t(`${enabledRules} 条启用规则`, `${enabledRules} enabled rule(s)`)}
                  </span>
                </div>
                <h2>{t('软件分流设置', 'Per-App Routing')}</h2>
                <p className="module-desc">
                  {t(
                    '通过 TUN 虚拟网卡按进程名或 .exe 路径接管流量，让电脑上的不同软件走不同出口 IP。',
                    'Take over traffic through a virtual TUN adapter by process name or .exe path, giving each app a different exit IP.',
                  )}
                </p>
                <ul className="module-bullets">
                  <li><CheckIcon size={13} /> {t('扫描运行中的软件或浏览本地 .exe', 'Scan running apps or browse a local .exe')}</li>
                  <li><CheckIcon size={13} /> {t('支持单独指定节点、本机直连或拦截', 'Assign a node, direct connection or block per app')}</li>
                  <li><CheckIcon size={13} /> {t('独立按进程分流 DNS，退出软件自动清理', 'Per-process DNS routing, cleaned up automatically on exit')}</li>
                </ul>
              </div>
              <div className="module-actions">
                <button type="button" className="btn btn-primary" onClick={() => onNavigateView('routing')}>
                  <RouteIcon size={14} /> {t('软件分流设置', 'Open Routing')}
                </button>
                <button
                  type="button"
                  className={`btn ${coreStatus.tunRunning ? 'btn-danger-ghost' : 'btn-success'}`}
                  disabled={tunBusy}
                  onClick={() => void onToggleTun()}
                >
                  {tunBusy ? <span className="spinner spinner-xs" /> : <PowerIcon size={14} />}
                  {coreStatus.tunRunning ? t('关闭 TUN', 'Stop TUN') : t('开启 TUN', 'Start TUN')}
                </button>
              </div>
            </article>

            {/* 3. Settings & Proxy Nodes */}
            <article className="module-card">
              <div>
                <div className="module-card-top">
                  <div className="module-icon is-settings">
                    <SettingsIcon size={22} />
                  </div>
                  <span className="chip">
                    {t(`${nodes.length} 节点 · ${subscriptions.length} 订阅`, `${nodes.length} node(s) · ${subscriptions.length} subscription(s)`)}
                  </span>
                </div>
                <h2>{t('代理与系统设置', 'Proxy & System Settings')}</h2>
                <p className="module-desc">
                  {t(
                    '管理你的代理 IP、订阅链接、内核运行状态与实时日志。支持手动添加与多种通用格式导入。',
                    'Manage proxy IPs, subscription links, core status and live logs. Add manually or import many common formats.',
                  )}
                </p>
                <ul className="module-bullets">
                  <li><CheckIcon size={13} /> {t('快速手动添加 SOCKS5 / HTTP / HTTPS', 'Quickly add SOCKS5 / HTTP / HTTPS')}</li>
                  <li><CheckIcon size={13} /> {t('兼容 V2Ray、Clash YAML、WireGuard、批量 IP', 'Supports V2Ray, Clash YAML, WireGuard and bulk IPs')}</li>
                  <li><CheckIcon size={13} /> {t('一键并发测速与验证真实出口 IP', 'One-click concurrent speed test and real exit IP check')}</li>
                </ul>
              </div>
              <div className="module-actions">
                <button type="button" className="btn btn-primary" onClick={() => onNavigateView('settings', 'nodes')}>
                  <SettingsIcon size={14} /> {t('打开设置', 'Open Settings')}
                </button>
                <button type="button" className="btn" onClick={() => onNavigateView('settings', 'core')}>
                  {t('内核与日志', 'Core & Logs')}
                </button>
              </div>
            </article>
          </section>

          {/* Quick-launch Strip */}
          <section className="card">
            <div className="card-head" style={{ marginBottom: 6 }}>
              <div>
                <h2>{t('快速启动多 IP 标签页', 'Quick-launch Multi-IP Tabs')}</h2>
                <p className="card-sub">
                  {nodes.length > 0
                    ? t(
                        '点击下方任意节点，立即在浏览器中新建一个绑定该出口 IP 的独立标签页。',
                        'Click any node below to instantly open a new browser tab bound to that exit IP.',
                      )
                    : t(
                        '还没有配置任何代理节点，先去「代理与系统设置」添加几个 SOCKS5 / HTTP 或订阅节点吧。',
                        'No proxy nodes configured yet. Open Proxy & System Settings to add SOCKS5 / HTTP nodes or a subscription.',
                      )}
                </p>
              </div>
              {nodes.length === 0 ? (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => onNavigateView('settings', 'nodes')}
                >
                  <ImportIcon size={14} /> {t('去添加 / 导入节点', 'Add / Import Nodes')}
                </button>
              ) : null}
            </div>

            {nodes.length > 0 ? (
              <div className="hub-quick-nodes">
                {nodes.slice(0, 14).map((node) => {
                  const accent = nodeAccent(node.id);
                  return (
                    <button
                      key={node.id}
                      type="button"
                      className="node-pill-btn"
                      onClick={() => void onCreateTab(node.id)}
                      title={t(
                        `${node.server}:${node.port} -> 本地 127.0.0.1:${node.localPort}`,
                        `${node.server}:${node.port} -> local 127.0.0.1:${node.localPort}`,
                      )}
                    >
                      <span className="node-dot" style={{ background: accent.color }} />
                      <span>{truncate(node.name, 20)}</span>
                      {typeof node.latencyMs === 'number' ? (
                        <span className={`latency-pill tone-${latencyTone(node.latencyMs)}`}>
                          {formatLatency(node.latencyMs, lang)}
                        </span>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            ) : null}
          </section>
        </div>
      </div>
    </div>
  );
}
