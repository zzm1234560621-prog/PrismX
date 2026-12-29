import { useEffect, useMemo, useState } from 'react';
import type { ChangeEvent, FormEvent } from 'react';

import { detectNodeCountry, groupNodesByCountry, makeCountryTargetId } from '../../shared/countryGroups';
import { getNodeSecurityWarnings } from '../../shared/nodeSecurity';
import { computeSubscriptionUsageSummary } from '../../shared/subscriptionInfo';
import type { AppStateSnapshot, BatchTestProgress, ImportResult, ProxyNode } from '../../shared/types';
import { api } from '../lib/api';
import {
  errorMessage,
  formatBytes,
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
  CloseIcon,
  ExternalLinkIcon,
  GaugeIcon,
  ImportIcon,
  PlusIcon,
  ReloadIcon,
  ServerIcon,
  TrashIcon,
  UploadIcon,
  ZapIcon,
} from '../lib/Icons';
import { useI18n } from '../lib/i18n';
import { useUi } from '../lib/ui';
import { ConfirmButton } from './ConfirmButton';
import { Modal } from './Modal';

export interface NodesViewProps {
  snapshot: AppStateSnapshot;
  section?: 'nodes' | 'subs';
  onRefresh: () => Promise<void>;
  onOpenTabWithNode: (nodeId: string) => Promise<void>;
  onOpenUrl?: (url: string) => Promise<void>;
}

type QuickProtocol = 'socks5' | 'http' | 'https';

