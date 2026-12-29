import type { SubscriptionUserInfo } from './types';

/**
 * Clash-compatible subscription metadata parsing & usage calculation.
 *
 * Implements the standard Clash / Clash Verge / Mihomo HTTP headers:
 * - `Subscription-Userinfo`: `upload=...; download=...; total=...; expire=...`
 * - `Content-Disposition`: `filename*=UTF-8''...` or `filename="..."`
 * - `Profile-Web-Page-Url`: provider dashboard URL (http/https only)
 * - `Profile-Update-Interval`: recommended refresh interval in hours
 *
 * Also supports graceful fallback extraction from provider info-node remarks
 * (e.g. `剩余流量：128.5 GB`, `套餐到期：2026-12-31`, `距离下次重置：12 天`)
 * when an upstream panel or subconverter omits the `Subscription-Userinfo` header.
 */

const UNIT_MULTIPLIERS: Record<string, number> = {
  b: 1,
  k: 1024,
  kb: 1024,
  kib: 1024,
  m: 1024 ** 2,
  mb: 1024 ** 2,
  mib: 1024 ** 2,
  g: 1024 ** 3,
  gb: 1024 ** 3,
  gib: 1024 ** 3,
  t: 1024 ** 4,
  tb: 1024 ** 4,
  tib: 1024 ** 4,
  p: 1024 ** 5,
  pb: 1024 ** 5,
  pib: 1024 ** 5,
};

const GENERIC_SUB_FILENAMES = new Set([
  'sub',
  'subscribe',
  'subscription',
  'clash',
  'config',
  'profile',
  'index',
  'download',
  'api',
]);

function parseNonNegativeNumber(raw: string): number | undefined {
  const cleaned = raw.trim();
  if (!cleaned) return undefined;
  const n = Number(cleaned);
  if (!Number.isFinite(n) || n < 0) return undefined;
  return Math.floor(n);
}

function normalizeExpireSeconds(raw: string): number | undefined {
  const cleaned = raw.trim();
  if (!cleaned) return undefined;
  const lower = cleaned.toLowerCase();
  if (lower === '0' || lower === 'null' || lower === 'none' || lower === 'never' || lower === 'unlimited') {
    return 0;
  }
  const numeric = Number(cleaned);
  if (Number.isFinite(numeric)) {
    if (numeric <= 0) return 0;
    // Some panels mistakenly emit millisecond epoch timestamps (> 1e12).
    return numeric > 1_000_000_000_000 ? Math.floor(numeric / 1000) : Math.floor(numeric);
  }
  const parsedDate = Date.parse(cleaned);
  if (Number.isFinite(parsedDate) && parsedDate > 0) {
    return Math.floor(parsedDate / 1000);
  }
  return undefined;
}

/**
 * Parse Clash `Subscription-Userinfo` header value.
 * Handles `;`, `,`, or whitespace separators, arbitrary key casing, scientific
 * notation floats, millisecond `expire`, and `expire=0` (never expires).
 */
export function parseSubscriptionUserInfoHeader(
  raw: string | null | undefined,
): SubscriptionUserInfo | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  let upload: number | undefined;
  let download: number | undefined;
  let usedAlias: number | undefined;
  let total: number | undefined;
  let expire: number | undefined;

  // Match `key=value` pairs tolerating `;`, `,`, and spaces around `=`.
  const pairRegex = /([a-zA-Z_]+)\s*=\s*([^;,\s]*)/g;
  let match: RegExpExecArray | null;
  while ((match = pairRegex.exec(trimmed)) !== null) {
    const key = match[1].toLowerCase();
    const val = match[2] ?? '';
    if (key === 'upload') {
      const parsed = parseNonNegativeNumber(val);
      if (parsed !== undefined) upload = parsed;
    } else if (key === 'download') {
      const parsed = parseNonNegativeNumber(val);
      if (parsed !== undefined) download = parsed;
    } else if (key === 'used') {
      const parsed = parseNonNegativeNumber(val);
      if (parsed !== undefined) usedAlias = parsed;
    } else if (key === 'total') {
      const parsed = parseNonNegativeNumber(val);
      if (parsed !== undefined) total = parsed;
    } else if (key === 'expire' || key === 'expired') {
      const parsed = normalizeExpireSeconds(val);
      if (parsed !== undefined) expire = parsed;
    }
  }

  if (upload === undefined && download === undefined && usedAlias !== undefined) {
    upload = 0;
    download = usedAlias;
  } else if (upload !== undefined && download === undefined) {
    download = 0;
  } else if (download !== undefined && upload === undefined) {
    upload = 0;
  }

  if (upload === undefined && download === undefined && total === undefined && expire === undefined) {
    return undefined;
  }

  const info: SubscriptionUserInfo = { source: 'header' };
  if (upload !== undefined) info.upload = upload;
  if (download !== undefined) info.download = download;
  if (total !== undefined) info.total = total;
  if (expire !== undefined) info.expire = expire;
  return info;
}

