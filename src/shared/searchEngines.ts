import type { BrowserSettings, SearchEngineId } from './types';

export interface SearchEnginePreset {
  id: SearchEngineId;
  name: string;
  label: string;
  searchUrl: string;
  homeUrl: string;
}

export const SEARCH_ENGINE_PRESETS: Record<SearchEngineId, SearchEnginePreset> = {
  bing: {
    id: 'bing',
    name: 'Bing',
    label: 'Bing（必应）',
    searchUrl: 'https://www.bing.com/search?q=%s',
    homeUrl: 'https://www.bing.com/',
  },
  google: {
    id: 'google',
    name: 'Google',
    label: 'Google（Chrome 默认）',
    searchUrl: 'https://www.google.com/search?q=%s',
    homeUrl: 'https://www.google.com/',
  },
  duckduckgo: {
    id: 'duckduckgo',
    name: 'DuckDuckGo',
    label: 'DuckDuckGo',
    searchUrl: 'https://duckduckgo.com/?q=%s',
    homeUrl: 'https://duckduckgo.com/',
  },
  baidu: {
    id: 'baidu',
    name: '百度',
    label: '百度',
    searchUrl: 'https://www.baidu.com/s?wd=%s',
    homeUrl: 'https://www.baidu.com/',
  },
  custom: {
    id: 'custom',
    name: '自定义',
    label: '自定义搜索引擎',
    searchUrl: 'https://www.google.com/search?q=%s',
    homeUrl: 'https://www.google.com/',
  },
};

export function isValidSearchEngineId(value: unknown): value is SearchEngineId {
  return (
    value === 'bing' ||
    value === 'google' ||
    value === 'duckduckgo' ||
    value === 'baidu' ||
    value === 'custom'
  );
}

function isSafeHttpTemplate(raw: string | undefined): raw is string {
  if (!raw) return false;
  const trimmed = raw.trim();
  return /^https?:\/\/.+/i.test(trimmed);
}

/** Build the search results URL for a query using the active browser search engine settings. */
export function buildSearchUrl(query: string, settings?: BrowserSettings): string {
  const encoded = encodeURIComponent(query);
  const engineId: SearchEngineId = isValidSearchEngineId(settings?.searchEngine)
    ? settings.searchEngine
    : 'bing';

  if (engineId === 'custom') {
    const custom = settings?.customSearchUrl?.trim();
    if (isSafeHttpTemplate(custom)) {
      if (custom.includes('%s')) {
        return custom.replace(/%s/g, encoded);
      }
      return `${custom}${encoded}`;
    }
    return SEARCH_ENGINE_PRESETS.bing.searchUrl.replace('%s', encoded);
  }

  return SEARCH_ENGINE_PRESETS[engineId].searchUrl.replace('%s', encoded);
}

/** Resolve display labels and homepage URL for the active search engine. */
export function getSearchEngineDisplay(
  settings?: BrowserSettings,
): { id: SearchEngineId; name: string; label: string; homeUrl: string } {
  const id: SearchEngineId = isValidSearchEngineId(settings?.searchEngine)
    ? settings.searchEngine
    : 'bing';
  const preset = SEARCH_ENGINE_PRESETS[id];
  if (id === 'custom') {
    if (isSafeHttpTemplate(settings?.customSearchUrl)) {
      try {
        const origin = new URL(settings.customSearchUrl.replace('%s', 'test')).origin;
        return {
          id,
          name: new URL(origin).hostname,
          label: preset.label,
          homeUrl: `${origin}/`,
        };
      } catch {
        // fall back to bing below so display matches buildSearchUrl fallback
      }
    }
    return {
      id,
      name: SEARCH_ENGINE_PRESETS.bing.name,
      label: preset.label,
      homeUrl: SEARCH_ENGINE_PRESETS.bing.homeUrl,
    };
  }
  return {
    id,
    name: preset.name,
    label: preset.label,
    homeUrl: preset.homeUrl,
  };
}
