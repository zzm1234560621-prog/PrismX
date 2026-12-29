import { useEffect, useState } from 'react';
import type {
  AppStateSnapshot,
  AppUpdateStatus,
  LogEntry,
  PerformanceMode,
  SearchEngineId,
  StealthOsProfile,
  UiLanguage,
} from '../../shared/types';
import { api } from '../lib/api';
import { errorMessage, formatBytes, formatClock, formatSpeed } from '../lib/format';
import {
  CheckIcon,
  CloseIcon,
  DownloadIcon,
  ExternalLinkIcon,
  FolderIcon,
  ReloadIcon,
  ServerIcon,
  TerminalIcon,
  ZapIcon,
} from '../lib/Icons';
import { useI18n } from '../lib/i18n';
import { useUi } from '../lib/ui';
import LogsView from './LogsView';
import NodesView from './NodesView';

export type SettingsTab = 'nodes' | 'subs' | 'core';

export interface SettingsViewProps {
  snapshot: AppStateSnapshot;
  logs: LogEntry[];
  updateStatus?: AppUpdateStatus | null;
  activeTab: SettingsTab;
  onTabChange: (tab: SettingsTab) => void;
  onRefresh: () => Promise<void>;
  onClearLogs: () => Promise<void>;
  onOpenTabWithNode: (nodeId: string) => Promise<void>;
  onOpenUrl?: (url: string) => Promise<void>;
}