/**
 * Decode a subscription display name from HTTP `Content-Disposition` header
 * following Clash Verge / RFC 5987 conventions (`filename*=UTF-8''...` first,
 * then `filename="..."`).
 */
export function parseContentDispositionFilename(raw: string | null | undefined): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;

  let candidate: string | undefined;

  // 1. RFC 5987 extended parameter: filename*=UTF-8''%E6%9C%BA%E5%9C%BA
  const extMatch = /filename\*\s*=\s*(?:[^']*)'[^']*'([^;\r\n]+)/i.exec(raw);
  if (extMatch?.[1]) {
    candidate = extMatch[1].trim().replace(/^["']|["']$/g, '');
  }

  // 2. Standard filename="..." or filename=...
  if (!candidate) {
    const plainMatch = /filename\s*=\s*(?:"([^"]+)"|'([^']+)'|([^;\r\n]+))/i.exec(raw);
    candidate = (plainMatch?.[1] ?? plainMatch?.[2] ?? plainMatch?.[3] ?? '').trim();
  }

  if (!candidate) return undefined;

  // Many Chinese panels URL-encode even plain `filename=...` values.
  if (/%[0-9a-fA-F]{2}/.test(candidate)) {
    try {
      candidate = decodeURIComponent(candidate);
    } catch {
      // Keep raw string if malformed percent-encoding.
    }
  }

  // Strip common config extensions & sanitize control characters.
  const cleaned = candidate
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/\.(?:ya?ml|txt|json|conf|sub)$/i, '')
    .trim();

  if (!cleaned || GENERIC_SUB_FILENAMES.has(cleaned.toLowerCase())) {
    return undefined;
  }
  return cleaned;
}

/** Validate Clash `profile-web-page-url` header (strictly http/https). */
export function parseProfileWebPageUrl(raw: string | null | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}

/** Parse Clash `profile-update-interval` header (hours). */
export function parseProfileUpdateIntervalHours(raw: string | null | undefined): number | undefined {
  if (typeof raw !== 'string') return undefined;
  const n = Number(raw.trim());
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return Math.min(24 * 30, Math.round(n));
}

export interface SubscriptionResponseMetadata {
  userInfo?: SubscriptionUserInfo;
  suggestedName?: string;
  webPageUrl?: string;
  updateIntervalHours?: number;
}

/** Extract all Clash-standard metadata headers from a Fetch `Headers` or header map. */
export function extractSubscriptionHeaders(
  getHeader: (name: string) => string | null | undefined,
): SubscriptionResponseMetadata {
  const userInfo = parseSubscriptionUserInfoHeader(getHeader('subscription-userinfo'));
  const suggestedName = parseContentDispositionFilename(getHeader('content-disposition'));
  const webPageUrl = parseProfileWebPageUrl(getHeader('profile-web-page-url'));
  const updateIntervalHours = parseProfileUpdateIntervalHours(getHeader('profile-update-interval'));
  return {
    ...(userInfo ? { userInfo } : {}),
    ...(suggestedName ? { suggestedName } : {}),
    ...(webPageUrl ? { webPageUrl } : {}),
    ...(updateIntervalHours !== undefined ? { updateIntervalHours } : {}),
  };
}

function decodeBase64Utf8(normalized: string): string {
  const maybeBuffer = (globalThis as unknown as { Buffer?: typeof Buffer }).Buffer;
  if (maybeBuffer) {
    return maybeBuffer.from(normalized, 'base64').toString('utf8');
  }
  if (typeof atob === 'function') {
    const binary = atob(normalized);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  }
  return '';
}

function tryDecodeBase64SubscriptionPreview(rawBody: string): string {
  const trimmed = rawBody.trim();
  if (!trimmed || trimmed.includes('://') || /^proxies\s*:/m.test(trimmed) || trimmed.startsWith('{')) {
    return trimmed;
  }
  const compact = trimmed.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(compact) || compact.length < 16) {
    return trimmed;
  }
  try {
    const normalized = compact.replace(/-/g, '+').replace(/_/g, '/');
    const pad = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
    const decoded = decodeBase64Utf8(normalized + pad);
    if (decoded.includes('://') || /STATUS=|REMARKS=/i.test(decoded)) {
      return decoded;
    }
  } catch {
    // Ignore invalid base64
  }
  return trimmed;
}

/**
 * Fallback parser for Shadowrocket `STATUS=↑:1GB,↓:2GB,TOT:100GB💡Expires:2026-12-31`
 * lines and leading YAML/text `#` comment lines when HTTP headers are missing.
 */
export function extractUserInfoFromRawBody(rawBody: string): SubscriptionUserInfo | undefined {
  if (typeof rawBody !== 'string' || !rawBody.trim()) return undefined;
  const decoded = tryDecodeBase64SubscriptionPreview(rawBody);
  const headLines = decoded.split(/\r?\n/).slice(0, 16);

  for (const rawLine of headLines) {
    const line = rawLine.trim();
    if (!/^STATUS\s*=/i.test(line)) continue;
    const upMatch = /↑\s*[:：]?\s*(\d+(?:\.\d+)?)\s*([kmgtpe]?i?b|[kmgtpe])/i.exec(line);
    const downMatch = /↓\s*[:：]?\s*(\d+(?:\.\d+)?)\s*([kmgtpe]?i?b|[kmgtpe])/i.exec(line);
    const totalMatch = /(?:TOT|TOTAL)\s*[:：]?\s*(\d+(?:\.\d+)?)\s*([kmgtpe]?i?b|[kmgtpe])/i.exec(line);
    const expMatch = /Expires?\s*[:：]?\s*(20\d{2}[-/.]\d{1,2}[-/.]\d{1,2})/i.exec(line);

    const upload = upMatch ? parseTrafficBytesToken(upMatch[1], upMatch[2]) : undefined;
    const download = downMatch ? parseTrafficBytesToken(downMatch[1], downMatch[2]) : undefined;
    const total = totalMatch ? parseTrafficBytesToken(totalMatch[1], totalMatch[2]) : undefined;
    const expire = expMatch ? parseDateTokenToExpireSeconds(expMatch[1]) : undefined;

    if (upload !== undefined || download !== undefined || total !== undefined || expire !== undefined) {
      const info: SubscriptionUserInfo = { source: 'remark' };
      if (upload !== undefined || download !== undefined) {
        info.upload = upload ?? 0;
        info.download = download ?? 0;
      }
      if (total !== undefined) info.total = total;
      if (expire !== undefined) info.expire = expire;
      return info;
    }
  }

  const commentLines = headLines
    .map((line) => line.trim())
    .filter((line) => line.startsWith('#'))
    .map((line) => line.replace(/^#+\s*/, ''));
  if (commentLines.length > 0) {
    return extractUserInfoFromNodeRemarks(commentLines);
  }
  return undefined;
}

export interface ParsedCurlHttpResponse {
  body: string;
  headers: Record<string, string>;
}

/**
 * Split stdout produced by `curl -fsSLi` into lowercased HTTP response headers
 * and the response body. Handles multi-hop 3xx redirects, `100 Continue`, and
 * proxy `200 Connection established` preambles cleanly.
 */
export function parseCurlResponseWithHeaders(rawOutput: string): ParsedCurlHttpResponse {
  const headers: Record<string, string> = {};
  let rest = rawOutput;

  while (/^HTTP\/\d(?:\.\d)?\s+\d{3}/i.test(rest)) {
    const crlfSep = rest.indexOf('\r\n\r\n');
    const lfSep = rest.indexOf('\n\n');
    let sepIdx = -1;
    let sepLen = 0;

    if (crlfSep >= 0 && (lfSep < 0 || crlfSep < lfSep)) {
      sepIdx = crlfSep;
      sepLen = 4;
    } else if (lfSep >= 0) {
      sepIdx = lfSep;
      sepLen = 2;
    } else {
      break;
    }

    const headerBlock = rest.slice(0, sepIdx);
    const lines = headerBlock.split(/\r?\n/);
    for (let i = 1; i < lines.length; i += 1) {
      const line = lines[i];
      const colonIdx = line.indexOf(':');
      if (colonIdx <= 0) continue;
      const key = line.slice(0, colonIdx).trim().toLowerCase();
      const value = line.slice(colonIdx + 1).trim();
      if (key) {
        headers[key] = value;
      }
    }

    rest = rest.slice(sepIdx + sepLen);
  }

  return { body: rest, headers };
}

/** Convert a human traffic token like (`"128.5"`, `"GB"`) into bytes. */
export function parseTrafficBytesToken(valueText: string, unitText: string): number | undefined {
  const num = Number(valueText);
  if (!Number.isFinite(num) || num < 0) return undefined;
  const mult = UNIT_MULTIPLIERS[unitText.trim().toLowerCase()];
  if (!mult) return undefined;
  return Math.round(num * mult);
}

function parseDateTokenToExpireSeconds(dateText: string): number | undefined {
  const m = /(20\d{2})[-/.年](\d{1,2})[-/.月](\d{1,2})/.exec(dateText);
  if (!m) return undefined;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return undefined;
  const date = new Date(year, month - 1, day, 23, 59, 59);
  if (Number.isNaN(date.getTime())) return undefined;
  return Math.floor(date.getTime() / 1000);
}

/**
 * Fallback parser for airports that communicate quota/expiry via pseudo-node
 * remarks (e.g. `剩余流量：128.5 GB`, `套餐到期：2026-12-31`, `距离下次重置：12 天`)
 * instead of (or in addition to) HTTP `Subscription-Userinfo`.
 */
export function extractUserInfoFromNodeRemarks(
  nodeNames: readonly string[],
): SubscriptionUserInfo | undefined {
  let remainingBytes: number | undefined;
  let usedBytes: number | undefined;
  let totalBytes: number | undefined;
  let expire: number | undefined;
  let resetDays: number | undefined;

  const usedOverTotalRe =
    /(?:已用(?:流量)?|流量|traffic|usage)\s*[:：=]?\s*(\d+(?:\.\d+)?)\s*([kmgtpe]?i?b|[kmgtpe])\s*[/／]\s*(\d+(?:\.\d+)?)\s*([kmgtpe]?i?b|[kmgtpe])/i;
  const remainingRe =
    /(?:剩余流量|可用流量|剩余|余量|remaining(?:\s+traffic)?)\s*[:：=]?\s*(\d+(?:\.\d+)?)\s*([kmgtpe]?i?b|[kmgtpe])/i;
  const totalOnlyRe =
    /(?:总流量|套餐流量|总额度|total(?:\s+traffic)?)\s*[:：=]?\s*(\d+(?:\.\d+)?)\s*([kmgtpe]?i?b|[kmgtpe])/i;
  const expireDateRe =
    /(?:套餐到期|到期时间|过期时间|有效期至|到期|expire(?:d|s)?(?:\s*(?:date|time|at))?)\s*[:：=]?\s*(20\d{2}[-/.年]\d{1,2}[-/.月]\d{1,2}日?)/i;
  const expireNeverRe =
    /(?:套餐到期|到期时间|过期时间|到期|expire(?:d|s)?)\s*[:：=]?\s*(?:长期有效|永不过期|无限期|不限时|never|unlimited)/i;
  const resetDaysRe =
    /(?:距离下次重置(?:剩余)?|下次重置(?:剩余)?|重置剩余|流量重置|reset(?:\s+in)?)\s*[:：=]?\s*(\d{1,3})\s*(?:天|days?)/i;

  for (const rawName of nodeNames) {
    if (typeof rawName !== 'string' || !rawName.trim()) continue;
    const text = rawName.trim();

    if (usedBytes === undefined || totalBytes === undefined) {
      const mPair = usedOverTotalRe.exec(text);
      if (mPair) {
        const u = parseTrafficBytesToken(mPair[1], mPair[2]);
        const t = parseTrafficBytesToken(mPair[3], mPair[4]);
        if (u !== undefined && t !== undefined && t > 0) {
          usedBytes = u;
          totalBytes = t;
        }
      }
    }

    if (remainingBytes === undefined) {
      const mRem = remainingRe.exec(text);
      if (mRem) {
        const parsed = parseTrafficBytesToken(mRem[1], mRem[2]);
        if (parsed !== undefined) remainingBytes = parsed;
      }
    }

    if (totalBytes === undefined) {
      const mTot = totalOnlyRe.exec(text);
      if (mTot) {
        const parsed = parseTrafficBytesToken(mTot[1], mTot[2]);
        if (parsed !== undefined && parsed > 0) totalBytes = parsed;
      }
    }

    if (expire === undefined) {
      const mExp = expireDateRe.exec(text);
      if (mExp) {
        const parsed = parseDateTokenToExpireSeconds(mExp[1]);
        if (parsed !== undefined) expire = parsed;
      } else if (expireNeverRe.test(text)) {
        expire = 0;
      }
    }

    if (resetDays === undefined) {
      const mReset = resetDaysRe.exec(text);
      if (mReset) {
        const days = Number(mReset[1]);
        if (Number.isFinite(days) && days >= 0) resetDays = Math.floor(days);
      }
    }
  }

  if (
    remainingBytes === undefined &&
    usedBytes === undefined &&
    totalBytes === undefined &&
    expire === undefined &&
    resetDays === undefined
  ) {
    return undefined;
  }

  const info: SubscriptionUserInfo = { source: 'remark' };
  if (usedBytes !== undefined && totalBytes !== undefined) {
    info.upload = 0;
    info.download = usedBytes;
    info.total = totalBytes;
  } else if (totalBytes !== undefined && remainingBytes !== undefined) {
    info.upload = 0;
    info.download = Math.max(0, totalBytes - remainingBytes);
    info.total = totalBytes;
  } else {
    if (remainingBytes !== undefined) info.remainingBytes = remainingBytes;
    if (totalBytes !== undefined) info.total = totalBytes;
  }
  if (expire !== undefined) info.expire = expire;
  if (resetDays !== undefined) info.resetDays = resetDays;
  return info;
}

/**
 * Merge authoritative Clash HTTP header metadata with supplementary remark info.
 * Header byte counters always win; remarks only supply missing fields such as
 * `resetDays` or an `expire` date omitted from the header.
 */
export function mergeSubscriptionUserInfo(
  primary?: SubscriptionUserInfo,
  fallback?: SubscriptionUserInfo,
): SubscriptionUserInfo | undefined {
  if (!primary && !fallback) return undefined;
  if (!primary) return fallback;
  if (!fallback) return primary;

  const merged: SubscriptionUserInfo = { ...primary, source: primary.source ?? fallback.source };
  if (merged.resetDays === undefined && fallback.resetDays !== undefined) {
    merged.resetDays = fallback.resetDays;
  }
  if (merged.expire === undefined && fallback.expire !== undefined) {
    merged.expire = fallback.expire;
  }
  if (
    merged.total === undefined &&
    merged.upload === undefined &&
    merged.download === undefined &&
    merged.remainingBytes === undefined
  ) {
    if (fallback.total !== undefined) merged.total = fallback.total;
    if (fallback.upload !== undefined) merged.upload = fallback.upload;
    if (fallback.download !== undefined) merged.download = fallback.download;
    if (fallback.remainingBytes !== undefined) merged.remainingBytes = fallback.remainingBytes;
  }
  return merged;
}

export interface SubscriptionUsageSummary {
  hasAnyInfo: boolean;
  hasTraffic: boolean;
  hasQuotaBar: boolean;
  unlimitedTraffic: boolean;
  uploadBytes?: number;
  downloadBytes?: number;
  usedBytes?: number;
  totalBytes?: number;
  remainingBytes?: number;
  exceededBytes?: number;
  /** Clamped 0..100 fill percentage for the usage bar. */
  usedPercentClamped?: number;
  /** Exact percentage (can exceed 100 when over quota). */
  usedPercent?: number;
  tone: 'normal' | 'warn' | 'danger';
  expireStatus: 'none' | 'never' | 'active' | 'soon' | 'expired';
  expireDateText?: string;
  daysLeft?: number;
  resetDays?: number;
  source?: 'header' | 'remark';
}

function formatIsoDateLocal(timestampMs: number): string {
  const date = new Date(timestampMs);
  if (Number.isNaN(date.getTime())) return '';
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Compute UI-ready remaining quota, percentage, progress bar tone, and
 * expiration status for a subscription card.
 */
export function computeSubscriptionUsageSummary(
  userInfo: SubscriptionUserInfo | undefined,
  nowMs = Date.now(),
): SubscriptionUsageSummary {
  if (!userInfo) {
    return {
      hasAnyInfo: false,
      hasTraffic: false,
      hasQuotaBar: false,
      unlimitedTraffic: false,
      tone: 'normal',
      expireStatus: 'none',
    };
  }

  const uploadBytes =
    typeof userInfo.upload === 'number' && Number.isFinite(userInfo.upload) && userInfo.upload >= 0
      ? userInfo.upload
      : undefined;
  const downloadBytes =
    typeof userInfo.download === 'number' && Number.isFinite(userInfo.download) && userInfo.download >= 0
      ? userInfo.download
      : undefined;
  const rawTotal =
    typeof userInfo.total === 'number' && Number.isFinite(userInfo.total) && userInfo.total >= 0
      ? userInfo.total
      : undefined;
  const totalBytes = rawTotal !== undefined && rawTotal > 0 ? rawTotal : undefined;

  const hasUploadDownload = uploadBytes !== undefined || downloadBytes !== undefined;
  const usedBytes = hasUploadDownload ? (uploadBytes ?? 0) + (downloadBytes ?? 0) : undefined;

  let remainingBytes: number | undefined;
  let exceededBytes: number | undefined;
  let usedPercent: number | undefined;
  let usedPercentClamped: number | undefined;

  if (totalBytes !== undefined && usedBytes !== undefined) {
    if (usedBytes > totalBytes) {
      remainingBytes = 0;
      exceededBytes = usedBytes - totalBytes;
    } else {
      remainingBytes = totalBytes - usedBytes;
    }
    usedPercent = (usedBytes / totalBytes) * 100;
    usedPercentClamped = Math.min(100, Math.max(0, usedPercent));
  } else if (
    typeof userInfo.remainingBytes === 'number' &&
    Number.isFinite(userInfo.remainingBytes) &&
    userInfo.remainingBytes >= 0
  ) {
    remainingBytes = userInfo.remainingBytes;
  }

  const unlimitedTraffic = rawTotal === 0 && usedBytes !== undefined;
  const hasQuotaBar = totalBytes !== undefined && usedBytes !== undefined;
  const hasTraffic = hasQuotaBar || unlimitedTraffic || remainingBytes !== undefined || usedBytes !== undefined;

  let expireStatus: SubscriptionUsageSummary['expireStatus'] = 'none';
  let expireDateText: string | undefined;
  let daysLeft: number | undefined;

  if (typeof userInfo.expire === 'number' && Number.isFinite(userInfo.expire)) {
    if (userInfo.expire === 0) {
      expireStatus = 'never';
    } else if (userInfo.expire > 0) {
      const expireMs = userInfo.expire * 1000;
      expireDateText = formatIsoDateLocal(expireMs);
      const diffMs = expireMs - nowMs;
      if (diffMs <= 0) {
        expireStatus = 'expired';
        daysLeft = Math.floor(diffMs / 86_400_000);
      } else {
        daysLeft = Math.ceil(diffMs / 86_400_000);
        expireStatus = daysLeft <= 7 ? 'soon' : 'active';
      }
    }
  }

  let tone: SubscriptionUsageSummary['tone'] = 'normal';
  if (
    expireStatus === 'expired' ||
    (exceededBytes !== undefined && exceededBytes > 0) ||
    (usedPercent !== undefined && usedPercent >= 90)
  ) {
    tone = 'danger';
  } else if (expireStatus === 'soon' || (usedPercent !== undefined && usedPercent >= 75)) {
    tone = 'warn';
  }

  const resetDays =
    typeof userInfo.resetDays === 'number' && Number.isFinite(userInfo.resetDays) && userInfo.resetDays >= 0
      ? Math.floor(userInfo.resetDays)
      : undefined;

  const hasAnyInfo = hasTraffic || expireStatus !== 'none' || resetDays !== undefined;

  return {
    hasAnyInfo,
    hasTraffic,
    hasQuotaBar,
    unlimitedTraffic,
    uploadBytes,
    downloadBytes,
    usedBytes,
    totalBytes,
    remainingBytes,
    exceededBytes,
    usedPercentClamped,
    usedPercent,
    tone,
    expireStatus,
    expireDateText,
    daysLeft,
    resetDays,
    source: userInfo.source,
  };
}
