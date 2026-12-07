import type { ProxyNode } from './types';
import { detectNodeCountry, extractCountryCode, resolveTargetNode } from './countryGroups';

export interface CountryLocaleProfile {
  code: string;
  locale: string;
  acceptLanguage: string;
  timezone: string;
  latitude: number;
  longitude: number;
}

/**
 * Per-country browser fingerprint hints (BCP-47 locale, Accept-Language header,
 * IANA timezone, representative major-city geolocation coordinates). Used to align
 * navigator.language / Intl / timezone / geolocation with the actual exit IP so
 * sites do not flag a mismatch between IP and browser locale.
 */
export const COUNTRY_LOCALES: Record<string, CountryLocaleProfile> = {
  US: { code: 'US', locale: 'en-US', acceptLanguage: 'en-US,en;q=0.9', timezone: 'America/Los_Angeles', latitude: 34.0522, longitude: -118.2437 },
  GB: { code: 'GB', locale: 'en-GB', acceptLanguage: 'en-GB,en;q=0.9', timezone: 'Europe/London', latitude: 51.5074, longitude: -0.1278 },
  JP: { code: 'JP', locale: 'ja-JP', acceptLanguage: 'ja-JP,ja;q=0.9,en;q=0.8', timezone: 'Asia/Tokyo', latitude: 35.6762, longitude: 139.6503 },
  SG: { code: 'SG', locale: 'en-SG', acceptLanguage: 'en-SG,en;q=0.9,zh-CN;q=0.8', timezone: 'Asia/Singapore', latitude: 1.3521, longitude: 103.8198 },
  HK: { code: 'HK', locale: 'zh-HK', acceptLanguage: 'zh-HK,zh-TW;q=0.9,en;q=0.8', timezone: 'Asia/Hong_Kong', latitude: 22.3193, longitude: 114.1694 },
  TW: { code: 'TW', locale: 'zh-TW', acceptLanguage: 'zh-TW,zh;q=0.9,en;q=0.8', timezone: 'Asia/Taipei', latitude: 25.0330, longitude: 121.5654 },
  KR: { code: 'KR', locale: 'ko-KR', acceptLanguage: 'ko-KR,ko;q=0.9,en;q=0.8', timezone: 'Asia/Seoul', latitude: 37.5665, longitude: 126.9780 },
  DE: { code: 'DE', locale: 'de-DE', acceptLanguage: 'de-DE,de;q=0.9,en;q=0.8', timezone: 'Europe/Berlin', latitude: 52.5200, longitude: 13.4050 },
  FR: { code: 'FR', locale: 'fr-FR', acceptLanguage: 'fr-FR,fr;q=0.9,en;q=0.8', timezone: 'Europe/Paris', latitude: 48.8566, longitude: 2.3522 },
  NL: { code: 'NL', locale: 'nl-NL', acceptLanguage: 'nl-NL,nl;q=0.9,en;q=0.8', timezone: 'Europe/Amsterdam', latitude: 52.3676, longitude: 4.9041 },
  CA: { code: 'CA', locale: 'en-CA', acceptLanguage: 'en-CA,en;q=0.9,fr-CA;q=0.8', timezone: 'America/Toronto', latitude: 43.6532, longitude: -79.3832 },
  AU: { code: 'AU', locale: 'en-AU', acceptLanguage: 'en-AU,en;q=0.9', timezone: 'Australia/Sydney', latitude: -33.8688, longitude: 151.2093 },
  CH: { code: 'CH', locale: 'de-CH', acceptLanguage: 'de-CH,de;q=0.9,en;q=0.8', timezone: 'Europe/Zurich', latitude: 47.3769, longitude: 8.5417 },
  MY: { code: 'MY', locale: 'ms-MY', acceptLanguage: 'ms-MY,ms;q=0.9,en;q=0.8,zh-CN;q=0.7', timezone: 'Asia/Kuala_Lumpur', latitude: 3.1390, longitude: 101.6869 },
  BR: { code: 'BR', locale: 'pt-BR', acceptLanguage: 'pt-BR,pt;q=0.9,en;q=0.8', timezone: 'America/Sao_Paulo', latitude: -23.5505, longitude: -46.6333 },
  IN: { code: 'IN', locale: 'en-IN', acceptLanguage: 'en-IN,en;q=0.9,hi;q=0.8', timezone: 'Asia/Kolkata', latitude: 19.0760, longitude: 72.8777 },
  TR: { code: 'TR', locale: 'tr-TR', acceptLanguage: 'tr-TR,tr;q=0.9,en;q=0.8', timezone: 'Europe/Istanbul', latitude: 41.0082, longitude: 28.9784 },
  RU: { code: 'RU', locale: 'ru-RU', acceptLanguage: 'ru-RU,ru;q=0.9,en;q=0.8', timezone: 'Europe/Moscow', latitude: 55.7558, longitude: 37.6173 },
  TH: { code: 'TH', locale: 'th-TH', acceptLanguage: 'th-TH,th;q=0.9,en;q=0.8', timezone: 'Asia/Bangkok', latitude: 13.7563, longitude: 100.5018 },
  VN: { code: 'VN', locale: 'vi-VN', acceptLanguage: 'vi-VN,vi;q=0.9,en;q=0.8', timezone: 'Asia/Ho_Chi_Minh', latitude: 10.8231, longitude: 106.6297 },
  ID: { code: 'ID', locale: 'id-ID', acceptLanguage: 'id-ID,id;q=0.9,en;q=0.8', timezone: 'Asia/Jakarta', latitude: -6.2088, longitude: 106.8456 },
  PH: { code: 'PH', locale: 'en-PH', acceptLanguage: 'en-PH,en;q=0.9,fil;q=0.8', timezone: 'Asia/Manila', latitude: 14.5995, longitude: 120.9842 },
  IT: { code: 'IT', locale: 'it-IT', acceptLanguage: 'it-IT,it;q=0.9,en;q=0.8', timezone: 'Europe/Rome', latitude: 41.9028, longitude: 12.4964 },
  ES: { code: 'ES', locale: 'es-ES', acceptLanguage: 'es-ES,es;q=0.9,en;q=0.8', timezone: 'Europe/Madrid', latitude: 40.4168, longitude: -3.7038 },
  SE: { code: 'SE', locale: 'sv-SE', acceptLanguage: 'sv-SE,sv;q=0.9,en;q=0.8', timezone: 'Europe/Stockholm', latitude: 59.3293, longitude: 18.0686 },
  PL: { code: 'PL', locale: 'pl-PL', acceptLanguage: 'pl-PL,pl;q=0.9,en;q=0.8', timezone: 'Europe/Warsaw', latitude: 52.2297, longitude: 21.0122 },
  UA: { code: 'UA', locale: 'uk-UA', acceptLanguage: 'uk-UA,uk;q=0.9,ru;q=0.8,en;q=0.7', timezone: 'Europe/Kyiv', latitude: 50.4501, longitude: 30.5234 },
  AE: { code: 'AE', locale: 'ar-AE', acceptLanguage: 'ar-AE,ar;q=0.9,en;q=0.8', timezone: 'Asia/Dubai', latitude: 25.2048, longitude: 55.2708 },
  ZA: { code: 'ZA', locale: 'en-ZA', acceptLanguage: 'en-ZA,en;q=0.9,af;q=0.8', timezone: 'Africa/Johannesburg', latitude: -26.2041, longitude: 28.0473 },
  MX: { code: 'MX', locale: 'es-MX', acceptLanguage: 'es-MX,es;q=0.9,en;q=0.8', timezone: 'America/Mexico_City', latitude: 19.4326, longitude: -99.1332 },
  AR: { code: 'AR', locale: 'es-AR', acceptLanguage: 'es-AR,es;q=0.9,en;q=0.8', timezone: 'America/Argentina/Buenos_Aires', latitude: -34.6037, longitude: -58.3816 },
  FI: { code: 'FI', locale: 'fi-FI', acceptLanguage: 'fi-FI,fi;q=0.9,en;q=0.8', timezone: 'Europe/Helsinki', latitude: 60.1699, longitude: 24.9384 },
  NO: { code: 'NO', locale: 'nb-NO', acceptLanguage: 'nb-NO,nb;q=0.9,no;q=0.8,en;q=0.7', timezone: 'Europe/Oslo', latitude: 59.9139, longitude: 10.7522 },
  DK: { code: 'DK', locale: 'da-DK', acceptLanguage: 'da-DK,da;q=0.9,en;q=0.8', timezone: 'Europe/Copenhagen', latitude: 55.6761, longitude: 12.5683 },
  IE: { code: 'IE', locale: 'en-IE', acceptLanguage: 'en-IE,en;q=0.9', timezone: 'Europe/Dublin', latitude: 53.3498, longitude: -6.2603 },
  AT: { code: 'AT', locale: 'de-AT', acceptLanguage: 'de-AT,de;q=0.9,en;q=0.8', timezone: 'Europe/Vienna', latitude: 48.2082, longitude: 16.3738 },
  BE: { code: 'BE', locale: 'nl-BE', acceptLanguage: 'nl-BE,nl;q=0.9,fr-BE;q=0.8,en;q=0.7', timezone: 'Europe/Brussels', latitude: 50.8503, longitude: 4.3517 },
  CZ: { code: 'CZ', locale: 'cs-CZ', acceptLanguage: 'cs-CZ,cs;q=0.9,en;q=0.8', timezone: 'Europe/Prague', latitude: 50.0755, longitude: 14.4378 },
  PT: { code: 'PT', locale: 'pt-PT', acceptLanguage: 'pt-PT,pt;q=0.9,en;q=0.8', timezone: 'Europe/Lisbon', latitude: 38.7223, longitude: -9.1393 },
  NZ: { code: 'NZ', locale: 'en-NZ', acceptLanguage: 'en-NZ,en;q=0.9', timezone: 'Pacific/Auckland', latitude: -36.8485, longitude: 174.7633 },
  IL: { code: 'IL', locale: 'he-IL', acceptLanguage: 'he-IL,he;q=0.9,en;q=0.8', timezone: 'Asia/Jerusalem', latitude: 31.7683, longitude: 35.2137 },
  CN: { code: 'CN', locale: 'zh-CN', acceptLanguage: 'zh-CN,zh;q=0.9,en;q=0.8', timezone: 'Asia/Shanghai', latitude: 31.2304, longitude: 121.4737 },
};

