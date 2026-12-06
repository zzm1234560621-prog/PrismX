import type { ProxyNode } from './types';
import { detectNodeCountry, extractCountryCode, resolveTargetNode } from './countryGroups';

export interface CountryLocaleProfile {
  code: string;
  locale: string;
  acceptLanguage: string;
  timezone: string;
}

/**
 * Per-country browser fingerprint hints (BCP-47 locale, Accept-Language header,
 * IANA timezone). Used to align navigator.language / Intl / timezone with the
 * actual exit IP so sites do not flag a mismatch between IP and browser locale.
 */
export const COUNTRY_LOCALES: Record<string, CountryLocaleProfile> = {
  US: { code: 'US', locale: 'en-US', acceptLanguage: 'en-US,en;q=0.9', timezone: 'America/Los_Angeles' },
  GB: { code: 'GB', locale: 'en-GB', acceptLanguage: 'en-GB,en;q=0.9', timezone: 'Europe/London' },
  JP: { code: 'JP', locale: 'ja-JP', acceptLanguage: 'ja-JP,ja;q=0.9,en;q=0.8', timezone: 'Asia/Tokyo' },
  SG: { code: 'SG', locale: 'en-SG', acceptLanguage: 'en-SG,en;q=0.9,zh-CN;q=0.8', timezone: 'Asia/Singapore' },
  HK: { code: 'HK', locale: 'zh-HK', acceptLanguage: 'zh-HK,zh-TW;q=0.9,en;q=0.8', timezone: 'Asia/Hong_Kong' },
  TW: { code: 'TW', locale: 'zh-TW', acceptLanguage: 'zh-TW,zh;q=0.9,en;q=0.8', timezone: 'Asia/Taipei' },
  KR: { code: 'KR', locale: 'ko-KR', acceptLanguage: 'ko-KR,ko;q=0.9,en;q=0.8', timezone: 'Asia/Seoul' },
  DE: { code: 'DE', locale: 'de-DE', acceptLanguage: 'de-DE,de;q=0.9,en;q=0.8', timezone: 'Europe/Berlin' },
  FR: { code: 'FR', locale: 'fr-FR', acceptLanguage: 'fr-FR,fr;q=0.9,en;q=0.8', timezone: 'Europe/Paris' },
  NL: { code: 'NL', locale: 'nl-NL', acceptLanguage: 'nl-NL,nl;q=0.9,en;q=0.8', timezone: 'Europe/Amsterdam' },
  CA: { code: 'CA', locale: 'en-CA', acceptLanguage: 'en-CA,en;q=0.9,fr-CA;q=0.8', timezone: 'America/Toronto' },
  AU: { code: 'AU', locale: 'en-AU', acceptLanguage: 'en-AU,en;q=0.9', timezone: 'Australia/Sydney' },
  CH: { code: 'CH', locale: 'de-CH', acceptLanguage: 'de-CH,de;q=0.9,en;q=0.8', timezone: 'Europe/Zurich' },
  MY: { code: 'MY', locale: 'ms-MY', acceptLanguage: 'ms-MY,ms;q=0.9,en;q=0.8,zh-CN;q=0.7', timezone: 'Asia/Kuala_Lumpur' },
  BR: { code: 'BR', locale: 'pt-BR', acceptLanguage: 'pt-BR,pt;q=0.9,en;q=0.8', timezone: 'America/Sao_Paulo' },
  IN: { code: 'IN', locale: 'en-IN', acceptLanguage: 'en-IN,en;q=0.9,hi;q=0.8', timezone: 'Asia/Kolkata' },
  TR: { code: 'TR', locale: 'tr-TR', acceptLanguage: 'tr-TR,tr;q=0.9,en;q=0.8', timezone: 'Europe/Istanbul' },
  RU: { code: 'RU', locale: 'ru-RU', acceptLanguage: 'ru-RU,ru;q=0.9,en;q=0.8', timezone: 'Europe/Moscow' },
  TH: { code: 'TH', locale: 'th-TH', acceptLanguage: 'th-TH,th;q=0.9,en;q=0.8', timezone: 'Asia/Bangkok' },
  VN: { code: 'VN', locale: 'vi-VN', acceptLanguage: 'vi-VN,vi;q=0.9,en;q=0.8', timezone: 'Asia/Ho_Chi_Minh' },
  ID: { code: 'ID', locale: 'id-ID', acceptLanguage: 'id-ID,id;q=0.9,en;q=0.8', timezone: 'Asia/Jakarta' },
  PH: { code: 'PH', locale: 'en-PH', acceptLanguage: 'en-PH,en;q=0.9,fil;q=0.8', timezone: 'Asia/Manila' },
  IT: { code: 'IT', locale: 'it-IT', acceptLanguage: 'it-IT,it;q=0.9,en;q=0.8', timezone: 'Europe/Rome' },
  ES: { code: 'ES', locale: 'es-ES', acceptLanguage: 'es-ES,es;q=0.9,en;q=0.8', timezone: 'Europe/Madrid' },
  SE: { code: 'SE', locale: 'sv-SE', acceptLanguage: 'sv-SE,sv;q=0.9,en;q=0.8', timezone: 'Europe/Stockholm' },
  PL: { code: 'PL', locale: 'pl-PL', acceptLanguage: 'pl-PL,pl;q=0.9,en;q=0.8', timezone: 'Europe/Warsaw' },
  UA: { code: 'UA', locale: 'uk-UA', acceptLanguage: 'uk-UA,uk;q=0.9,ru;q=0.8,en;q=0.7', timezone: 'Europe/Kyiv' },
  AE: { code: 'AE', locale: 'ar-AE', acceptLanguage: 'ar-AE,ar;q=0.9,en;q=0.8', timezone: 'Asia/Dubai' },
  ZA: { code: 'ZA', locale: 'en-ZA', acceptLanguage: 'en-ZA,en;q=0.9,af;q=0.8', timezone: 'Africa/Johannesburg' },
  MX: { code: 'MX', locale: 'es-MX', acceptLanguage: 'es-MX,es;q=0.9,en;q=0.8', timezone: 'America/Mexico_City' },
  AR: { code: 'AR', locale: 'es-AR', acceptLanguage: 'es-AR,es;q=0.9,en;q=0.8', timezone: 'America/Argentina/Buenos_Aires' },
  FI: { code: 'FI', locale: 'fi-FI', acceptLanguage: 'fi-FI,fi;q=0.9,en;q=0.8', timezone: 'Europe/Helsinki' },
  NO: { code: 'NO', locale: 'nb-NO', acceptLanguage: 'nb-NO,nb;q=0.9,no;q=0.8,en;q=0.7', timezone: 'Europe/Oslo' },
  DK: { code: 'DK', locale: 'da-DK', acceptLanguage: 'da-DK,da;q=0.9,en;q=0.8', timezone: 'Europe/Copenhagen' },
  IE: { code: 'IE', locale: 'en-IE', acceptLanguage: 'en-IE,en;q=0.9', timezone: 'Europe/Dublin' },
  AT: { code: 'AT', locale: 'de-AT', acceptLanguage: 'de-AT,de;q=0.9,en;q=0.8', timezone: 'Europe/Vienna' },
  BE: { code: 'BE', locale: 'nl-BE', acceptLanguage: 'nl-BE,nl;q=0.9,fr-BE;q=0.8,en;q=0.7', timezone: 'Europe/Brussels' },
  CZ: { code: 'CZ', locale: 'cs-CZ', acceptLanguage: 'cs-CZ,cs;q=0.9,en;q=0.8', timezone: 'Europe/Prague' },
  PT: { code: 'PT', locale: 'pt-PT', acceptLanguage: 'pt-PT,pt;q=0.9,en;q=0.8', timezone: 'Europe/Lisbon' },
  NZ: { code: 'NZ', locale: 'en-NZ', acceptLanguage: 'en-NZ,en;q=0.9', timezone: 'Pacific/Auckland' },
  IL: { code: 'IL', locale: 'he-IL', acceptLanguage: 'he-IL,he;q=0.9,en;q=0.8', timezone: 'Asia/Jerusalem' },
  CN: { code: 'CN', locale: 'zh-CN', acceptLanguage: 'zh-CN,zh;q=0.9,en;q=0.8', timezone: 'Asia/Shanghai' },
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

  const groupCode = extractCountryCode(targetNodeId);
  if (groupCode) {
    const grouped = getCountryLocale(groupCode);
    if (grouped) return grouped;
  }

  const node = resolveTargetNode(nodes, targetNodeId);
  if (!node) return null;
  return getCountryLocale(detectNodeCountry(node).code);
}
