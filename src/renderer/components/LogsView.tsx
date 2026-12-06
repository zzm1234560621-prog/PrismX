import { useEffect, useMemo, useRef, useState } from 'react';

import type { LogEntry } from '../../shared/types';
import { copyText } from '../lib/clipboard';
import { formatClock } from '../lib/format';
import { useI18n } from '../lib/i18n';
import { CopyIcon, TrashIcon } from '../lib/Icons';
import { useUi } from '../lib/ui';

export interface LogsViewProps {
  logs: LogEntry[];
  singboxVersion?: string;
  onClearLogs: () => Promise<void>;
  embedded?: boolean;
}

type SourceFilter = 'all' | 'browser-core' | 'tun-core' | 'app';

export default function LogsView({ logs, singboxVersion, onClearLogs, embedded }: LogsViewProps) {
  const ui = useUi();
  const { t } = useI18n();
  const [source, setSource] = useState<SourceFilter>('all');
  const [query, setQuery] = useState('');
  const [autoScroll, setAutoScroll] = useState(true);
  const boxRef = useRef<HTMLDivElement | null>(null);

  const sourceLabel = (value: LogEntry['source']): string =>
    value === 'browser-core'
      ? t('浏览器内核', 'Browser Core')
      : value === 'tun-core'
        ? t('TUN 分流', 'TUN Routing')
        : t('应用', 'App');

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return logs.filter((item) => {
      if (source !== 'all' && item.source !== source) return false;
      if (q && !item.message.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [logs, query, source]);

  useEffect(() => {
    if (!autoScroll || !boxRef.current) return;
    boxRef.current.scrollTop = boxRef.current.scrollHeight;
  }, [autoScroll, filtered.length]);

  const handleCopy = async () => {
    const text = filtered
      .map((l) => `[${formatClock(l.timestamp)}] [${sourceLabel(l.source)}] ${l.message}`)
      .join('\n');
    await copyText(text);
    ui.notify(t('日志已复制到剪贴板', 'Logs copied to clipboard'), 'success');
  };

  return (
    <section className="card" style={embedded ? undefined : { margin: 20 }}>
      <div className="card-head">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <h2>{t(`实时运行日志（${filtered.length}）`, `Live Runtime Logs (${filtered.length})`)}</h2>
          {singboxVersion ? <span className="chip chip-tiny">sing-box {singboxVersion}</span> : null}
        </div>
        <div className="header-actions">
          <div className="seg-tabs">
            {(['all', 'browser-core', 'tun-core', 'app'] as SourceFilter[]).map((s) => (
              <button
                key={s}
                type="button"
                className={`seg-tab${source === s ? ' is-active' : ''}`}
                style={{ height: 24, padding: '0 8px', fontSize: 11.5 }}
                onClick={() => setSource(s)}
              >
                {s === 'all' ? t('全部', 'All') : sourceLabel(s)}
              </button>
            ))}
          </div>
          <input
            className="input"
            style={{ width: 170, height: 28 }}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('过滤日志关键词…', 'Filter logs…')}
          />
          <label className="toggle-switch" style={{ fontSize: 12 }}>
            <input type="checkbox" checked={autoScroll} onChange={(e) => setAutoScroll(e.target.checked)} />
            <span>{t('自动滚动', 'Auto-scroll')}</span>
          </label>
          <button type="button" className="btn btn-sm" onClick={() => void handleCopy()}>
            <CopyIcon size={13} /> {t('复制', 'Copy')}
          </button>
          <button type="button" className="btn btn-sm btn-danger-ghost" onClick={() => void onClearLogs()}>
            <TrashIcon size={13} /> {t('清空', 'Clear')}
          </button>
        </div>
      </div>

      <div className="log-box" ref={boxRef}>
        {filtered.length === 0 ? (
          <div style={{ color: 'var(--text-dim)', padding: '16px 6px' }}>
            {t('暂无日志输出。', 'No log output yet.')}
          </div>
        ) : (
          filtered.map((entry) => (
            <div key={entry.id} className={`log-line lvl-${entry.level}`}>
              <span className="log-time">{formatClock(entry.timestamp)}</span>
              <span className="log-src">[{sourceLabel(entry.source)}]</span>
              <span className="log-msg">{entry.message}</span>
            </div>
          ))
        )}
      </div>
    </section>
  );
}
