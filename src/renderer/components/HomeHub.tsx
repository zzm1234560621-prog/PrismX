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
                <h1>PrismX 棱镜工作台</h1>
                <p>多 IP 隔离网页、本机软件 TUN 分流与 AI 多 IP 自动化中枢</p>
              </div>
            </div>
            <div className="hub-status-strip">
              <span className={`chip ${coreStatus.singboxAvailable ? 'chip-ok' : 'chip-bad'}`}>
                <span className={`status-dot ${coreStatus.singboxAvailable ? 'is-ok' : 'is-bad'}`} />
                sing-box {coreStatus.singboxVersion ?? (coreStatus.singboxAvailable ? '就绪' : '缺失')}
              </span>
              <span className={`chip ${coreStatus.browserCoreRunning ? 'chip-ok' : 'chip-warn'}`}>
                <ZapIcon size={12} />
                浏览器分流：{coreStatus.browserCoreRunning ? '运行中' : nodes.length > 0 ? '待启动' : '暂无节点'}
              </span>
              <span className={`chip ${coreStatus.tunRunning ? 'chip-ok' : ''}`}>
                <ShieldIcon size={12} />
                TUN 网卡：{coreStatus.tunRunning ? '已开启' : '未开启'}
              </span>
            </div>
          </header>

          {/* 3 Primary Software Modules */}
          <section className="hub-grid" aria-label="核心功能模块">
            {/* 1. Multi-IP Browser */}
            <article className="module-card">
              <div>
                <div className="module-card-top">
                  <div className="module-icon is-browser">
                    <GlobeIcon size={22} />
                  </div>
                  <span className="chip chip-accent">{tabs.length} 个标签页</span>
                </div>
                <h2>多 IP 浏览器</h2>
                <p className="module-desc">
                  每个标签页独立分配一条代理线路与独立的 Cookie / 存储空间，互不串号、互不关联 IP。
                </p>
                <ul className="module-bullets">
                  <li><CheckIcon size={13} /> 单标签页绑定不同节点或直连</li>
                  <li><CheckIcon size={13} /> 独立 Chromium Session 隔离缓存与 Cookie</li>
                  <li><CheckIcon size={13} /> 禁用非代理 WebRTC UDP 防止真 IP 泄漏</li>
                </ul>
              </div>
              <div className="module-actions">
                <button type="button" className="btn btn-primary" onClick={() => onNavigateView('browser')}>
                  <GlobeIcon size={14} /> 进入浏览器
                </button>
                <button type="button" className="btn" onClick={() => void onCreateTab()}>
                  <PlusIcon size={14} /> 新建标签页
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
                    {coreStatus.tunRunning ? 'TUN 运行中' : `${enabledRules} 条启用规则`}
                  </span>
                </div>
                <h2>软件分流设置</h2>
                <p className="module-desc">
                  通过 TUN 虚拟网卡按进程名或 .exe 路径接管流量，让电脑上的不同软件走不同出口 IP。
                </p>
                <ul className="module-bullets">
                  <li><CheckIcon size={13} /> 扫描运行中的软件或浏览本地 .exe</li>
                  <li><CheckIcon size={13} /> 支持单独指定节点、本机直连或拦截</li>
                  <li><CheckIcon size={13} /> 独立按进程分流 DNS，退出软件自动清理</li>
                </ul>
              </div>
              <div className="module-actions">
                <button type="button" className="btn btn-primary" onClick={() => onNavigateView('routing')}>
                  <RouteIcon size={14} /> 软件分流设置
                </button>
                <button
                  type="button"
                  className={`btn ${coreStatus.tunRunning ? 'btn-danger-ghost' : 'btn-success'}`}
                  disabled={tunBusy}
                  onClick={() => void onToggleTun()}
                >
                  {tunBusy ? <span className="spinner spinner-xs" /> : <PowerIcon size={14} />}
                  {coreStatus.tunRunning ? '关闭 TUN' : '开启 TUN'}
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
                  <span className="chip">{nodes.length} 节点 · {subscriptions.length} 订阅</span>
                </div>
                <h2>代理与系统设置</h2>
                <p className="module-desc">
                  管理你的代理 IP、订阅链接、内核运行状态与实时日志。支持手动添加与多种通用格式导入。
                </p>
                <ul className="module-bullets">
                  <li><CheckIcon size={13} /> 快速手动添加 SOCKS5 / HTTP / HTTPS</li>
                  <li><CheckIcon size={13} /> 兼容 V2Ray、Clash YAML、WireGuard、批量 IP</li>
                  <li><CheckIcon size={13} /> 一键并发测速与验证真实出口 IP</li>
                </ul>
              </div>
              <div className="module-actions">
                <button type="button" className="btn btn-primary" onClick={() => onNavigateView('settings', 'nodes')}>
                  <SettingsIcon size={14} /> 打开设置
                </button>
                <button type="button" className="btn" onClick={() => onNavigateView('settings', 'core')}>
                  内核与日志
                </button>
              </div>
            </article>
          </section>

          {/* Quick-launch Strip */}
          <section className="card">
            <div className="card-head" style={{ marginBottom: 6 }}>
              <div>
                <h2>快速启动多 IP 标签页</h2>
                <p className="card-sub">
                  {nodes.length > 0
                    ? '点击下方任意节点，立即在浏览器中新建一个绑定该出口 IP 的独立标签页。'
                    : '还没有配置任何代理节点，先去「代理与系统设置」添加几个 SOCKS5 / HTTP 或订阅节点吧。'}
                </p>
              </div>
              {nodes.length === 0 ? (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => onNavigateView('settings', 'nodes')}
                >
                  <ImportIcon size={14} /> 去添加 / 导入节点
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
                      title={`${node.server}:${node.port} -> 本地 127.0.0.1:${node.localPort}`}
                    >
                      <span className="node-dot" style={{ background: accent.color }} />
                      <span>{truncate(node.name, 20)}</span>
                      {typeof node.latencyMs === 'number' ? (
                        <span className={`latency-pill tone-${latencyTone(node.latencyMs)}`}>
                          {formatLatency(node.latencyMs)}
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
