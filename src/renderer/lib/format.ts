import type { ProxyNode, ProxyProtocol, UiLanguage } from '../../shared/types';
import { COUNTRY_PREFIX, extractCountryCode, formatTargetLabel, getCountryInfoByCode, resolveTargetNode } from '../../shared/countryGroups';
import { BLOCK_NODE_ID, DIRECT_NODE_ID } from './api';
import { COUNTRY_EN_NAMES } from './i18n';

/** Human readable protocol label for pills and menus. */
export const PROTOCOL_LABELS: Record<ProxyProtocol, string> = {
  vmess: 'VMess',
  vless: 'VLESS',
  trojan: 'Trojan',
  shadowsocks: 'SS',
  socks: 'SOCKS5',
  http: 'HTTP',
  hysteria2: 'Hy2',
  wireguard: 'WG',
};

/** Palette of hues used to color-code nodes. Kept in one place so tabs, badges and lists agree. */
const NODE_HUES = [212, 268, 188, 152, 30, 338, 174, 118, 288, 48, 250, 8, 200, 328];
const DIRECT_HUE = 210;

function hashString(value: string): number {
  let hash = 5381;
  for (let i = 0; i < value.length; i += 1) {
    hash = ((hash << 5) + hash + value.charCodeAt(i)) >>> 0;
  }
  return hash;
}

export interface Accent {
  /** Solid color for dots and text. */
  color: string;
  /** Translucent fill for pills. */
  background: string;
  /** Translucent border for pills. */
  border: string;
}

function isDarkTheme(): boolean {
  return typeof document !== 'undefined' && document.documentElement?.dataset?.theme === 'dark';
}

function accentFromHue(hue: number, saturation = 82, lightness = isDarkTheme() ? 70 : 36): Accent {
  return {
    color: `hsl(${hue} ${saturation}% ${lightness}%)`,
    background: `hsla(${hue}, ${saturation}%, 50%, ${isDarkTheme() ? 0.16 : 0.13})`,
    border: `hsla(${hue}, ${saturation}%, 48%, ${isDarkTheme() ? 0.34 : 0.28})`,
  };
}

/** Stable, per-node color: the same nodeId always gets the same hue everywhere in the UI. */
export function nodeAccent(nodeId: string | undefined | null): Accent {
  if (!nodeId || nodeId === DIRECT_NODE_ID) {
    return {
      color: isDarkTheme() ? 'hsl(210 18% 72%)' : 'hsl(215 16% 36%)',
      background: 'rgba(148, 163, 184, 0.15)',
      border: 'rgba(148, 163, 184, 0.34)',
    };
  }
  if (nodeId === BLOCK_NODE_ID) {
    return accentFromHue(2, 82);
  }
  const hue = NODE_HUES[hashString(nodeId) % NODE_HUES.length] ?? 212;
  return accentFromHue(hue);
}

export function findNode(nodes: ProxyNode[], nodeId: string | undefined | null): ProxyNode | undefined {
  return resolveTargetNode(nodes, nodeId);
}

/** Display name for any outbound id: node name, country auto-fastest, `直连`/`Direct` or `拦截`/`Block`. */
export function outboundLabel(
  nodes: ProxyNode[],
  nodeId: string | undefined | null,
  lang: UiLanguage = 'zh-CN'
): string {
  if (lang !== 'en-US') {
    return formatTargetLabel(nodes, nodeId);
  }
  if (!nodeId || nodeId === DIRECT_NODE_ID) return 'Direct';
  if (nodeId === BLOCK_NODE_ID) return 'Block';
  const code = extractCountryCode(nodeId);
  if (code) {
    const info = getCountryInfoByCode(code);
    const enName = COUNTRY_EN_NAMES[info.code] ?? info.name;
    const fast = resolveTargetNode(nodes, `${COUNTRY_PREFIX}${code}`);
    return fast ? `${enName} (Auto Fastest -> ${fast.name})` : `${enName} (Auto Fastest)`;
  }
  return resolveTargetNode(nodes, nodeId)?.name ?? 'Missing Node';
}

