/**
 * Netscape bookmark file (Chrome / Edge / Firefox "bookmarks.html") import & export.
 *
 * Import is deliberately tolerant: it walks `<A HREF="...">title</A>` anchors in any
 * nesting of `<DL>/<DT>/<H3>` folders, ignores `javascript:` / `data:` targets, and
 * de-duplicates by URL (first title wins). Export writes a Chrome-compatible file.
 */

export interface ParsedBookmark {
  title: string;
  url: string;
}

const MAX_BOOKMARKS = 5000;
const DANGEROUS_URL_RE = /^(javascript|data|file|vbscript):/i;

function decodeEntities(value: string): string {
  return value
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;/g, "'")
    .replace(/&#x27;/gi, "'")
    .replace(/&apos;/gi, "'")
    .replace(/&amp;/gi, '&')
    .replace(/&#(\d+);/g, (_m, code: string) => {
      const n = Number.parseInt(code, 10);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, code: string) => {
      const n = Number.parseInt(code, 16);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
    });
}

function stripTags(value: string): string {
  return decodeEntities(value.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

/** Parses a Netscape bookmark HTML file into a flat, de-duplicated list. */
export function parseBookmarksHtml(html: string): ParsedBookmark[] {
  const source = typeof html === 'string' ? html : '';
  if (!source) return [];

  const results: ParsedBookmark[] = [];
  const seen = new Set<string>();
  const anchorRe = /<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a\s*>/gi;

  let match: RegExpExecArray | null;
  while ((match = anchorRe.exec(source)) !== null) {
    const rawUrl = decodeEntities((match[1] ?? match[2] ?? match[3] ?? '').trim());
    if (!rawUrl || DANGEROUS_URL_RE.test(rawUrl)) continue;
    if (rawUrl.length > 4096) continue;
    let normalized = rawUrl;
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
      normalized = parsed.href;
    } catch {
      continue;
    }
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    const title = stripTags(match[4] ?? '') || normalized;
    results.push({ title: title.slice(0, 300), url: normalized });
    if (results.length >= MAX_BOOKMARKS) break;
  }

  return results;
}

function escapeHtml(value: string): string {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export interface SerializeBookmarkOptions {
  /** Folder name shown by Chrome when the file is imported. Defaults to "PrismX". */
  folderName?: string;
  /** Unix seconds used for ADD_DATE attributes. */
  now?: number;
}

/** Serializes bookmarks into a Chrome-importable Netscape bookmark file. */
export function serializeBookmarksHtml(
  items: Array<{ title: string; url: string; createdAt?: number }>,
  options: SerializeBookmarkOptions = {},
): string {
  const folder = options.folderName?.trim() || 'PrismX';
  const nowSec = Math.floor((options.now ?? Date.now()) / 1000);
  const lines = [
    '<!DOCTYPE NETSCAPE-Bookmark-file-1>',
    '<!-- This is an automatically generated file.',
    '     It will be read and overwritten.',
    '     DO NOT EDIT! -->',
    '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">',
    '<TITLE>Bookmarks</TITLE>',
    '<H1>Bookmarks</H1>',
    '<DL><p>',
    `    <DT><H3 ADD_DATE="${nowSec}" LAST_MODIFIED="${nowSec}">${escapeHtml(folder)}</H3>`,
    '    <DL><p>',
  ];

  for (const item of items) {
    const url = String(item.url || '').trim();
    if (!url || DANGEROUS_URL_RE.test(url)) continue;
    const added = Number.isFinite(item.createdAt) && Number(item.createdAt) > 0
      ? Math.floor(Number(item.createdAt) / 1000)
      : nowSec;
    lines.push(
      `        <DT><A HREF="${escapeHtml(url)}" ADD_DATE="${added}">${escapeHtml(
        item.title?.trim() || url,
      )}</A>`,
    );
  }

  lines.push('    </DL><p>', '</DL><p>', '');
  return lines.join('\n');
}
