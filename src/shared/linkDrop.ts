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