export function getCountryLocale(code: string): CountryLocaleProfile | null {
  const normalized = code.trim().toUpperCase();
  if (!normalized) return null;
  const key = normalized === 'UK' ? 'GB' : normalized;
  return COUNTRY_LOCALES[key] ?? null;
}

export function resolveLocaleForTarget(
  nodes: ProxyNode[],
  targetNodeId: string,
): CountryLocaleProfile | null {
  if (!targetNodeId || targetNodeId === 'direct' || targetNodeId === 'block') return null;

  const node = resolveTargetNode(nodes, targetNodeId);
  const groupCode = extractCountryCode(targetNodeId);
  const base = groupCode
    ? getCountryLocale(groupCode)
    : node
      ? getCountryLocale(detectNodeCountry(node).code)
      : null;
  if (!base) return null;

  const exitTimezone = node?.exitTimezone?.trim();
  const hasExitCoords =
    typeof node?.exitLat === 'number' &&
    Number.isFinite(node.exitLat) &&
    typeof node?.exitLon === 'number' &&
    Number.isFinite(node.exitLon);

  if (!exitTimezone && !hasExitCoords) {
    return { ...base };
  }

  return {
    ...base,
    ...(exitTimezone ? { timezone: exitTimezone } : {}),
    ...(hasExitCoords
      ? { latitude: node!.exitLat!, longitude: node!.exitLon! }
      : {}),
  };
}
