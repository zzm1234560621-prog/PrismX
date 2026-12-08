import { buildSearchUrl } from './searchEngines';
import type { BrowserSettings } from './types';

function normalizeHttpUrl(candidate: string): string | null {
  const trimmed = (candidate || '').trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
  } catch {
    // Ignore non-URL strings.
  }
  return null;
}

function decodeHtmlAttr(raw: string): string {
  return raw
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
}

/**
 * Extracts a safe http(s) URL from browser drag-and-drop DataTransfer payloads.
 * Checks `text/uri-list` (ignoring `#` comment lines), then `text/plain`, then
 * `<a href="...">` fragments inside `text/html`. Rejects unsafe schemes.
 */
export function extractDroppedLinkUrl(
  uriList: string,
  plainText: string,
  html = '',
): string | null {
  if (typeof uriList === 'string' && uriList.trim()) {
    for (const rawLine of uriList.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const valid = normalizeHttpUrl(line);
      if (valid) return valid;
    }
  }

  if (typeof plainText === 'string' && plainText.trim()) {
    const valid = normalizeHttpUrl(plainText);
    if (valid) return valid;
  }

  if (typeof html === 'string' && html.trim()) {
    const hrefMatch = html.match(/href\s*=\s*(?:"([^"]+)"|'([^']+)')/i);
    const rawHref = hrefMatch?.[1] ?? hrefMatch?.[2] ?? '';
    if (rawHref) {
      const valid = normalizeHttpUrl(decodeHtmlAttr(rawHref));
      if (valid) return valid;
    }
  }

  return null;
}

export type DroppedTabTarget =
  | { kind: 'url'; url: string }
  | { kind: 'search'; query: string; url: string };

const UNSAFE_SCHEME_RE = /^(?:javascript|vbscript|data|file|about|chrome|edge):/i;
const BARE_DOMAIN_RE =
  /^(?:localhost(?::\d+)?(?:[/?#].*)?|[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+(?:[:/?#].*)?)$/i;

/**
 * Resolves a drag-and-drop DataTransfer payload onto the tab strip into either
 * a safe URL (`url`) or a search query URL (`search`) using the active search engine.
 */
export function resolveDroppedTabTarget(
  uriList: string,
  plainText: string,
  html = '',
  settings?: BrowserSettings,
): DroppedTabTarget | null {
  const linkUrl = extractDroppedLinkUrl(uriList, plainText, html);
  if (linkUrl) {
    return { kind: 'url', url: linkUrl };
  }

  const normalized = (plainText || '').replace(/\s+/g, ' ').trim();
  if (!normalized) return null;
  if (UNSAFE_SCHEME_RE.test(normalized)) return null;

  if (!/\s/.test(normalized) && BARE_DOMAIN_RE.test(normalized)) {
    const scheme = /^localhost(?::\d+)?(?:[/?#].*)?$/i.test(normalized) ? 'http://' : 'https://';
    const candidate = normalizeHttpUrl(`${scheme}${normalized}`);
    if (candidate) {
      return { kind: 'url', url: candidate };
    }
  }

  const query = normalized.slice(0, 500);
  return {
    kind: 'search',
    query,
    url: buildSearchUrl(query, settings),
  };
}