export default function NodesView({
  snapshot,
  section = 'nodes',
  onRefresh,
  onOpenTabWithNode,
  onOpenUrl,
}: NodesViewProps) {
  const ui = useUi();
  const { t, lang, countryName } = useI18n();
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
  const [selectedCountryCode, setSelectedCountryCode] = useState<string | null>(null);
  const [sortByLatency, setSortByLatency] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [testingSpeedId, setTestingSpeedId] = useState<string | null>(null);
  const [testingAll, setTestingAll] = useState(false);
  const [testProgress, setTestProgress] = useState<BatchTestProgress | null>(null);
  const countryGroups = useMemo(() => groupNodesByCountry(nodes), [nodes]);
  const securityWarningCount = useMemo(
    () => nodes.filter((n) => getNodeSecurityWarnings(n).length > 0).length,
    [nodes],
  );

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
  const [refreshingAll, setRefreshingAll] = useState(false);

  const filteredNodes = useMemo(() => {
    const q = query.trim().toLowerCase();
    let base = selectedCountryCode
      ? nodes.filter((n) => detectNodeCountry(n).code === selectedCountryCode)
      : nodes;
    if (q) {
      base = base.filter(
        (n) =>
          n.name.toLowerCase().includes(q) ||
          n.server.toLowerCase().includes(q) ||
          PROTOCOL_LABELS[n.protocol].toLowerCase().includes(q) ||
          (n.exitIp ?? '').toLowerCase().includes(q),
      );
    }
    if (!sortByLatency) return base;
    return [...base].sort((a, b) => {
      const la = typeof a.latencyMs === 'number' && a.latencyMs > 0 ? a.latencyMs : Number.MAX_SAFE_INTEGER;
      const lb = typeof b.latencyMs === 'number' && b.latencyMs > 0 ? b.latencyMs : Number.MAX_SAFE_INTEGER;
      return la - lb;
    });
  }, [nodes, query, sortByLatency, selectedCountryCode]);

  // In country view the search box filters country cards by country name/code
  // or by any node that belongs to the country.
  const filteredCountryGroups = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return countryGroups;
    return countryGroups.filter((g) => {
      if (
        g.code.toLowerCase().includes(q) ||
        g.name.toLowerCase().includes(q) ||
        g.flag.includes(q) ||
        countryName(g.code, g.name).toLowerCase().includes(q)
      ) {
        return true;
      }
      return g.nodes.some(
        (n) =>
          n.name.toLowerCase().includes(q) ||
          n.server.toLowerCase().includes(q) ||
          (n.exitIp ?? '').toLowerCase().includes(q),
      );
    });
  }, [countryGroups, countryName, query]);

  const selectedCountryGroup = useMemo(
    () => (selectedCountryCode ? countryGroups.find((g) => g.code === selectedCountryCode) : undefined),
    [countryGroups, selectedCountryCode],
  );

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
      ui.notify(
        t('请输入有效的主机地址和端口（1–65535）', 'Enter a valid host address and port (1–65535)'),
        'error',
      );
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
        ui.notify(
          t(`已添加节点「${res.added[0].name}」`, `Node "${res.added[0].name}" added`),
          'success',
        );
      } else {
        ui.notify(
          res.errors[0] || t('未能解析该代理配置', 'Could not parse this proxy configuration'),
          'error',
        );
      }
    } catch (err) {
      ui.notify(t(`添加失败：${errorMessage(err)}`, `Add failed: ${errorMessage(err)}`), 'error');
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
        ui.notify(
          t(`成功导入 ${res.added.length} 个节点`, `Successfully imported ${res.added.length} node(s)`),
          'success',
        );
        if (res.errors.length === 0) {
          setImportText('');
          setImportOpen(false);
        }
      }
    } catch (err) {
      ui.notify(t(`导入失败：${errorMessage(err)}`, `Import failed: ${errorMessage(err)}`), 'error');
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
      ui.notify(t(`测速失败：${errorMessage(err)}`, `Speed test failed: ${errorMessage(err)}`), 'error');
    } finally {
      setTestingId(null);
    }
  };

  const handleTestSpeed = async (nodeId: string) => {
    if (testingSpeedId) return;
    setTestingSpeedId(nodeId);
    try {
      const updated = await api.testNodeSpeed(nodeId);
      await onRefresh();
      if (updated && typeof updated.speedMbps === 'number' && updated.speedMbps > 0) {
        ui.notify(
          t(
            `${updated.name} 下载测速：${updated.speedMbps.toFixed(1)} MB/s`,
            `${updated.name} download speed: ${updated.speedMbps.toFixed(1)} MB/s`,
          ),
          'success',
        );
      } else {
        ui.notify(
          t('带宽测速失败或节点暂不可用', 'Download speed test failed or node unreachable'),
          'error',
        );
      }
    } catch (err) {
      ui.notify(t(`带宽测速失败：${errorMessage(err)}`, `Bandwidth test failed: ${errorMessage(err)}`), 'error');
    } finally {
      setTestingSpeedId(null);
    }
  };

  const handleTestAll = async () => {
    if (testingAll || nodes.length === 0) return;
    setTestingAll(true);
    setTestProgress({ running: true, completed: 0, total: nodes.length });
    try {
      await api.testAllNodes();
      await onRefresh();
      ui.notify(t('批量测速完成', 'Batch speed test complete'), 'success');
    } catch (err) {
      ui.notify(t(`批量测速失败：${errorMessage(err)}`, `Batch speed test failed: ${errorMessage(err)}`), 'error');
    } finally {
      setTestingAll(false);
    }
  };

  const handleCancelTestAll = async () => {
    await api.cancelTestAll();
    setTestingAll(false);
    ui.notify(t('已停止批量测速', 'Batch speed test stopped'), 'info');
  };

  const handleDeleteNode = async (nodeId: string) => {
    try {
      await api.deleteNode(nodeId);
      await onRefresh();
    } catch (err) {
      ui.notify(t(`删除节点失败：${errorMessage(err)}`, `Failed to delete node: ${errorMessage(err)}`), 'error');
    }
  };

  const handleClearAll = async () => {
    await api.clearAllNodes();
    await onRefresh();
    ui.notify(t('已清空全部节点', 'All nodes cleared'), 'success');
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
        ui.notify(
          t(`订阅已导入 ${res.added} 个节点`, `Subscription imported ${res.added} node(s)`),
          'success',
        );
      } else {
        ui.notify(
          res.errors[0] || t('订阅已添加，但未解析出节点', 'Subscription added, but no nodes were parsed'),
          'info',
        );
      }
    } catch (err) {
      ui.notify(t(`添加订阅失败：${errorMessage(err)}`, `Failed to add subscription: ${errorMessage(err)}`), 'error');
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
      ui.notify(
        t(`订阅已刷新，当前 ${res.added} 个节点`, `Subscription refreshed, ${res.added} node(s) now`),
        'success',
      );
    } catch (err) {
      ui.notify(t(`刷新订阅失败：${errorMessage(err)}`, `Failed to refresh subscription: ${errorMessage(err)}`), 'error');
    } finally {
      setRefreshingSubId(null);
    }
  };

  const handleRefreshAllSubs = async () => {
    if (refreshingAll || subscriptions.length === 0) return;
    setRefreshingAll(true);
    try {
      const notices = await api.refreshAllSubscriptions();
      await onRefresh();
      const added = notices.reduce((sum, notice) => sum + notice.added, 0);
      const removed = notices.reduce((sum, notice) => sum + notice.removed, 0);
      const failed = notices.filter((notice) => notice.error).length;
      const parts = [
        t(`已刷新 ${notices.length} 个订阅`, `Refreshed ${notices.length} subscription(s)`),
        t(`新增 ${added}`, `${added} added`),
        t(`移除 ${removed}`, `${removed} removed`),
      ];
      if (failed > 0) parts.push(t(`失败 ${failed}`, `${failed} failed`));
      ui.notify(parts.join(' · '), failed > 0 ? 'error' : 'success');
    } catch (err) {
      ui.notify(t(`刷新全部订阅失败：${errorMessage(err)}`, `Failed to refresh all subscriptions: ${errorMessage(err)}`), 'error');
    } finally {
      setRefreshingAll(false);
    }
  };

  if (section === 'subs') {
    const autoRefreshMinutes = snapshot.browserSettings?.subscriptionAutoRefreshMinutes ?? 0;
    const subSummaries = subscriptions.map((sub) => ({
      sub,
      usage: computeSubscriptionUsageSummary(sub.userInfo),
    }));
    const quotaEntries = subSummaries.filter((item) => item.usage.remainingBytes !== undefined);
    const totalRemainingBytes = quotaEntries.reduce((sum, item) => sum + (item.usage.remainingBytes ?? 0), 0);
    const totalQuotaBytes = subSummaries.reduce((sum, item) => sum + (item.usage.totalBytes ?? 0), 0);

    return (
      <div className="view-scroll">
        <section className="card">
          <div className="card-head">
            <div>
              <h2>{t('添加订阅链接', 'Add Subscription Link')}</h2>
              <p className="card-sub">
                {t(
                  '支持 V2Ray Base64、Clash YAML、sing-box JSON 订阅地址，自动读取 Clash 剩余流量与到期时间。',
                  'Supports V2Ray Base64, Clash YAML and sing-box JSON URLs, automatically reading Clash traffic quota and expiration.',
                )}
              </p>
            </div>
          </div>
          <form onSubmit={handleAddSub} style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <input
              className="input"
              style={{ width: 180 }}
              value={subName}
              onChange={(e) => setSubName(e.target.value)}
              placeholder={t('订阅备注名（可选）', 'Subscription name (optional)')}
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
              {t('拉取并添加订阅', 'Fetch & Add Subscription')}
            </button>
          </form>
        </section>

        <section className="card">
          <div className="card-head" style={{ flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <h2>{t(`已保存的订阅（${subscriptions.length}）`, `Saved Subscriptions (${subscriptions.length})`)}</h2>
              {quotaEntries.length > 0 ? (
                <span
                  className="chip chip-tiny"
                  title={
                    totalQuotaBytes > 0
                      ? t(`全部订阅总额度 ${formatBytes(totalQuotaBytes)}`, `Total quota ${formatBytes(totalQuotaBytes)}`)
                      : undefined
                  }
                >
                  {t(`总剩余 ${formatBytes(totalRemainingBytes)}`, `${formatBytes(totalRemainingBytes)} remaining`)}
                </span>
              ) : null}
            </div>
            <div className="header-actions">
              <select
                className="select"
                style={{ height: 28 }}
                value={String(autoRefreshMinutes)}
                title={t('定时自动刷新全部订阅', 'Automatically refresh all subscriptions')}
                onChange={(e) =>
                  void api
                    .updateBrowserSettings({ subscriptionAutoRefreshMinutes: Number(e.target.value) })
                    .then(onRefresh)
                }
              >
                <option value="0">{t('关闭自动刷新', 'Off')}</option>
                <option value="60">{t('每 1 小时', 'Every 1h')}</option>
                <option value="360">{t('每 6 小时', 'Every 6h')}</option>
                <option value="720">{t('每 12 小时', 'Every 12h')}</option>
                <option value="1440">{t('每 24 小时', 'Every 24h')}</option>
              </select>
              <button
                type="button"
                className="btn btn-sm"
                disabled={refreshingAll || subscriptions.length === 0}
                onClick={() => void handleRefreshAllSubs()}
              >
                {refreshingAll ? <span className="spinner spinner-xs" /> : <ReloadIcon size={13} />}
                {t('全部刷新', 'Refresh All')}
              </button>
            </div>
          </div>
          {subSummaries.length === 0 ? (
            <div className="empty-state">{t('还没有添加任何订阅。', 'No subscriptions added yet.')}</div>
          ) : (
            subSummaries.map(({ sub, usage }) => {
              const toneClass =
                usage.tone === 'danger' ? 'is-danger' : usage.tone === 'warn' ? 'is-warn' : '';
              const pctText =
                usage.usedPercent !== undefined
                  ? `${usage.usedPercent >= 10 ? usage.usedPercent.toFixed(0) : usage.usedPercent.toFixed(1)}%`
                  : null;
              const breakdownTooltip =
                usage.uploadBytes !== undefined && usage.downloadBytes !== undefined
                  ? t(
                      `上传 ↑ ${formatBytes(usage.uploadBytes)} · 下载 ↓ ${formatBytes(usage.downloadBytes)}`,
                      `Upload ↑ ${formatBytes(usage.uploadBytes)} · Download ↓ ${formatBytes(usage.downloadBytes)}`,
                    )
                  : undefined;

              return (
                <div key={sub.id} className="sub-card">
                  <div className="sub-card-head">
                    <div className="sub-card-title-row">
                      <strong className="sub-card-name">{sub.name}</strong>
                      <span className="chip chip-tiny">
                        {t(`${sub.nodeCount} 节点`, `${sub.nodeCount} node(s)`)}
                      </span>
                      {usage.expireStatus === 'expired' ? (
                        <span className="chip chip-tiny chip-danger">
                          {t(
                            `已过期${usage.expireDateText ? ` · ${usage.expireDateText}` : ''}`,
                            `Expired${usage.expireDateText ? ` · ${usage.expireDateText}` : ''}`,
                          )}
                        </span>
                      ) : usage.expireStatus === 'soon' ? (
                        <span className="chip chip-tiny chip-warn">
                          {t(
                            `剩 ${usage.daysLeft} 天到期 · ${usage.expireDateText}`,
                            `${usage.daysLeft}d left · ${usage.expireDateText}`,
                          )}
                        </span>
                      ) : usage.expireStatus === 'active' ? (
                        <span className="chip chip-tiny">
                          {t(
                            `到期 ${usage.expireDateText}（剩 ${usage.daysLeft} 天）`,
                            `Expires ${usage.expireDateText} (${usage.daysLeft}d)`,
                          )}
                        </span>
                      ) : usage.expireStatus === 'never' ? (
                        <span className="chip chip-tiny chip-ok">{t('长期有效', 'No expiry')}</span>
                      ) : null}
                      {usage.resetDays !== undefined ? (
                        <span className="chip chip-tiny">
                          {t(`${usage.resetDays} 天后重置`, `Resets in ${usage.resetDays}d`)}
                        </span>
                      ) : null}
                      <span className="sub-card-updated">
                        {t('更新于', 'Updated')} {formatRelative(sub.updatedAt, lang)}
                      </span>
                      {sub.lastDiff && sub.lastDiff.added > 0 ? (
                        <span className="chip chip-tiny chip-ok">
                          +{sub.lastDiff.added} {t('新增', 'added')}
                        </span>
                      ) : null}
                      {sub.lastDiff && sub.lastDiff.removed > 0 ? (
                        <span className="chip chip-tiny chip-warn">
                          -{sub.lastDiff.removed} {t('移除', 'removed')}
                        </span>
                      ) : null}
                    </div>
                    <div className="row-actions">
                      {sub.webPageUrl && onOpenUrl ? (
                        <button
                          type="button"
                          className="btn btn-sm"
                          title={sub.webPageUrl}
                          onClick={() => void onOpenUrl(sub.webPageUrl!)}
                        >
                          <ExternalLinkIcon size={13} />
                          {t('官网', 'Portal')}
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={refreshingSubId === sub.id}
                        onClick={() => void handleRefreshSub(sub.id)}
                      >
                        {refreshingSubId === sub.id ? <span className="spinner spinner-xs" /> : <ReloadIcon size={13} />}
                        {t('刷新', 'Refresh')}
                      </button>
                      <ConfirmButton
                        className="btn btn-sm btn-danger-ghost"
                        confirmChildren={t('确认删除', 'Confirm delete')}
                        onConfirm={() => void api.deleteSubscription(sub.id, true).then(onRefresh)}
                      >
                        <TrashIcon size={13} />
                      </ConfirmButton>
                    </div>
                  </div>

                  {usage.hasQuotaBar ? (
                    <div className="sub-usage" title={breakdownTooltip}>
                      <div className="sub-usage-meta">
                        <div className="sub-usage-primary">
                          {usage.exceededBytes !== undefined && usage.exceededBytes > 0 ? (
                            <span className="sub-remaining-val is-danger">
                              {t(`已超额 ${formatBytes(usage.exceededBytes)}`, `Exceeded by ${formatBytes(usage.exceededBytes)}`)}
                            </span>
                          ) : (
                            <span className={`sub-remaining-val ${toneClass}`}>
                              {t(`剩余 ${formatBytes(usage.remainingBytes)}`, `${formatBytes(usage.remainingBytes)} left`)}
                            </span>
                          )}
                          <span className="sub-usage-detail">
                            {t(
                              `已用 ${formatBytes(usage.usedBytes)} / ${formatBytes(usage.totalBytes)}`,
                              `Used ${formatBytes(usage.usedBytes)} / ${formatBytes(usage.totalBytes)}`,
                            )}
                          </span>
                          {usage.source === 'header' &&
                          usage.uploadBytes !== undefined &&
                          usage.downloadBytes !== undefined ? (
                            <span className="sub-usage-split">
                              ↑ {formatBytes(usage.uploadBytes)} · ↓ {formatBytes(usage.downloadBytes)}
                            </span>
                          ) : null}
                        </div>
                        {pctText ? (
                          <span className={`sub-usage-pct ${toneClass}`}>
                            {t(`已用 ${pctText}`, `${pctText} used`)}
                          </span>
                        ) : null}
                      </div>
                      <div className="sub-progress-track" aria-hidden="true">
                        <div
                          className={`sub-progress-fill ${toneClass}`}
                          style={{ width: `${usage.usedPercentClamped ?? 0}%` }}
                        />
                      </div>
                    </div>
                  ) : usage.unlimitedTraffic ? (
                    <div className="sub-usage" title={breakdownTooltip}>
                      <div className="sub-usage-meta">
                        <div className="sub-usage-primary">
                          <span className="sub-remaining-val">
                            {t('不限流量', 'Unlimited')}
                          </span>
                          <span className="sub-usage-detail">
                            {t(`已用 ${formatBytes(usage.usedBytes)}`, `Used ${formatBytes(usage.usedBytes)}`)}
                          </span>
                          {usage.uploadBytes !== undefined && usage.downloadBytes !== undefined ? (
                            <span className="sub-usage-split">
                              ↑ {formatBytes(usage.uploadBytes)} · ↓ {formatBytes(usage.downloadBytes)}
                            </span>
                          ) : null}
                        </div>
                      </div>
                    </div>
                  ) : usage.remainingBytes !== undefined ? (
                    <div className="sub-usage">
                      <div className="sub-usage-meta">
                        <div className="sub-usage-primary">
                          <span className={`sub-remaining-val ${toneClass}`}>
                            {t(`剩余 ${formatBytes(usage.remainingBytes)}`, `${formatBytes(usage.remainingBytes)} left`)}
                          </span>
                          {usage.source === 'remark' ? (
                            <span className="sub-usage-split">{t('来自节点信息', 'From node remark')}</span>
                          ) : null}
                        </div>
                      </div>
                    </div>
                  ) : !usage.hasAnyInfo ? (
                    <div className="sub-usage-empty">
                      {t(
                        '暂无流量用量信息（点击「刷新」读取，或该订阅未返回 Subscription-Userinfo 响应头）',
                        'No traffic quota info yet (click Refresh to sync, or provider omits Subscription-Userinfo header)',
                      )}
                    </div>
                  ) : null}

                  <div className="mono sub-card-url">{sub.url}</div>
                  {sub.lastError ? (
                    <div style={{ fontSize: 11.5, color: 'var(--red)', marginTop: 3 }}>
                      {t('最近错误：', 'Last error: ')}
                      {sub.lastError}
                    </div>
                  ) : null}
                </div>
              );
            })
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
            <h2>{t('快速添加单个代理', 'Quick-add a Single Proxy')}</h2>
            <p className="card-sub">
              {t(
                '不依赖 V2Ray 链接，直接填任意 SOCKS5 / HTTP / HTTPS 代理或本机端口（如 127.0.0.1:10808）。',
                'No V2Ray link needed — enter any SOCKS5 / HTTP / HTTPS proxy or local port (e.g. 127.0.0.1:10808).',
              )}
            </p>
          </div>
          <div className="header-actions">
            <button type="button" className="btn btn-primary btn-sm" onClick={() => setImportOpen(true)}>
              <ImportIcon size={14} /> {t('万能批量导入', 'Universal Import')}
            </button>
          </div>
        </div>

        <form className="quick-add-grid" onSubmit={handleQuickAdd}>
          <label className="field">
            <span>{t('备注名称', 'Name')}</span>
            <input
              className="input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t('如：美国住宅 1', 'e.g. US Residential 1')}
            />
          </label>
          <label className="field">
            <span>{t('协议', 'Protocol')}</span>
            <select className="select" value={protocol} onChange={(e) => setProtocol(e.target.value as QuickProtocol)}>
              <option value="socks5">SOCKS5</option>
              <option value="http">HTTP</option>
              <option value="https">HTTPS</option>
            </select>
          </label>
          <label className="field">
            <span>{t('服务器地址 / IP', 'Server Address / IP')}</span>
            <input className="input" value={host} onChange={(e) => setHost(e.target.value)} placeholder="127.0.0.1" spellCheck={false} />
          </label>
          <label className="field">
            <span>{t('端口', 'Port')}</span>
            <input className="input" value={port} onChange={(e) => setPort(e.target.value.replace(/[^\d]/g, ''))} placeholder="10808" maxLength={5} />
          </label>
          <label className="field">
            <span>{t('账号（可选）', 'Username (optional)')}</span>
            <input className="input" value={username} onChange={(e) => setUsername(e.target.value)} placeholder={t('可选', 'Optional')} />
          </label>
          <label className="field">
            <span>{t('密码（可选）', 'Password (optional)')}</span>
            <input className="input" type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder={t('可选', 'Optional')} />
          </label>
          <button type="submit" className="btn btn-primary" disabled={quickBusy}>
            {quickBusy ? <span className="spinner spinner-xs" /> : <PlusIcon size={14} />}
            {t('添加', 'Add')}
          </button>
        </form>
      </section>

      {/* Node List Table */}
      <section className="card">
        <div className="card-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <h2>{t(`已导入节点（${nodes.length}）`, `Imported Nodes (${nodes.length})`)}</h2>
            {securityWarningCount > 0 ? (
              <span
                className="chip chip-tiny chip-warn"
                title={t(
                  '检测到部分节点跳过 TLS 证书校验或使用明文传输，仅作安全风险提示，不影响正常连接使用',
                  'Some nodes skip TLS verification or use plaintext transport. Advisory only — connections remain enabled.',
                )}
              >
                <AlertIcon size={11} />{' '}
                {t(`${securityWarningCount} 个安全提示`, `${securityWarningCount} security notice(s)`)}
              </span>
            ) : null}
            {nodes.length > 0 ? (
              <div className="seg-tabs">
                <button
                  type="button"
                  className={`seg-tab${groupMode === 'country' ? ' is-active' : ''}`}
                  style={{ height: 25, fontSize: 11.5 }}
                  onClick={() => {
                    setGroupMode('country');
                    setSelectedCountryCode(null);
                  }}
                >
                  {t(`按国家分组 (${countryGroups.length})`, `By Country (${countryGroups.length})`)}
                </button>
                <button
                  type="button"
                  className={`seg-tab${groupMode === 'list' ? ' is-active' : ''}`}
                  style={{ height: 25, fontSize: 11.5 }}
                  onClick={() => setGroupMode('list')}
                >
                  {t('全部节点列表', 'All Nodes')}
                </button>
              </div>
            ) : null}
            {selectedCountryCode ? (
              <span className="chip chip-tiny chip-accent" style={{ gap: 6 }}>
                {t('国家筛选：', 'Country: ')}
                {selectedCountryGroup
                  ? `${selectedCountryGroup.flag} ${countryName(selectedCountryGroup.code, selectedCountryGroup.name)}`
                  : selectedCountryCode}
                <button
                  type="button"
                  title={t('清除国家筛选', 'Clear country filter')}
                  aria-label={t('清除国家筛选', 'Clear country filter')}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    padding: 0,
                    border: 0,
                    background: 'transparent',
                    color: 'inherit',
                    cursor: 'pointer',
                  }}
                  onClick={() => setSelectedCountryCode(null)}
                >
                  <CloseIcon size={11} />
                </button>
              </span>
            ) : null}
            {nodes.length > 0 ? (
              <input
                className="input"
                style={{ width: 200, height: 28 }}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={
                  groupMode === 'country'
                    ? t('筛选国家或节点…', 'Filter countries or nodes…')
                    : t('筛选名称 / IP / 协议…', 'Filter by name / IP / protocol…')
                }
              />
            ) : null}
          </div>
          <div className="header-actions">
            {groupMode === 'list' ? (
              <button
                type="button"
                className={`btn btn-sm${sortByLatency ? ' btn-primary' : ''}`}
                disabled={nodes.length === 0}
                onClick={() => setSortByLatency((v) => !v)}
              >
                {sortByLatency ? t('已按延迟排序', 'Sorted by Latency') : t('按延迟排序', 'Sort by Latency')}
              </button>
            ) : null}
            {testingAll ? (
              <button
                type="button"
                className="btn btn-sm btn-danger-ghost"
                onClick={() => void handleCancelTestAll()}
              >
                <span className="spinner spinner-xs" />
                {t('停止测速', 'Stop Test')} ({testProgress ? `${testProgress.completed}/${testProgress.total}` : '…'})
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-sm"
                disabled={nodes.length === 0}
                onClick={() => void handleTestAll()}
              >
                <GaugeIcon size={13} /> {t('全部测速', 'Test All')}
              </button>
            )}
            <ConfirmButton
              className="btn btn-sm btn-danger-ghost"
              disabled={nodes.length === 0}
              confirmChildren={t('确认清空?', 'Confirm clear?')}
              onConfirm={() => void handleClearAll()}
            >
              <TrashIcon size={13} /> {t('清空', 'Clear')}
            </ConfirmButton>
          </div>
        </div>

        {nodes.length === 0 ? (
          <div className="empty-state">
            <ServerIcon size={24} />
            <p style={{ marginTop: 8 }}>
              {t(
                '还没有节点。可用上方表单快速添加，或点击「万能批量导入」粘贴链接 / 订阅 / 配置文件。',
                'No nodes yet. Use the form above to add one quickly, or click "Universal Import" to paste links, subscriptions or config files.',
              )}
            </p>
          </div>
        ) : groupMode === 'country' ? (
          filteredCountryGroups.length === 0 ? (
            <div className="empty-state">
              <ServerIcon size={24} />
              <p style={{ marginTop: 8 }}>
                {t('没有匹配筛选条件的国家或节点。', 'No countries or nodes match the current filters.')}
              </p>
            </div>
          ) : (
            <div className="country-cards-grid">
              {filteredCountryGroups.map((g) => (
                <div key={g.code} className="country-card">
                  <div className="country-card-top">
                    <span className="country-card-name">
                      {g.flag} {countryName(g.code, g.name)}
                    </span>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <span className="chip chip-tiny">
                        {t(`${g.nodes.length} 节点`, `${g.nodes.length} node(s)`)}
                      </span>
                      {g.bestLatencyMs !== null ? (
                        <span className={`latency-pill tone-${latencyTone(g.bestLatencyMs)}`}>
                          {formatLatency(g.bestLatencyMs, lang)}
                        </span>
                      ) : null}
                    </div>
                  </div>
                  <div className="country-card-fastest" title={g.fastestNode?.name}>
                    {t('当前最快：', 'Fastest now: ')}
                    {g.fastestNode?.name ?? '—'}
                  </div>
                  <div style={{ display: 'flex', gap: 6, marginTop: 2 }}>
                    <button
                      type="button"
                      className="btn btn-xs btn-primary"
                      onClick={() => void onOpenTabWithNode(makeCountryTargetId(g.code))}
                    >
                      <ZapIcon size={12} /> {t('新标签页 (自动最快)', 'New Tab (Auto Fastest)')}
                    </button>
                    <button
                      type="button"
                      className="btn btn-xs"
                      onClick={() => {
                        setSelectedCountryCode(g.code);
                        setQuery('');
                        setGroupMode('list');
                      }}
                    >
                      {t('查看节点', 'View Nodes')}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )
        ) : filteredNodes.length === 0 ? (
          <div className="empty-state">
            <ServerIcon size={24} />
            <p style={{ marginTop: 8 }}>{t('没有匹配筛选条件的节点。', 'No nodes match the current filters.')}</p>
          </div>
        ) : (
          <table className="data-table">
            <thead>
              <tr>
                <th>{t('名称', 'Name')}</th>
                <th>{t('协议', 'Protocol')}</th>
                <th>{t('服务器', 'Server')}</th>
                <th>{t('本地映射', 'Local Mapping')}</th>
                <th>{t('延迟', 'Latency')}</th>
                <th>{t('带宽', 'Speed')}</th>
                <th>{t('出口 IP / 地区', 'Exit IP / Region')}</th>
                <th style={{ textAlign: 'right' }}>{t('操作', 'Actions')}</th>
              </tr>
            </thead>
            <tbody>
              {filteredNodes.map((node: ProxyNode) => {
                const c = nodeAccent(node.id);
                const warnings = getNodeSecurityWarnings(node);
                return (
                  <tr key={node.id}>
                    <td>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                        <span className="node-dot" style={{ background: c.color }} />
                        <strong title={node.name}>{truncate(node.name, 26)}</strong>
                        {warnings.includes('skip-tls-verify') ? (
                          <span
                            className="chip chip-tiny chip-warn"
                            title={t(
                              '此节点启用了跳过 TLS 证书校验（insecure），仅作安全提示，不影响连接',
                              'TLS certificate verification disabled (insecure). Advisory only — connection works normally.',
                            )}
                          >
                            ⚠ {t('跳过证书', 'Skip TLS')}
                          </span>
                        ) : null}
                        {warnings.includes('unencrypted-transport') ? (
                          <span
                            className="chip chip-tiny chip-warn"
                            title={t(
                              '此远程节点未使用 TLS 加密传输，仅作安全提示，不影响连接',
                              'Remote proxy uses plaintext transport without TLS. Advisory only — connection works normally.',
                            )}
                          >
                            ⚠ {t('未加密', 'Plaintext')}
                          </span>
                        ) : null}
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
                        <span className="chip chip-tiny chip-bad" title={node.testError}>
                          {t('失败', 'Failed')}
                        </span>
                      ) : (
                        <span className={`latency-pill tone-${latencyTone(node.latencyMs)}`}>
                          {formatLatency(node.latencyMs, lang)}
                        </span>
                      )}
                    </td>
                    <td className="mono" style={{ color: 'var(--text-soft)', whiteSpace: 'nowrap' }}>
                      {typeof node.speedMbps === 'number' && node.speedMbps > 0
                        ? `${node.speedMbps.toFixed(1)} MB/s`
                        : '—'}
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
                          title={t('使用此节点打开一个新的浏览器标签页', 'Open a new browser tab with this node')}
                        >
                          <ZapIcon size={12} /> {t('新标签页', 'New Tab')}
                        </button>
                        <button
                          type="button"
                          className="btn btn-xs"
                          disabled={testingId !== null}
                          onClick={() => void handleTestOne(node.id)}
                          title={t('测速并查询出口 IP', 'Test latency and look up exit IP')}
                        >
                          {testingId === node.id ? <span className="spinner spinner-xs" /> : <GaugeIcon size={12} />}
                        </button>
                        <button
                          type="button"
                          className="btn btn-xs"
                          disabled={testingSpeedId !== null}
                          onClick={() => void handleTestSpeed(node.id)}
                          title={t('测试真实下载带宽 (MB/s)', 'Test real download throughput (MB/s)')}
                        >
                          {testingSpeedId === node.id ? <span className="spinner spinner-xs" /> : t('带宽', 'Speed')}
                        </button>
                        <ConfirmButton
                          className="btn btn-xs btn-danger-ghost"
                          confirmChildren={t('确认?', 'Confirm?')}
                          title={t('删除节点', 'Delete node')}
                          onConfirm={() => handleDeleteNode(node.id)}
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
        )}
      </section>

      {/* Universal Import Modal */}
      {importOpen ? (
        <Modal
          id="universal-import-modal"
          title={t('万能批量导入代理 / 配置文件', 'Universal Proxy / Config Import')}
          size="lg"
          onClose={() => setImportOpen(false)}
        >
          <p style={{ marginTop: 0, fontSize: 12.5, color: 'var(--text-soft)' }}>
            {t('支持直接粘贴：', 'Paste any of the following: ')}
            <strong>{t('订阅链接（https://...）', 'subscription URL (https://...)')}</strong>、
            <strong>{t('批量 ip:port[:user:pass]', 'bulk ip:port[:user:pass]')}</strong>、
            <strong>Clash / Mihomo YAML</strong>、<strong>WireGuard .conf</strong>、
            <strong>{t('V2Ray / sing-box 分享链接与 JSON', 'V2Ray / sing-box share links and JSON')}</strong>
            {t(' 或 Base64 文本。', ' or Base64 text.')}
          </p>

          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, marginBottom: 10, flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span style={{ fontSize: 12, color: 'var(--text-dim)' }}>
                {t('无协议前缀的 ip:port 默认作为：', 'ip:port without a scheme defaults to:')}
              </span>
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
              <UploadIcon size={13} /> {t('从本地文件导入 (.conf / .yaml / .json / .txt)', 'Import from local file (.conf / .yaml / .json / .txt)')}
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
            placeholder={t(
              '粘贴订阅链接、代理列表、YAML、WireGuard .conf 或分享链接…\n例如：\nhttps://example.com/api/subscription?user=...\n203.0.113.10:1080:user:pass\nsocks5://127.0.0.1:10808#本地代理\nvless://...',
              'Paste a subscription URL, proxy list, YAML, WireGuard .conf or share links…\nExamples:\nhttps://example.com/api/subscription?user=...\n203.0.113.10:1080:user:pass\nsocks5://127.0.0.1:10808#local-proxy\nvless://...',
            )}
            spellCheck={false}
          />

          {importResult && importResult.errors.length > 0 ? (
            <div className="inline-alert warn" style={{ flexDirection: 'column', alignItems: 'flex-start' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <AlertIcon size={14} />
                <strong>
                  {t(`以下 ${importResult.errors.length} 条未能识别：`, `${importResult.errors.length} item(s) could not be recognized:`)}
                </strong>
              </div>
              {importResult.errors.slice(0, 5).map((err, i) => (
                <div key={i} className="mono" style={{ fontSize: 11.5 }}>{err}</div>
              ))}
            </div>
          ) : null}

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 14 }}>
            <button type="button" className="btn" onClick={() => setImportOpen(false)}>
              {t('取消', 'Cancel')}
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={importBusy || !importText.trim()}
              onClick={() => void handleUniversalImport()}
            >
              {importBusy ? <span className="spinner spinner-xs" /> : <ImportIcon size={14} />}
              {t('解析并导入', 'Parse & Import')}
            </button>
          </div>
        </Modal>
      ) : null}
    </div>
  );
}
