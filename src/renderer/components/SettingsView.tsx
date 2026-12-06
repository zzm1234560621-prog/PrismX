import { useEffect, useState } from 'react';
import type { AppStateSnapshot, LogEntry, SearchEngineId } from '../../shared/types';
import { SEARCH_ENGINE_PRESETS } from '../../shared/searchEngines';
import { api } from '../lib/api';
import { errorMessage } from '../lib/format';
import { FolderIcon, ReloadIcon, ServerIcon, TerminalIcon, ZapIcon } from '../lib/Icons';
import { useUi } from '../lib/ui';
import LogsView from './LogsView';
import NodesView from './NodesView';

export type SettingsTab = 'nodes' | 'subs' | 'core';

export interface SettingsViewProps {
  snapshot: AppStateSnapshot;
  logs: LogEntry[];
  activeTab: SettingsTab;
  onTabChange: (tab: SettingsTab) => void;
  onRefresh: () => Promise<void>;
  onClearLogs: () => Promise<void>;
  onOpenTabWithNode: (nodeId: string) => Promise<void>;
}

export default function SettingsView({
  snapshot,
  logs,
  activeTab,
  onTabChange,
  onRefresh,
  onClearLogs,
  onOpenTabWithNode,
}: SettingsViewProps) {
  const ui = useUi();
  const [restarting, setRestarting] = useState(false);
  const { coreStatus, nodes, subscriptions, browserSettings } = snapshot;
  const [customUrlDraft, setCustomUrlDraft] = useState(browserSettings?.customSearchUrl ?? '');

  useEffect(() => {
    setCustomUrlDraft(browserSettings?.customSearchUrl ?? '');
  }, [browserSettings?.customSearchUrl]);

  const handleEngineChange = async (engine: SearchEngineId) => {
    try {
      await api.updateBrowserSettings({ searchEngine: engine });
      await onRefresh();
      ui.notify(`默认搜索引擎已切换为：${SEARCH_ENGINE_PRESETS[engine].label}`, 'success');
    } catch (err) {
      ui.notify(`保存搜索引擎失败：${errorMessage(err)}`, 'error');
    }
  };

  const handleSaveCustomUrl = async () => {
    const trimmed = customUrlDraft.trim();
    if (!/^https?:\/\/.+/i.test(trimmed)) {
      ui.notify('请输入以 http:// 或 https:// 开头的搜索模板（可用 %s 代表关键词）', 'error');
      return;
    }
    try {
      await api.updateBrowserSettings({ searchEngine: 'custom', customSearchUrl: trimmed });
      await onRefresh();
      ui.notify('自定义搜索引擎已保存', 'success');
    } catch (err) {
      ui.notify(`保存失败：${errorMessage(err)}`, 'error');
    }
  };

  const handleRestartBrowserCore = async () => {
    if (restarting) return;
    setRestarting(true);
    try {
      await api.restartBrowserCore();
      await onRefresh();
      ui.notify('浏览器代理内核已重启', 'success');
    } catch (err) {
      ui.notify(`重启内核失败：${errorMessage(err)}`, 'error');
    } finally {
      setRestarting(false);
    }
  };

  return (
    <div className="view">
      <header className="view-header">
        <div>
          <h1>代理与系统设置</h1>
          <p>管理代理节点、订阅链接、sing-box 内核状态与运行日志。</p>
        </div>

        <div className="seg-tabs" role="tablist" aria-label="设置分类">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'nodes'}
            className={`seg-tab${activeTab === 'nodes' ? ' is-active' : ''}`}
            onClick={() => onTabChange('nodes')}
          >
            <ServerIcon size={14} /> 代理节点 ({nodes.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'subs'}
            className={`seg-tab${activeTab === 'subs' ? ' is-active' : ''}`}
            onClick={() => onTabChange('subs')}
          >
            <FolderIcon size={14} /> 订阅管理 ({subscriptions.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'core'}
            className={`seg-tab${activeTab === 'core' ? ' is-active' : ''}`}
            onClick={() => onTabChange('core')}
          >
            <TerminalIcon size={14} /> 通用与内核
          </button>
        </div>
      </header>

      {activeTab === 'core' ? (
        <div className="view-scroll">
          <section className="card">
            <div className="card-head">
              <div>
                <h2>浏览器与默认搜索引擎</h2>
                <p className="card-sub">设置地址栏与新标签页搜索框的默认搜索引擎，切换后立即生效。</p>
              </div>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap' }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span style={{ fontSize: 12.5, color: 'var(--text-soft)' }}>默认搜索引擎：</span>
                <select
                  className="select"
                  value={browserSettings?.searchEngine ?? 'bing'}
                  onChange={(e) => void handleEngineChange(e.target.value as SearchEngineId)}
                >
                  <option value="bing">{SEARCH_ENGINE_PRESETS.bing.label}</option>
                  <option value="google">{SEARCH_ENGINE_PRESETS.google.label}</option>
                  <option value="duckduckgo">{SEARCH_ENGINE_PRESETS.duckduckgo.label}</option>
                  <option value="baidu">{SEARCH_ENGINE_PRESETS.baidu.label}</option>
                  <option value="custom">{SEARCH_ENGINE_PRESETS.custom.label}</option>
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
                    保存模板
                  </button>
                </div>
              ) : null}
            </div>
            <div style={{ marginTop: 12 }}>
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
                <span>随出口国家自动对齐网页语言与时区（Accept-Language / Timezone）</span>
              </label>
            </div>
          </section>

          <section className="card">
            <div className="card-head">
              <div>
                <h2>sing-box 运行内核</h2>
                <p className="card-sub">本地浏览器多端口代理与 TUN 软件分流均由 sing-box 内核驱动。</p>
              </div>
              <button
                type="button"
                className="btn btn-sm"
                disabled={restarting}
                onClick={() => void handleRestartBrowserCore()}
              >
                {restarting ? <span className="spinner spinner-xs" /> : <ReloadIcon size={13} />}
                重启浏览器内核
              </button>
            </div>
            <div className="hub-status-strip">
              <span className={`chip ${coreStatus.singboxAvailable ? 'chip-ok' : 'chip-bad'}`}>
                <ZapIcon size={12} />
                内核：{coreStatus.singboxAvailable ? `sing-box ${coreStatus.singboxVersion ?? ''}` : '未找到 sing-box 内核'}
              </span>
              <span className={`chip ${coreStatus.browserCoreRunning ? 'chip-ok' : ''}`}>
                浏览器内核：{coreStatus.browserCoreRunning ? '运行中' : '未运行'}
              </span>
              <span className={`chip ${coreStatus.tunRunning ? 'chip-ok' : ''}`}>
                TUN 分流：{coreStatus.tunRunning ? (coreStatus.tunElevated ? '运行中（已提权）' : '运行中') : '未启动'}
              </span>
              {coreStatus.isProcessAdmin ? <span className="chip chip-accent">当前以管理员运行</span> : null}
            </div>
            {coreStatus.browserCoreError ? (
              <div className="inline-alert error">{coreStatus.browserCoreError}</div>
            ) : null}
            {coreStatus.tunError ? (
              <div className="inline-alert error">{coreStatus.tunError}</div>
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
        />
      )}
    </div>
  );
}