export default function SettingsView({
  snapshot,
  logs,
  updateStatus,
  activeTab,
  onTabChange,
  onRefresh,
  onClearLogs,
  onOpenTabWithNode,
  onOpenUrl,
}: SettingsViewProps) {
  const ui = useUi();
  const { t, lang, setLang } = useI18n();
  const [restarting, setRestarting] = useState(false);
  const [sleepingTabs, setSleepingTabs] = useState(false);
  const [autoLaunchError, setAutoLaunchError] = useState<string | null>(null);
  const { coreStatus, nodes, subscriptions, browserSettings, performanceInfo } = snapshot;
  const [customUrlDraft, setCustomUrlDraft] = useState(browserSettings?.customSearchUrl ?? '');

  useEffect(() => {
    setCustomUrlDraft(browserSettings?.customSearchUrl ?? '');
  }, [browserSettings?.customSearchUrl]);

  const engineLabel = (engine: SearchEngineId): string => {
    switch (engine) {
      case 'bing':
        return t('Bing（必应）', 'Bing');
      case 'google':
        return t('Google（Chrome 默认）', 'Google (Chrome default)');
      case 'duckduckgo':
        return 'DuckDuckGo';
      case 'baidu':
        return t('百度', 'Baidu');
      case 'custom':
        return t('自定义搜索引擎', 'Custom search engine');
      default:
        return String(engine);
    }
  };

  const handleLanguageChange = async (next: UiLanguage) => {
    setLang(next);
    try {
      await api.updateBrowserSettings({ uiLanguage: next });
      await onRefresh();
      ui.notify(
        next === 'en-US'
          ? 'Interface language switched to English · 界面语言已切换为英文'
          : '界面语言已切换为简体中文 · Interface language switched to Simplified Chinese',
        'success',
      );
    } catch (err) {
      ui.notify(
        next === 'en-US'
          ? `Failed to save language setting: ${errorMessage(err)} · 保存语言设置失败`
          : `保存语言设置失败：${errorMessage(err)} · Failed to save language setting`,
        'error',
      );
    }
  };

  const handleEngineChange = async (engine: SearchEngineId) => {
    try {
      await api.updateBrowserSettings({ searchEngine: engine });
      await onRefresh();
      const label = engineLabel(engine);
      ui.notify(
        t(`默认搜索引擎已切换为：${label}`, `Default search engine switched to: ${label}`),
        'success',
      );
    } catch (err) {
      ui.notify(
        t(`保存搜索引擎失败：${errorMessage(err)}`, `Failed to save search engine: ${errorMessage(err)}`),
        'error',
      );
    }
  };

  const handleSaveCustomUrl = async () => {
    const trimmed = customUrlDraft.trim();
    if (!/^https?:\/\/.+/i.test(trimmed)) {
      ui.notify(
        t(
          '请输入以 http:// 或 https:// 开头的搜索模板（可用 %s 代表关键词）',
          'Enter a search template starting with http:// or https:// (%s represents the query)',
        ),
        'error',
      );
      return;
    }
    try {
      await api.updateBrowserSettings({ searchEngine: 'custom', customSearchUrl: trimmed });
      await onRefresh();
      ui.notify(t('自定义搜索引擎已保存', 'Custom search engine saved'), 'success');
    } catch (err) {
      ui.notify(t(`保存失败：${errorMessage(err)}`, `Save failed: ${errorMessage(err)}`), 'error');
    }
  };

  const handleRestartBrowserCore = async () => {
    if (restarting) return;
    setRestarting(true);
    try {
      await api.restartBrowserCore();
      await onRefresh();
      ui.notify(t('浏览器代理内核已重启', 'Browser proxy core restarted'), 'success');
    } catch (err) {
      ui.notify(t(`重启内核失败：${errorMessage(err)}`, `Failed to restart core: ${errorMessage(err)}`), 'error');
    } finally {
      setRestarting(false);
    }
  };

  return (
    <div className="view">
      <header className="view-header">
        <div>
          <h1>{t('代理与系统设置', 'Proxy & System Settings')}</h1>
          <p>
            {t(
              '管理代理节点、订阅链接、sing-box 内核状态与运行日志。',
              'Manage proxy nodes, subscription links, sing-box core status and runtime logs.',
            )}
          </p>
        </div>

        <div className="seg-tabs" role="tablist" aria-label={t('设置分类', 'Settings categories')}>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'nodes'}
            className={`seg-tab${activeTab === 'nodes' ? ' is-active' : ''}`}
            onClick={() => onTabChange('nodes')}
          >
            <ServerIcon size={14} /> {t('代理节点', 'Proxy Nodes')} ({nodes.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'subs'}
            className={`seg-tab${activeTab === 'subs' ? ' is-active' : ''}`}
            onClick={() => onTabChange('subs')}
          >
            <FolderIcon size={14} /> {t('订阅管理', 'Subscriptions')} ({subscriptions.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'core'}
            className={`seg-tab${activeTab === 'core' ? ' is-active' : ''}`}
            onClick={() => onTabChange('core')}
          >
            <TerminalIcon size={14} /> {t('通用与内核', 'General & Core')}
          </button>
        </div>
      </header>

      {activeTab === 'core' ? (
        <div className="view-scroll">
          {snapshot.secretStorage?.insecure ? (
            <div className="inline-alert error" style={{ marginBottom: 12 }}>
              {t(
                '当前 Linux 会话没有可用的密钥环（libsecret / KWallet），节点密码与订阅链接只能用 basic_text 硬编码密钥“加密”：同一台机器上的其他进程可以还原它们。安装 gnome-keyring 或 KWallet 并重新登录后会自动改用真加密。',
                'No keyring (libsecret / KWallet) is available in this Linux session, so node passwords and subscription URLs are only obfuscated with the hard-coded basic_text key: any local process can recover them. Install gnome-keyring or KWallet and log in again to switch to real encryption.',
              )}
            </div>
          ) : null}
          <section className="card">
            <div className="card-head">
              <div>
                <h2>{t('通用偏好、语言与搜索引擎', 'General, Language & Search Engine')}</h2>
                <p className="card-sub">
                  {t(
                    '配置界面语言、默认搜索引擎、隐私指纹与开机自启偏好，切换后立即生效。',
                    'Configure interface language, default search engine, privacy fingerprint and startup preferences. Changes take effect immediately.',
                  )}
                </p>
              </div>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap' }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span style={{ fontSize: 12.5, color: 'var(--text-soft)' }}>
                  {t('界面语言：', 'UI Language:')}
                </span>
                <select
                  className="select"
                  value={lang}
                  onChange={(e) => void handleLanguageChange(e.target.value as UiLanguage)}
                >
                  <option value="zh-CN">简体中文</option>
                  <option value="en-US">English</option>
                </select>
              </label>

              <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span style={{ fontSize: 12.5, color: 'var(--text-soft)' }}>
                  {t('默认搜索引擎：', 'Default search engine:')}
                </span>
                <select
                  className="select"
                  value={browserSettings?.searchEngine ?? 'bing'}
                  onChange={(e) => void handleEngineChange(e.target.value as SearchEngineId)}
                >
                  <option value="bing">{engineLabel('bing')}</option>
                  <option value="google">{engineLabel('google')}</option>
                  <option value="duckduckgo">{engineLabel('duckduckgo')}</option>
                  <option value="baidu">{engineLabel('baidu')}</option>
                  <option value="custom">{engineLabel('custom')}</option>
                </select>
              </label>

              {browserSettings?.searchEngine === 'custom' ? (
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flex: 1, minWidth: 280 }}>
                  <input
                    className="input"
                    style={{ flex: 1 }}
                    value={customUrlDraft}
                    onChange={(e) => setCustomUrlDraft(e.target.value)}
                    placeholder="https://www.google.com/search?q=%s"
                  />
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    onClick={() => void handleSaveCustomUrl()}
                  >
                    {t('保存模板', 'Save Template')}
                  </button>
                </div>
              ) : null}
            </div>
            <div style={{ marginTop: 12 }}>
              <label className="toggle-switch">
                <input
                  type="checkbox"
                  checked={Boolean(browserSettings?.ultimateStealthMode)}
                  onChange={(e) => {
                    const enabled = e.target.checked;
                    void api
                      .updateBrowserSettings({ ultimateStealthMode: enabled })
                      .then(onRefresh)
                      .then(() =>
                        ui.notify(
                          enabled
                            ? t('已开启伪装模式（全维度指纹与出口环境对齐）', 'Stealth Mode enabled')
                            : t('已关闭伪装模式', 'Stealth Mode disabled'),
                          'success',
                        ),
                      );
                  }}
                />
                <span>
                  {t(
                    '启用伪装模式（一键同步出口时区/语言/地理位置 + Client Hints + OS 匹配 + Canvas/WebGL/Audio/Rect/WebRTC 全维防护）',
                    'Enable Stealth Mode (auto-sync exit timezone/locale/geolocation + Client Hints + OS match + Canvas/WebGL/Audio/Rect/WebRTC shielding)',
                  )}
                </span>
              </label>
              <div style={{ marginTop: 8, paddingLeft: 22, display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10 }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span style={{ fontSize: 12.5, color: 'var(--text-soft)' }}>
                    {t('伪装操作系统 (OS Persona)：', 'Stealth OS Persona:')}
                  </span>
                  <select
                    className="select"
                    value={browserSettings?.stealthOsProfile ?? 'auto'}
                    onChange={(e) =>
                      void api
                        .updateBrowserSettings({ stealthOsProfile: e.target.value as StealthOsProfile })
                        .then(onRefresh)
                    }
                  >
                    <option value="auto">
                      {t(
                        '自动匹配（推荐：代理出口用 Linux 消除 Whoer Win/Linux 冲突，直连用本机）',
                        'Auto (Recommended: Linux on proxy to fix Whoer Win/Linux mismatch, Host on direct)',
                      )}
                    </option>
                    <option value="linux">{t('强制 Linux（桌面 Chrome 134）', 'Force Linux (Desktop Chrome 134)')}</option>
                    <option value="win">{t('强制 Windows（桌面 Chrome 134）', 'Force Windows (Desktop Chrome 134)')}</option>
                    <option value="mac">{t('强制 macOS（桌面 Chrome 134）', 'Force macOS (Desktop Chrome 134)')}</option>
                    <option value="host">{t('始终跟随本机系统', 'Always match host OS')}</option>
                  </select>
                </label>
              </div>
              <p className="card-sub" style={{ marginTop: 4, paddingLeft: 22 }}>
                {t(
                  '说明：多数代理服务器运行在 Linux 内核上（TCP/IP p0f 指纹为 Linux）。选择“自动匹配”会在代理标签页将浏览器 UA、Client Hints 与 WebGL 一并对齐为桌面 Linux，避免 Whoer 等检测站出现 Win10.0 / Linux 扣分。',
                  'Note: Most proxy VPS servers run Linux (TCP p0f fingerprint = Linux). "Auto" aligns UA, Client Hints and WebGL to desktop Linux on proxied tabs so sites like Whoer do not flag a Win10.0 / Linux mismatch.',
                )}
              </p>
            </div>
            <div style={{ marginTop: 10 }}>
              <label className="toggle-switch">
                <input
                  type="checkbox"
                  checked={Boolean(browserSettings?.alignLocaleWithExit)}
                  onChange={(e) =>
                    void api
                      .updateBrowserSettings({ alignLocaleWithExit: e.target.checked })
                      .then(onRefresh)
                  }
                />
                <span>
                  {t(
                    '随出口国家自动对齐网页语言与时区（Accept-Language / Timezone）',
                    'Align page language and timezone with the exit country (Accept-Language / Timezone)',
                  )}
                </span>
              </label>
            </div>
            <div style={{ marginTop: 8 }}>
              <label className="toggle-switch">
                <input
                  type="checkbox"
                  checked={Boolean(browserSettings?.fingerprintProtectionByDefault)}
                  onChange={(e) =>
                    void api
                      .updateBrowserSettings({ fingerprintProtectionByDefault: e.target.checked })
                      .then(onRefresh)
                  }
                />
                <span>
                  {t(
                    '新标签页默认启用强防关联指纹保护（Canvas / WebGL / UA 一致性）',
                    'Enable strong anti-correlation fingerprint protection by default in new tabs (Canvas / WebGL / UA consistency)',
                  )}
                </span>
              </label>
            </div>
            <div style={{ marginTop: 8 }}>
              <label className="toggle-switch">
                <input
                  type="checkbox"
                  checked={Boolean(browserSettings?.autoLaunch)}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    setAutoLaunchError(null);
                    void api
                      .updateBrowserSettings({ autoLaunch: checked })
                      .then(async () => {
                        await onRefresh();
                        ui.notify(
                          checked
                            ? t('已开启开机自动启动', 'Launch at startup enabled')
                            : t('已关闭开机自动启动', 'Launch at startup disabled'),
                          'success',
                        );
                      })
                      .catch((err) => {
                        const msg = errorMessage(err);
                        setAutoLaunchError(msg);
                        ui.notify(
                          t(`更新开机自启失败：${msg}`, `Failed to update launch at startup: ${msg}`),
                          'error',
                        );
                      });
                  }}
                />
                <span>
                  {t(
                    '开机自动启动 PrismX（登录系统时自动运行）',
                    'Launch PrismX automatically at system login',
                  )}
                </span>
              </label>
            </div>
            {browserSettings?.autoLaunch ? (
              <div style={{ marginTop: 8, paddingLeft: 22 }}>
                <label className="toggle-switch">
                  <input
                    type="checkbox"
                    checked={Boolean(browserSettings?.autoLaunchMinimized)}
                    onChange={(e) => {
                      const checked = e.target.checked;
                      setAutoLaunchError(null);
                      void api
                        .updateBrowserSettings({ autoLaunchMinimized: checked })
                        .then(onRefresh)
                        .catch((err) => {
                          const msg = errorMessage(err);
                          setAutoLaunchError(msg);
                        });
                    }}
                  />
                  <span>
                    {t(
                      '开机自启时静默最小化到任务栏',
                      'Start minimized to the taskbar when launched at login',
                    )}
                  </span>
                </label>
              </div>
            ) : null}
            {autoLaunchError ? (
              <div className="inline-alert error" style={{ marginTop: 8 }}>
                {t('开机自启设置失败：', 'Launch at startup error: ')}
                {autoLaunchError}
              </div>
            ) : null}
            <div style={{ marginTop: 10 }}>
              <label className="toggle-switch">
                <input
                  type="checkbox"
                  checked={browserSettings?.keepRunningInBackground !== false}
                  onChange={(e) => {
                    const enabled = e.target.checked;
                    void api
                      .updateBrowserSettings({ keepRunningInBackground: enabled })
                      .then(onRefresh)
                      .then(() =>
                        ui.notify(
                          enabled
                            ? t('已开启：关闭窗口时保持在托盘/菜单栏后台运行软件分流', 'Background tray mode enabled')
                            : t('已关闭：关闭最后一个窗口时将直接退出 PrismX', 'Background tray mode disabled'),
                          'info',
                        ),
                      );
                  }}
                />
                <span>
                  {t(
                    '关闭窗口时保持后台运行（常驻系统托盘 / macOS 菜单栏，不中断软件分流 TUN）',
                    'Keep running in system tray / menu bar when window is closed (keeps TUN routing active)',
                  )}
                </span>
              </label>
              <p className="card-sub" style={{ marginTop: 4, paddingLeft: 22 }}>
                {t(
                  '快捷键：macOS 用 ⌘W（单标签或分流/设置页）或 ⇧⌘W 关闭窗口到后台，⌘Q 彻底退出；Windows/Linux 用 Ctrl+W / Ctrl+Shift+W / Alt+F4 关闭窗口到后台，右键托盘彻底退出。',
                  'Shortcuts: on macOS press ⌘W (on last tab or non-browser views) or ⇧⌘W to close the window to menu bar and ⌘Q to quit; on Windows/Linux use Ctrl+W / Ctrl+Shift+W / Alt+F4 and quit from tray menu.',
                )}
              </p>
            </div>

            <div style={{ marginTop: 12 }}>
              <label className="drawer-toggle" style={{ display: 'block', marginBottom: 6 }}>
                <span>{t('启动时', 'On startup')}</span>
              </label>
              <select
                className="input"
                value={browserSettings?.startupBehavior ?? 'restore'}
                onChange={(e) => {
                  const value = e.target.value === 'new-tab' ? 'new-tab' : 'restore';
                  void api.updateBrowserSettings({ startupBehavior: value }).then(onRefresh);
                }}
              >
                <option value="restore">
                  {t('恢复上次会话（含崩溃恢复）', 'Restore previous session (crash recovery)')}
                </option>
                <option value="new-tab">{t('打开新标签页（空白启动）', 'Open a blank new tab')}</option>
              </select>
              <p className="card-sub" style={{ marginTop: 4 }}>
                {t(
                  '恢复会话时会按原出口节点、Cookie 分区与缩放重新打开上次的标签页。',
                  'Restoring reopens the previous tabs with their original exit node, cookie partition and zoom.',
                )}
              </p>
            </div>

            <div style={{ marginTop: 12 }}>
              <label className="drawer-toggle" style={{ display: 'block', marginBottom: 6 }}>
                <span>{t('WebRTC 策略', 'WebRTC policy')}</span>
              </label>
              <select
                className="input"
                value={browserSettings?.webrtcMode ?? 'proxy-only'}
                onChange={(e) => {
                  const value = e.target.value === 'real' ? 'real' : 'proxy-only';
                  void api.updateBrowserSettings({ webrtcMode: value }).then(onRefresh);
                }}
              >
                <option value="proxy-only">
                  {t('仅代理（禁止非代理 UDP，防真实 IP 泄漏）', 'Proxy only (block non-proxied UDP, prevents IP leaks)')}
                </option>
                <option value="real">{t('真实网络（可能暴露本机 IP）', 'Real network (may expose the local IP)')}</option>
              </select>
            </div>
          </section>

          <section className="card">
            <div className="card-head">
              <div>
                <h2>{t('性能与低资源模式（老电脑优化）', 'Performance & Low-Resource Mode')}</h2>
                <p className="card-sub">
                  {t(
                    '后台最小化到托盘时自动暂停界面轮询、释放 GPU 图层并休眠闲置标签页；同时限制 sing-box 内核内存上限，做到后台几乎零占用。',
                    'Pauses UI polling, releases GPU layers, sleeps idle tabs in tray, and caps sing-box core memory so background overhead stays near zero.',
                  )}
                </p>
              </div>
              <button
                type="button"
                className="btn btn-sm btn-secondary"
                disabled={sleepingTabs}
                onClick={async () => {
                  setSleepingTabs(true);
                  try {
                    const res = await api.sleepInactiveTabs?.();
                    const count = res?.slept ?? 0;
                    ui.notify(
                      count > 0
                        ? t(`已休眠 ${count} 个后台闲置标签页并释放内存`, `Put ${count} idle background tabs to sleep`)
                        : t('当前没有可休眠的后台标签页', 'No idle background tabs to sleep right now'),
                      count > 0 ? 'success' : 'info',
                    );
                  } catch (err) {
                    ui.notify(errorMessage(err), 'error');
                  } finally {
                    setSleepingTabs(false);
                  }
                }}
              >
                <ZapIcon size={13} />
                {t('立即释放闲置标签页内存', 'Sleep Idle Tabs Now')}
              </button>
            </div>

            {performanceInfo ? (
              <div className="inline-alert" style={{ marginBottom: 12 }}>
                {t(
                  `当前运行模式：${performanceInfo.effectiveMode === 'lite' ? '极速轻量模式' : '标准均衡模式'}${performanceInfo.autoDetectedLite ? '（检测到低配主机自动推荐）' : ''} · 本机 ${performanceInfo.totalMemoryGb} GB 内存 / ${performanceInfo.cpuCount} 核 · GPU 硬件加速：${performanceInfo.hardwareAccelerationActive ? '已开启' : '已关闭（省内存）'}`,
                  `Active profile: ${performanceInfo.effectiveMode === 'lite' ? 'Lite Mode' : 'Balanced Mode'}${performanceInfo.autoDetectedLite ? ' (auto-detected low-spec host)' : ''} · ${performanceInfo.totalMemoryGb} GB RAM / ${performanceInfo.cpuCount} cores · GPU acceleration: ${performanceInfo.hardwareAccelerationActive ? 'On' : 'Off (low RAM)'}`,
                )}
              </div>
            ) : null}

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 12 }}>
              <div>
                <label className="drawer-toggle" style={{ display: 'block', marginBottom: 6 }}>
                  <span>{t('性能模式', 'Performance profile')}</span>
                </label>
                <select
                  className="input"
                  value={browserSettings?.performanceMode ?? 'auto'}
                  onChange={(e) => {
                    const value = (
                      e.target.value === 'lite' || e.target.value === 'balanced' ? e.target.value : 'auto'
                    ) as PerformanceMode;
                    void api
                      .updateBrowserSettings({ performanceMode: value })
                      .then(onRefresh)
                      .then(() =>
                        ui.notify(
                          value === 'lite'
                            ? t('已切换到极速轻量模式（关闭动画与毛玻璃；硬件加速与内核内存上限将在下次重启生效）', 'Switched to Lite Mode (restart to apply GPU & memory caps)')
                            : t('已更新性能模式', 'Performance mode updated'),
                          'success',
                        ),
                      );
                  }}
                >
                  <option value="auto">
                    {t('自动（推荐：≤8GB 内存或 ≤4 核自动开启轻量）', 'Auto (Lite on ≤8 GB RAM or ≤4 cores)')}
                  </option>
                  <option value="balanced">
                    {t('标准均衡模式', 'Balanced mode')}
                  </option>
                  <option value="lite">
                    {t('极速轻量模式（老电脑 / 低内存强烈推荐）', 'Lite mode (recommended for older PCs)')}
                  </option>
                </select>
              </div>

              <div>
                <label className="drawer-toggle" style={{ display: 'block', marginBottom: 6 }}>
                  <span>{t('后台标签页自动休眠', 'Auto-sleep idle background tabs')}</span>
                </label>
                <select
                  className="input"
                  value={typeof browserSettings?.tabSleepMinutes === 'number' ? String(browserSettings.tabSleepMinutes) : 'auto'}
                  onChange={(e) => {
                    const raw = e.target.value;
                    const patch =
                      raw === 'auto'
                        ? { tabSleepMinutes: undefined }
                        : { tabSleepMinutes: Number(raw) };
                    void api.updateBrowserSettings(patch).then(onRefresh);
                  }}
                >
                  <option value="auto">{t('自动（轻量 3 分钟 / 标准 15 分钟）', 'Auto (3m lite / 15m balanced)')}</option>
                  <option value="3">{t('闲置 3 分钟后休眠', 'Sleep after 3 minutes')}</option>
                  <option value="5">{t('闲置 5 分钟后休眠', 'Sleep after 5 minutes')}</option>
                  <option value="15">{t('闲置 15 分钟后休眠', 'Sleep after 15 minutes')}</option>
                  <option value="30">{t('闲置 30 分钟后休眠', 'Sleep after 30 minutes')}</option>
                  <option value="0">{t('关闭自动休眠', 'Disabled')}</option>
                </select>
              </div>

              <div>
                <label className="drawer-toggle" style={{ display: 'block', marginBottom: 6 }}>
                  <span>{t('GPU 硬件加速（重启生效）', 'GPU hardware acceleration (restart)')}</span>
                </label>
                <select
                  className="input"
                  value={
                    typeof browserSettings?.hardwareAcceleration === 'boolean'
                      ? browserSettings.hardwareAcceleration
                        ? 'on'
                        : 'off'
                      : 'auto'
                  }
                  onChange={(e) => {
                    const raw = e.target.value;
                    const patch =
                      raw === 'auto'
                        ? { hardwareAcceleration: undefined }
                        : { hardwareAcceleration: raw === 'on' };
                    void api
                      .updateBrowserSettings(patch)
                      .then(onRefresh)
                      .then(() =>
                        ui.notify(
                          t('硬件加速设置已保存，重启 PrismX 后生效', 'Hardware acceleration updated — restart PrismX to apply'),
                          'info',
                        ),
                      );
                  }}
                >
                  <option value="auto">{t('自动（轻量模式自动关闭，标准模式开启）', 'Auto (off in Lite, on in Balanced)')}</option>
                  <option value="off">{t('始终关闭（大幅降低 GPU 内存占用，老显卡推荐）', 'Always off (lowest GPU RAM, best for old GPUs)')}</option>
                  <option value="on">{t('始终开启', 'Always on')}</option>
                </select>
              </div>
            </div>

            <div style={{ marginTop: 12 }}>
              <label className="toggle-switch">
                <input
                  type="checkbox"
                  checked={browserSettings?.releaseWindowInTray !== false}
                  onChange={(e) => {
                    const enabled = e.target.checked;
                    void api
                      .updateBrowserSettings({ releaseWindowInTray: enabled })
                      .then(onRefresh)
                      .then(() =>
                        ui.notify(
                          enabled
                            ? t(
                                '已开启托盘深度省内存：隐藏到托盘约 1 分钟后自动释放主界面与 GPU 内存（播放音频/下载/AI 任务时自动保护）',
                                'Tray deep memory release enabled (releases UI + GPU RAM after grace period)',
                              )
                            : t('已关闭托盘释放窗口：隐藏到托盘时保持主界面常驻以实现 0ms 秒开', 'Tray window release disabled (keeps UI resident for instant reopen)'),
                          'info',
                        ),
                      );
                  }}
                />
                <span>
                  {t(
                    '关闭到托盘后自动释放界面与 GPU 内存（延迟 30~60 秒执行；播放音频、下载或 AI 任务时自动保护；点击托盘随时恢复原标签页）',
                    'Release UI & GPU memory after hiding to tray (30–60s grace period; protects audio, downloads & AI; restores tabs on click)',
                  )}
                </span>
              </label>
            </div>
          </section>

          <section className="card">
            <div className="card-head">
              <div>
                <h2>{t('软件自动更新', 'App Auto-Update')}</h2>
                <p className="card-sub">
                  {t(
                    '自动检测 GitHub Releases 新版本、优先使用当前高速代理通道下载、校验 SHA-256 并自动重启覆盖安装。',
                    'Check GitHub Releases, download through the fastest healthy proxy node, verify SHA-256, and relaunch to install.',
                  )}
                </p>
              </div>
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                {updateStatus?.stage === 'checking' ? (
                  <button type="button" className="btn btn-sm" disabled>
                    <span className="spinner spinner-xs" />
                    {t('正在检查...', 'Checking...')}
                  </button>
                ) : updateStatus?.stage === 'available' ? (
                  <>
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      onClick={() => void api.downloadUpdate()}
                    >
                      <DownloadIcon size={13} />
                      {t(
                        `下载更新 v${updateStatus.latestVersion ?? ''}${updateStatus.assetSize ? ` (${formatBytes(updateStatus.assetSize)})` : ''}`,
                        `Download v${updateStatus.latestVersion ?? ''}${updateStatus.assetSize ? ` (${formatBytes(updateStatus.assetSize)})` : ''}`,
                      )}
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost"
                      onClick={() => void api.openUpdateReleasePage()}
                    >
                      <ExternalLinkIcon size={13} />
                      {t('发布页', 'Release Notes')}
                    </button>
                  </>
                ) : updateStatus?.stage === 'downloading' ? (
                  <button
                    type="button"
                    className="btn btn-sm btn-secondary"
                    onClick={() => void api.cancelUpdateDownload()}
                  >
                    <CloseIcon size={13} />
                    {t('取消下载', 'Cancel Download')}
                  </button>
                ) : updateStatus?.stage === 'verifying' ? (
                  <button type="button" className="btn btn-sm" disabled>
                    <span className="spinner spinner-xs" />
                    {t('校验 SHA-256 中...', 'Verifying SHA-256...')}
                  </button>
                ) : updateStatus?.stage === 'downloaded' ? (
                  <>
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      onClick={() =>
                        void api.installUpdate().catch((err) =>
                          ui.notify(
                            t(`启动安装失败：${errorMessage(err)}`, `Failed to launch installer: ${errorMessage(err)}`),
                            'error',
                          ),
                        )
                      }
                    >
                      <CheckIcon size={13} />
                      {updateStatus.canAutoInstall
                        ? t('立即重启并安装更新', 'Restart & Install Update')
                        : t('打开安装包目录', 'Open Installer Folder')}
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost"
                      onClick={() => void api.showDownloadedUpdate()}
                    >
                      <FolderIcon size={13} />
                      {t('目录', 'Folder')}
                    </button>
                  </>
                ) : updateStatus?.stage === 'installing' ? (
                  <button type="button" className="btn btn-sm" disabled>
                    <span className="spinner spinner-xs" />
                    {t('正在退出并安装...', 'Quitting to install...')}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => void api.checkForUpdates()}
                  >
                    <ReloadIcon size={13} />
                    {t('检查更新', 'Check for Updates')}
                  </button>
                )}
              </div>
            </div>

            <div className="hub-status-strip">
              <span className="chip">
                {t('当前版本：', 'Current version: ')}v{updateStatus?.currentVersion ?? '1.5.12'}
              </span>
              {updateStatus?.stage === 'up-to-date' ? (
                <span className="chip chip-ok">
                  <CheckIcon size={12} />
                  {t('已是最新版本', 'Up to date')}
                </span>
              ) : updateStatus?.stage === 'available' ? (
                <span className="chip chip-accent">
                  {t('发现新版本：', 'New version: ')}v{updateStatus.latestVersion}
                </span>
              ) : updateStatus?.stage === 'downloaded' ? (
                <span className="chip chip-ok">
                  <CheckIcon size={12} />
                  {t('安装包已就绪：', 'Ready to install: ')}v{updateStatus.latestVersion}
                </span>
              ) : null}
              {updateStatus?.viaProxy ? (
                <span className="chip">
                  {t('更新通道：', 'Via proxy: ')}
                  {updateStatus.viaProxy}
                </span>
              ) : null}
              {updateStatus?.checkedAt ? (
                <span className="chip">
                  {t('上次检查：', 'Checked: ')}
                  {formatClock(new Date(updateStatus.checkedAt).toISOString())}
                </span>
              ) : null}
            </div>

            {updateStatus?.stage === 'downloading' ? (
              <div style={{ marginTop: 10 }}>
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    fontSize: 12,
                    color: 'var(--text-soft)',
                    marginBottom: 4,
                  }}
                >
                  <span>{updateStatus.assetName}</span>
                  <span>
                    {updateStatus.totalBytes
                      ? `${Math.min(100, Math.round(((updateStatus.downloadedBytes ?? 0) / updateStatus.totalBytes) * 100))}% (${formatBytes(updateStatus.downloadedBytes ?? 0)} / ${formatBytes(updateStatus.totalBytes)})`
                      : formatBytes(updateStatus.downloadedBytes ?? 0)}
                    {(updateStatus.speedBps ?? 0) > 0 ? ` · ${formatSpeed(updateStatus.speedBps ?? 0)}` : ''}
                  </span>
                </div>
                <div className="update-progress-track">
                  <div
                    className="update-progress-fill"
                    style={{
                      width: `${
                        updateStatus.totalBytes
                          ? Math.min(100, Math.round(((updateStatus.downloadedBytes ?? 0) / updateStatus.totalBytes) * 100))
                          : 0
                      }%`,
                    }}
                  />
                </div>
              </div>
            ) : null}

            {updateStatus?.stage === 'error' && updateStatus.error ? (
              <div className="inline-alert error" style={{ marginTop: 10 }}>
                {t('更新检查 / 下载失败：', 'Update error: ')}
                {updateStatus.error}
              </div>
            ) : null}

            {updateStatus?.releaseNotes &&
            (updateStatus.stage === 'available' ||
              updateStatus.stage === 'downloading' ||
              updateStatus.stage === 'downloaded') ? (
              <div className="update-notes-box">{updateStatus.releaseNotes.slice(0, 1200)}</div>
            ) : null}

            <div style={{ marginTop: 12, display: 'flex', flexWrap: 'wrap', gap: 16 }}>
              <label className="toggle-switch">
                <input
                  type="checkbox"
                  checked={browserSettings?.autoCheckUpdates !== false}
                  onChange={(e) =>
                    void api
                      .updateBrowserSettings({ autoCheckUpdates: e.target.checked })
                      .then(onRefresh)
                  }
                />
                <span>{t('启动时及后台定期自动检查新版本', 'Automatically check for updates in background')}</span>
              </label>

              <label className="toggle-switch">
                <input
                  type="checkbox"
                  checked={Boolean(browserSettings?.autoDownloadUpdates)}
                  onChange={(e) =>
                    void api
                      .updateBrowserSettings({ autoDownloadUpdates: e.target.checked })
                      .then(onRefresh)
                  }
                />
                <span>{t('发现新版本时自动在后台下载并校验安装包', 'Automatically download and verify updates when available')}</span>
              </label>
            </div>
          </section>

          <section className="card">
            <div className="card-head">
              <div>
                <h2>{t('sing-box 运行内核', 'sing-box Runtime Core')}</h2>
                <p className="card-sub">
                  {t(
                    '本地浏览器多端口代理与 TUN 软件分流均由 sing-box 内核驱动。',
                    'The local multi-port browser proxy and TUN per-app routing are both powered by the sing-box core.',
                  )}
                </p>
              </div>
              <button
                type="button"
                className="btn btn-sm"
                disabled={restarting}
                onClick={() => void handleRestartBrowserCore()}
              >
                {restarting ? <span className="spinner spinner-xs" /> : <ReloadIcon size={13} />}
                {t('重启浏览器内核', 'Restart Browser Core')}
              </button>
            </div>
            <div className="hub-status-strip">
              <span className={`chip ${coreStatus.singboxAvailable ? 'chip-ok' : 'chip-bad'}`}>
                <ZapIcon size={12} />
                {t('内核：', 'Core: ')}
                {coreStatus.singboxAvailable
                  ? `sing-box ${coreStatus.singboxVersion ?? ''}`
                  : t('未找到 sing-box 内核', 'sing-box core not found')}
              </span>
              <span className={`chip ${coreStatus.browserCoreRunning ? 'chip-ok' : ''}`}>
                {t('浏览器内核：', 'Browser core: ')}
                {coreStatus.browserCoreRunning ? t('运行中', 'Running') : t('未运行', 'Stopped')}
              </span>
              <span className={`chip ${coreStatus.tunRunning ? 'chip-ok' : ''}`}>
                {t('TUN 分流：', 'TUN routing: ')}
                {coreStatus.tunRunning
                  ? coreStatus.tunElevated
                    ? t('运行中（已提权）', 'Running (elevated)')
                    : t('运行中', 'Running')
                  : t('未启动', 'Not started')}
              </span>
              {coreStatus.isProcessAdmin ? (
                <span className="chip chip-accent">{t('当前以管理员运行', 'Running as administrator')}</span>
              ) : null}
            </div>
            {coreStatus.browserCoreError ? (
              <div className="inline-alert error">
                {t('浏览器内核错误：', 'Browser core error: ')}
                {coreStatus.browserCoreError}
              </div>
            ) : null}
            {coreStatus.tunError ? (
              <div className="inline-alert error">
                {t('TUN 错误：', 'TUN error: ')}
                {coreStatus.tunError}
              </div>
            ) : null}
          </section>

          <LogsView
            logs={logs}
            singboxVersion={coreStatus.singboxVersion}
            onClearLogs={onClearLogs}
            embedded
          />
        </div>
      ) : (
        <NodesView
          snapshot={snapshot}
          section={activeTab === 'subs' ? 'subs' : 'nodes'}
          onRefresh={onRefresh}
          onOpenTabWithNode={onOpenTabWithNode}
          onOpenUrl={onOpenUrl}
        />
      )}
    </div>
  );
}
