import { useEffect, useMemo, useState } from 'react';
import type { ChangeEvent, FormEvent } from 'react';

import { groupNodesByCountry, makeCountryTargetId } from '../../shared/countryGroups';
import type { AppStateSnapshot, BatchTestProgress, ImportResult, ProxyNode } from '../../shared/types';
import { api } from '../lib/api';
import {
  errorMessage,
  formatLatency,
  formatRelative,
  formatServer,
  latencyTone,
  nodeAccent,
  PROTOCOL_LABELS,
  truncate,
} from '../lib/format';
import {
  AlertIcon,
  GaugeIcon,
  ImportIcon,
  PlusIcon,
  ReloadIcon,
  ServerIcon,
  TrashIcon,
  UploadIcon,
  ZapIcon,
} from '../lib/Icons';
import { useUi } from '../lib/ui';
import { ConfirmButton } from './ConfirmButton';
import { Modal } from './Modal';

export interface NodesViewProps {
  snapshot: AppStateSnapshot;
  section?: 'nodes' | 'subs';
  onRefresh: () => Promise<void>;
  onOpenTabWithNode: (nodeId: string) => Promise<void>;
}

type QuickProtocol = 'socks5' | 'http' | 'https';

export default function NodesView({
  snapshot,
  section = 'nodes',
  onRefresh,
  onOpenTabWithNode,
}: NodesViewProps) {
  const ui = useUi();
  const { nodes, subscriptions } = snapshot;

  // Quick manual add
  const [name, setName] = useState('');
  const [protocol, setProtocol] = useState<QuickProtocol>('socks5');
  const [host, setHost] = useState('');
  const [port, setPort] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [quickBusy, setQuickBusy] = useState(false);

  // Import modal
  const [importOpen, setImportOpen] = useState(false);
  const [importText, setImportText] = useState('');
  const [bareProtocol, setBareProtocol] = useState<'socks' | 'http'>('socks');
  const [importBusy, setImportBusy] = useState(false);
  const [importResult, setImportResult] = useState<ImportResult | null>(null);

  // List filter & testing
  const [query, setQuery] = useState('');
  const [groupMode, setGroupMode] = useState<'country' | 'list'>('country');
  const [sortByLatency, setSortByLatency] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [testingAll, setTestingAll] = useState(false);
  const [testProgress, setTestProgress] = useState<BatchTestProgress | null>(null);
  const countryGroups = useMemo(() => groupNodesByCountry(nodes), [nodes]);

  useEffect(() => {
    return api.onTestProgress((progress) => {
      setTestProgress(progress);
      setTestingAll(progress.running);
    });
  }, []);

  // Subscriptions
  const [subName, setSubName] = useState('');
  const [subUrl, setSubUrl] = useState('');
  const [subBusy, setSubBusy] = useState(false);
  const [refreshingSubId, setRefreshingSubId] = useState<string | null>(null);

  const filteredNodes = useMemo(() => {
    const q = query.trim().toLowerCase();
    const base = !q
      ? nodes
      : nodes.filter(
          (n) =>
            n.name.toLowerCase().includes(q) ||
            n.server.toLowerCase().includes(q) ||
            PROTOCOL_LABELS[n.protocol].toLowerCase().includes(q) ||
            (n.exitIp ?? '').toLowerCase().includes(q),
        );
    if (!sortByLatency) return base;
    return [...base].sort((a, b) => {
      const la = typeof a.latencyMs === 'number' && a.latencyMs > 0 ? a.latencyMs : Number.MAX_SAFE_INTEGER;
      const lb = typeof b.latencyMs === 'number' && b.latencyMs > 0 ? b.latencyMs : Number.MAX_SAFE_INTEGER;
      return la - lb;
    });
  }, [nodes, query, sortByLatency]);

  const handleQuickAdd = async (e: FormEvent) => {
    e.preventDefault();
    if (quickBusy) return;
    const cleanHost = host.trim().replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, '');
    let finalHost = cleanHost;
    let finalPort = port.trim();
    if (!finalPort && cleanHost.includes(':') && !cleanHost.includes(']')) {
      const idx = cleanHost.lastIndexOf(':');
      finalHost = cleanHost.slice(0, idx);
      finalPort = cleanHost.slice(idx + 1);
    }
    const portNum = Number(finalPort);
    if (!finalHost || !Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      ui.notify('请输入有效的主机地址和端口（1–65535）', 'error');
      return;
    }
    const auth = username.trim()
      ? `${encodeURIComponent(username.trim())}:${encodeURIComponent(password)}@`
      : '';
    const hash = name.trim() ? `#${encodeURIComponent(name.trim())}` : '';
    const uri = `${protocol}://${auth}${finalHost}:${portNum}${hash}`;

    setQuickBusy(true);
    try {
      const res = await api.importNodes(uri);
      if (res.added.length > 0) {
        setName('');
        setHost('');
        setPort('');
        setUsername('');
        setPassword('');
        await onRefresh();
        ui.notify(`已添加节点「${res.added[0].name}」`, 'success');
      } else {
        ui.notify(res.errors[0] || '未能解析该代理配置', 'error');
      }
    } catch (err) {
      ui.notify(`添加失败：${errorMessage(err)}`, 'error');
    } finally {
      setQuickBusy(false);
    }
  };

  const handleUniversalImport = async () => {
    if (importBusy || !importText.trim()) return;
    setImportBusy(true);
    setImportResult(null);
    try {
      const res = await api.importNodes(importText, bareProtocol);
      setImportResult(res);
      if (res.added.length > 0) {
        await onRefresh();
        ui.notify(`成功导入 ${res.added.length} 个节点`, 'success');
        if (res.errors.length === 0) {
          setImportText('');
          setImportOpen(false);
        }
      }
    } catch (err) {
      ui.notify(`导入失败：${errorMessage(err)}`, 'error');
    } finally {
      setImportBusy(false);
    }
  };

  const handlePickImportFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    setImportText(text);
    setImportResult(null);
    e.target.value = '';
  };

  const handleTestOne = async (nodeId: string) => {
    if (testingId) return;
    setTestingId(nodeId);
    try {
      await api.testNode(nodeId);
      await onRefresh();
    } catch (err) {
      ui.notify(`测速失败：${errorMessage(err)}`, 'error');
    } finally {
      setTestingId(null);
    }
  };

  const handleTestAll = async () => {
    if (testingAll || nodes.length === 0) return;
    setTestingAll(true);
    setTestProgress({ running: true, completed: 0, total: nodes.length });
    try {
      await api.testAllNodes();
      await onRefresh();
      ui.notify('批量测速完成', 'success');
    } catch (err) {
      ui.notify(`批量测速失败：${errorMessage(err)}`, 'error');
    } finally {
      setTestingAll(false);
    }
  };

  const handleCancelTestAll = async () => {
    await api.cancelTestAll();
    setTestingAll(false);
    ui.notify('已停止批量测速', 'info');
  };

  const handleDeleteNode = async (nodeId: string) => {
    await api.deleteNode(nodeId);
    await onRefresh();
  };

  const handleClearAll = async () => {
    await api.clearAllNodes();
    await onRefresh();
    ui.notify('已清空全部节点', 'success');
  };

  const handleAddSub = async (e: FormEvent) => {
    e.preventDefault();
    if (subBusy || !subUrl.trim()) return;
    setSubBusy(true);
    try {
      const res = await api.addSubscription(subName.trim(), subUrl.trim());
      setSubName('');
      setSubUrl('');
      await onRefresh();
      if (res.added > 0) {
        ui.notify(`订阅已导入 ${res.added} 个节点`, 'success');
      } else {
        ui.notify(res.errors[0] || '订阅已添加，但未解析出节点', 'info');
      }
    } catch (err) {
      ui.notify(`添加订阅失败：${errorMessage(err)}`, 'error');
    } finally {
      setSubBusy(false);
    }
  };

  const handleRefreshSub = async (subId: string) => {
    if (refreshingSubId) return;
    setRefreshingSubId(subId);
    try {
      const res = await api.refreshSubscription(subId);
      await onRefresh();
      ui.notify(`订阅已刷新，当前 ${res.added} 个节点`, 'success');
    } catch (err) {
      ui.notify(`刷新订阅失败：${errorMessage(err)}`, 'error');
    } finally {
      setRefreshingSubId(null);
    }
  };

  if (section === 'subs') {
    return (
      <div className="view-scroll">
        <section className="card">
          <div className="card-head">
            <div>
              <h2>添加订阅链接</h2>
              <p className="card-sub">支持 V2Ray Base64、Clash YAML、sing-box JSON 订阅地址，刷新自动同步节点。</p>
            </div>
          </div>
          <form onSubmit={handleAddSub} style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <input
              className="input"
              style={{ width: 180 }}
              value={subName}
              onChange={(e) => setSubName(e.target.value)}
              placeholder="订阅备注名（可选）"
            />
            <input
              className="input"
              style={{ flex: 1, minWidth: 260 }}
              value={subUrl}
              onChange={(e) => setSubUrl(e.target.value)}
              placeholder="https://example.com/subscribe?token=..."
              spellCheck={false}
            />
            <button type="submit" className="btn btn-primary" disabled={subBusy || !subUrl.trim()}>
              {subBusy ? <span className="spinner spinner-xs" /> : <PlusIcon size={14} />}
              拉取并添加订阅
            </button>
          </form>
        </section>

        <section className="card">
          <div className="card-head">
            <div>
              <h2>已保存的订阅（{subscriptions.length}）</h2>
            </div>
          </div>
          {subscriptions.length === 0 ? (
            <div className="empty-state">还没有添加任何订阅。</div>
          ) : (
            subscriptions.map((sub) => (
              <div key={sub.id} className="sub-row">
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <strong>{sub.name}</strong>
                    <span className="chip chip-tiny">{sub.nodeCount} 节点</span>
                    <span style={{ fontSize: 11.5, color: 'var(--text-dim)' }}>
                      更新于 {formatRelative(sub.updatedAt)}
                    </span>
                  </div>
                  <div className="mono" style={{ fontSize: 11.5, color: 'var(--text-dim)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {sub.url}
                  </div>
                  {sub.lastError ? (
                    <div style={{ fontSize: 11.5, color: 'var(--red)', marginTop: 3 }}>
                      最近错误：{sub.lastError}
                    </div>
                  ) : null}
                </div>
                <div className="row-actions">
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={refreshingSubId === sub.id}
                    onClick={() => void handleRefreshSub(sub.id)}
                  >
                    {refreshingSubId === sub.id ? <span className="spinner spinner-xs" /> : <ReloadIcon size={13} />}
                    刷新
                  </button>
                  <ConfirmButton
                    className="btn btn-sm btn-danger-ghost"
                    confirmChildren="确认删除"
                    onConfirm={() => void api.deleteSubscription(sub.id, true).then(onRefresh)}
                  >
                    <TrashIcon size={13} />
                  </ConfirmButton>
                </div>
              </div>
            ))
          )}
        </section>
      </div>
    );
  }

  return (
    <div className="view-scroll">
      {/* Quick Manual Add */}
      <section className="card">
        <div className="card-head">
          <div>
            <h2>快速添加单个代理</h2>
            <p className="card-sub">
              不依赖 V2Ray 链接，直接填任意 SOCKS5 / HTTP / HTTPS 代理或本机端口（如 127.0.0.1:10808）。
            </p>
          </div>
          <div className="header-actions">
            <button type="button" className="btn btn-primary btn-sm" onClick={() => setImportOpen(true)}>
              <ImportIcon size={14} /> 万能批量导入
            </button>
          </div>
        </div>

        <form className="quick-add-grid" onSubmit={handleQuickAdd}>
          <label className="field">
            <span>备注名称</span>
            <input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="如：美国住宅 1" />
          </label>
          <label className="field">
            <span>协议</span>
            <select className="select" value={protocol} onChange={(e) => setProtocol(e.target.value as QuickProtocol)}>
              <option value="socks5">SOCKS5</option>
              <option value="http">HTTP</option>
              <option value="https">HTTPS</option>
            </select>
          </label>
          <label className="field">
            <span>服务器地址 / IP</span>
            <input className="input" value={host} onChange={(e) => setHost(e.target.value)} placeholder="127.0.0.1" spellCheck={false} />
          </label>
          <label className="field">
            <span>端口</span>
            <input className="input" value={port} onChange={(e) => setPort(e.target.value.replace(/[^\d]/g, ''))} placeholder="10808" maxLength={5} />
          </label>
          <label className="field">
            <span>账号（可选）</span>
            <input className="input" value={username} onChange={(e) => setUsername(e.target.value)} placeholder="可选" />
          </label>
          <label className="field">
            <span>密码（可选）</span>
            <input className="input" type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="可选" />
          </label>
          <button type="submit" className="btn btn-primary" disabled={quickBusy}>
            {quickBusy ? <span className="spinner spinner-xs" /> : <PlusIcon size={14} />}
            添加
          </button>
        </form>
      </section>

      {/* Node List Table */}
      <section className="card">
        <div className="card-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <h2>已导入节点（{nodes.length}）</h2>
            {nodes.length > 0 ? (
              <div className="seg-tabs">
                <button
                  type="button"
                  className={`seg-tab${groupMode === 'country' ? ' is-active' : ''}`}
                  style={{ height: 25, fontSize: 11.5 }}
                  onClick={() => setGroupMode('country')}
                >
                  按国家分组 ({countryGroups.length})
                </button>
                <button
                  type="button"
                  className={`seg-tab${groupMode === 'list' ? ' is-active' : ''}`}
                  style={{ height: 25, fontSize: 11.5 }}
                  onClick={() => setGroupMode('list')}
                >
                  全部节点列表
                </button>
              </div>
            ) : null}
            {nodes.length > 0 && groupMode === 'list' ? (
              <input
                className="input"
                style={{ width: 200, height: 28 }}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="筛选名称 / IP / 协议…"
              />
            ) : null}
          </div>
          <div className="header-actions">
            <button
              type="button"
              className={`btn btn-sm${sortByLatency ? ' btn-primary' : ''}`}
              disabled={nodes.length === 0}
              onClick={() => setSortByLatency((v) => !v)}
            >
              {sortByLatency ? '已按延迟排序' : '按延迟排序'}
            </button>
            {testingAll ? (
              <button
                type="button"
                className="btn btn-sm btn-danger-ghost"
                onClick={() => void handleCancelTestAll()}
              >
                <span className="spinner spinner-xs" />
                停止测速 ({testProgress ? `${testProgress.completed}/${testProgress.total}` : '…'})
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-sm"
                disabled={nodes.length === 0}
                onClick={() => void handleTestAll()}
              >
                <GaugeIcon size={13} /> 全部测速
              </button>
            )}
            <ConfirmButton
              className="btn btn-sm btn-danger-ghost"
              disabled={nodes.length === 0}
              confirmChildren="确认清空?"
              onConfirm={() => void handleClearAll()}
            >
              <TrashIcon size={13} /> 清空
            </ConfirmButton>
          </div>
        </div>

        {nodes.length === 0 ? (
          <div className="empty-state">
            <ServerIcon size={24} />
            <p style={{ marginTop: 8 }}>
              还没有节点。可用上方表单快速添加，或点击「万能批量导入」粘贴链接 / 订阅 / 配置文件。
            </p>
          </div>
        ) : groupMode === 'country' ? (
          <div className="country-cards-grid">
            {countryGroups.map((g) => (
              <div key={g.code} className="country-card">
                <div className="country-card-top">
                  <span className="country-card-name">
                    {g.flag} {g.name}
                  </span>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <span className="chip chip-tiny">{g.nodes.length} 节点</span>
                    {g.bestLatencyMs !== null ? (
                      <span className={`latency-pill tone-${latencyTone(g.bestLatencyMs)}`}>
                        {formatLatency(g.bestLatencyMs)}
                      </span>
                    ) : null}
                  </div>
                </div>
                <div className="country-card-fastest" title={g.fastestNode?.name}>
                  当前最快：{g.fastestNode?.name ?? '—'}
                </div>
                <div style={{ display: 'flex', gap: 6, marginTop: 2 }}>
                  <button
                    type="button"
                    className="btn btn-xs btn-primary"
                    onClick={() => void onOpenTabWithNode(makeCountryTargetId(g.code))}
                  >
                    <ZapIcon size={12} /> 新标签页 (自动最快)
                  </button>
                  <button
                    type="button"
                    className="btn btn-xs"
                    onClick={() => {
                      setQuery(g.code === 'OTHER' ? '' : g.name);
                      setGroupMode('list');
                    }}
                  >
                    查看节点
                  </button>
                </div>
              </div>
            ))}
          </div>
        ) : filteredNodes.length === 0 ? (
          <div className="empty-state">
            <ServerIcon size={24} />
            <p style={{ marginTop: 8 }}>没有匹配筛选条件的节点。</p>
          </div>
        ) : (
          <table className="data-table">
            <thead>
              <tr>
                <th>名称</th>
                <th>协议</th>
                <th>服务器</th>
                <th>本地映射</th>
                <th>延迟</th>
                <th>出口 IP / 地区</th>
                <th style={{ textAlign: 'right' }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {filteredNodes.map((node: ProxyNode) => {
                const c = nodeAccent(node.id);
                return (
                  <tr key={node.id}>
                    <td>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                        <span className="node-dot" style={{ background: c.color }} />
                        <strong title={node.name}>{truncate(node.name, 26)}</strong>
                      </div>
                    </td>
                    <td>
                      <span className="proto-tag">{PROTOCOL_LABELS[node.protocol]}</span>
                    </td>
                    <td className="mono" style={{ color: 'var(--text-soft)' }}>
                      {formatServer(node)}
                    </td>
                    <td className="mono" style={{ color: 'var(--text-dim)' }}>
                      127.0.0.1:{node.localPort}
                    </td>
                    <td>
                      {node.testError ? (
                        <span className="chip chip-tiny chip-bad" title={node.testError}>失败</span>
                      ) : (
                        <span className={`latency-pill tone-${latencyTone(node.latencyMs)}`}>
                          {formatLatency(node.latencyMs)}
                        </span>
                      )}
                    </td>
                    <td>
                      {node.exitIp ? (
                        <span>
                          <span className="mono">{node.exitIp}</span>
                          {node.exitLocation ? (
                            <span style={{ color: 'var(--text-dim)', marginLeft: 6 }}>{node.exitLocation}</span>
                          ) : null}
                        </span>
                      ) : (
                        <span style={{ color: 'var(--text-dim)' }}>—</span>
                      )}
                    </td>
                    <td>
                      <div className="row-actions">
                        <button
                          type="button"
                          className="btn btn-xs btn-primary"
                          onClick={() => void onOpenTabWithNode(node.id)}
                          title="使用此节点打开一个新的浏览器标签页"
                        >
                          <ZapIcon size={12} /> 新标签页
                        </button>
                        <button
                          type="button"
                          className="btn btn-xs"
                          disabled={testingId === node.id}
                          onClick={() => void handleTestOne(node.id)}
                          title="测速并查询出口 IP"
                        >
                          {testingId === node.id ? <span className="spinner spinner-xs" /> : <GaugeIcon size={12} />}
                        </button>
                        <button
                          type="button"
                          className="btn btn-xs btn-danger-ghost"
                          onClick={() => void handleDeleteNode(node.id)}
                          title="删除节点"
                        >
                          <TrashIcon size={12} />
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </section>

      {/* Universal Import Modal */}
      {importOpen ? (
        <Modal
          id="universal-import-modal"
          title="万能批量导入代理 / 配置文件"
          size="lg"
          onClose={() => setImportOpen(false)}
        >
          <p style={{ marginTop: 0, fontSize: 12.5, color: 'var(--text-soft)' }}>
            支持直接粘贴：<strong>订阅链接（https://...）</strong>、<strong>批量 ip:port[:user:pass]</strong>、
            <strong>Clash / Mihomo YAML</strong>、<strong>WireGuard .conf</strong>、
            <strong>V2Ray / sing-box 分享链接与 JSON</strong> 或 Base64 文本。
          </p>

          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, marginBottom: 10, flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span style={{ fontSize: 12, color: 'var(--text-dim)' }}>无协议前缀的 ip:port 默认作为：</span>
              <select
                className="select"
                style={{ height: 28 }}
                value={bareProtocol}
                onChange={(e) => setBareProtocol(e.target.value as 'socks' | 'http')}
              >
                <option value="socks">SOCKS5</option>
                <option value="http">HTTP</option>
              </select>
            </div>

            <label className="btn btn-sm" style={{ cursor: 'pointer' }}>
              <UploadIcon size={13} /> 从本地文件导入 (.conf / .yaml / .json / .txt)
              <input
                type="file"
                accept=".txt,.conf,.yaml,.yml,.json"
                style={{ display: 'none' }}
                onChange={(e) => void handlePickImportFile(e)}
              />
            </label>
          </div>

          <textarea
            className="textarea mono"
            rows={9}
            value={importText}
            onChange={(e) => setImportText(e.target.value)}
            placeholder={'粘贴订阅链接、代理列表、YAML、WireGuard .conf 或分享链接…\n例如：\nhttps://example.com/api/subscription?user=...\n203.0.113.10:1080:user:pass\nsocks5://127.0.0.1:10808#本地代理\nvless://...'}
            spellCheck={false}
          />

          {importResult && importResult.errors.length > 0 ? (
            <div className="inline-alert warn" style={{ flexDirection: 'column', alignItems: 'flex-start' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <AlertIcon size={14} />
                <strong>以下 {importResult.errors.length} 条未能识别：</strong>
              </div>
              {importResult.errors.slice(0, 5).map((err, i) => (
                <div key={i} className="mono" style={{ fontSize: 11.5 }}>{err}</div>
              ))}
            </div>
          ) : null}

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 14 }}>
            <button type="button" className="btn" onClick={() => setImportOpen(false)}>取消</button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={importBusy || !importText.trim()}
              onClick={() => void handleUniversalImport()}
            >
              {importBusy ? <span className="spinner spinner-xs" /> : <ImportIcon size={14} />}
              解析并导入
            </button>
          </div>
        </Modal>
      ) : null}
    </div>
  );
}
