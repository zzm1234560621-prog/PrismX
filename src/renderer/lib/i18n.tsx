import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import type { UiLanguage } from '../../shared/types';

export const LANG_STORAGE_KEY = 'prismx.lang';

export const COUNTRY_EN_NAMES: Record<string, string> = {
  HK: 'Hong Kong',
  TW: 'Taiwan',
  JP: 'Japan',
  SG: 'Singapore',
  US: 'United States',
  KR: 'South Korea',
  MY: 'Malaysia',
  GB: 'United Kingdom',
  DE: 'Germany',
  FR: 'France',
  NL: 'Netherlands',
  CA: 'Canada',
  AU: 'Australia',
  BR: 'Brazil',
  IN: 'India',
  TR: 'Turkey',
  RU: 'Russia',
  VN: 'Vietnam',
  TH: 'Thailand',
  PH: 'Philippines',
  ID: 'Indonesia',
  CH: 'Switzerland',
  SE: 'Sweden',
  IT: 'Italy',
  ES: 'Spain',
  PL: 'Poland',
  IE: 'Ireland',
  AR: 'Argentina',
  MX: 'Mexico',
  AE: 'UAE',
  CZ: 'Czechia',
  AT: 'Austria',
  BE: 'Belgium',
  NO: 'Norway',
  FI: 'Finland',
  DK: 'Denmark',
  PT: 'Portugal',
  HU: 'Hungary',
  RO: 'Romania',
  UA: 'Ukraine',
  IL: 'Israel',
  ZA: 'South Africa',
  NZ: 'New Zealand',
  CL: 'Chile',
  CO: 'Colombia',
  LU: 'Luxembourg',
  IS: 'Iceland',
  GR: 'Greece',
  MO: 'Macau',
  CN: 'China',
  OTHER: 'Other',
};

export function readInitialLanguage(): UiLanguage {
  try {
    return window.localStorage.getItem(LANG_STORAGE_KEY) === 'en-US' ? 'en-US' : 'zh-CN';
  } catch {
    return 'zh-CN';
  }
}

export interface I18nApi {
  lang: UiLanguage;
  isEn: boolean;
  setLang: (next: UiLanguage) => void;
  t: (zh: string, en: string) => string;
  countryName: (code: string, fallbackZh: string) => string;
}

const I18nContext = createContext<I18nApi>({
  lang: 'zh-CN',
  isEn: false,
  setLang: () => {},
  t: (zh) => zh,
  countryName: (_code, fallbackZh) => fallbackZh,
});

export function I18nProvider({
  initialLang,
  children,
}: {
  initialLang?: UiLanguage;
  children: ReactNode;
}) {
  const [lang, setLangState] = useState<UiLanguage>(() => initialLang ?? readInitialLanguage());

  useEffect(() => {
    if (initialLang && (initialLang === 'zh-CN' || initialLang === 'en-US')) {
      setLangState(initialLang);
      try {
        window.localStorage.setItem(LANG_STORAGE_KEY, initialLang);
      } catch {
        // ignore storage restrictions
      }
    }
  }, [initialLang]);

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.documentElement.lang = lang;
    }
  }, [lang]);

  const setLang = useCallback((next: UiLanguage) => {
    setLangState(next);
    try {
      window.localStorage.setItem(LANG_STORAGE_KEY, next);
    } catch {
      // ignore
    }
  }, []);

  const t = useCallback((zh: string, en: string) => (lang === 'en-US' ? en : zh), [lang]);

  const countryName = useCallback(
    (code: string, fallbackZh: string) => {
      if (lang !== 'en-US') return fallbackZh;
      const key = (code || '').trim().toUpperCase();
      return COUNTRY_EN_NAMES[key] ?? fallbackZh;
    },
    [lang]
  );

  const value = useMemo<I18nApi>(
    () => ({
      lang,
      isEn: lang === 'en-US',
      setLang,
      t,
      countryName,
    }),
    [lang, setLang, t, countryName]
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nApi {
  return useContext(I18nContext);
}