export function matchTypeLabel(
  matchType: 'process_name' | 'process_path',
  lang: UiLanguage = 'zh-CN'
): string {
  if (lang === 'en-US') {
    return matchType === 'process_path' ? 'Full Path' : 'Process Name';
  }
  return matchType === 'process_path' ? '完整路径' : '进程名';
}

/** Trim a node name for tight spaces (tab badges, drawer list). */
export function truncate(value: string, max: number): string {
  const text = (value ?? '').trim();
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(1, max - 1))}…`;
}

export function formatServer(node: Pick<ProxyNode, 'server' | 'port'>): string {
  return `${node.server}:${node.port}`;
}

export type LatencyTone = 'fast' | 'ok' | 'slow' | 'unknown';

export function latencyTone(latencyMs: number | null | undefined): LatencyTone {
  if (typeof latencyMs !== 'number' || !Number.isFinite(latencyMs) || latencyMs <= 0) return 'unknown';
  if (latencyMs < 300) return 'fast';
  if (latencyMs < 800) return 'ok';
  return 'slow';
}

export function formatLatency(
  latencyMs: number | null | undefined,
  lang: UiLanguage = 'zh-CN'
): string {
  if (typeof latencyMs !== 'number' || !Number.isFinite(latencyMs) || latencyMs <= 0) {
    return lang === 'en-US' ? 'Untested' : '未测';
  }
  if (latencyMs >= 1000) return `${(latencyMs / 1000).toFixed(2)} s`;
  return `${Math.round(latencyMs)} ms`;
}

/** `刚刚` / `3 分钟前` / `2 小时前` / `4 天前`; em dash for unknown. */
export function formatRelative(
  timestamp: number | null | undefined,
  lang: UiLanguage = 'zh-CN'
): string {
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp) || timestamp <= 0) return '—';
  const diff = Date.now() - timestamp;
  if (diff < 45_000) return lang === 'en-US' ? 'Just now' : '刚刚';
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 60) return lang === 'en-US' ? `${Math.max(1, minutes)}m ago` : `${Math.max(1, minutes)} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return lang === 'en-US' ? `${hours}h ago` : `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 30) return lang === 'en-US' ? `${days}d ago` : `${days} 天前`;
  const months = Math.floor(days / 30);
  if (months < 12) return lang === 'en-US' ? `${months}mo ago` : `${months} 个月前`;
  const years = Math.floor(months / 12);
  return lang === 'en-US' ? `${years}y ago` : `${years} 年前`;
}

/** Short clock label for log lines. */
export function formatClock(timestamp: string): string {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return '--:--:--';
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function errorMessage(error: unknown): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : (() => {
            try {
              return JSON.stringify(error);
            } catch {
              return String(error);
            }
          })();
  // Electron wraps IPC rejections as
  // `Error invoking remote method 'x': Error: <real message>` — surface only the
  // real message so user-facing toasts stay readable.
  return raw
    .replace(/^Error invoking remote method '[^']*':\s*/, '')
    .replace(/^Error:\s*/, '')
    .trim();
}

/** An exit-IP summary line such as `1.2.3.4 · 日本 / 东京`. */
export function formatExit(node: ProxyNode | undefined): string | null {
  if (!node?.exitIp) return null;
  return node.exitLocation ? `${node.exitIp} · ${node.exitLocation}` : node.exitIp;
}

export function formatBytes(bytes: number | null | undefined): string {
  const n = typeof bytes === 'number' && Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  if (n < 1024) return `${Math.round(n)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let val = n / 1024;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val >= 100 ? val.toFixed(0) : val >= 10 ? val.toFixed(1) : val.toFixed(2)} ${units[idx]}`;
}

export function formatSpeed(bps: number | null | undefined): string {
  const n = typeof bps === 'number' && Number.isFinite(bps) && bps > 0 ? bps : 0;
  if (n < 1024) return `${Math.round(n)} B/s`;
  return `${formatBytes(n)}/s`;
}
