import type { ProxyNode } from './types';

export const COUNTRY_PREFIX = 'country:';

export interface CountryInfo {
  code: string;
  name: string;
  flag: string;
}

export interface CountryGroup extends CountryInfo {
  nodes: ProxyNode[];
  fastestNode: ProxyNode | null;
  bestLatencyMs: number | null;
  testedCount: number;
}

interface CountryRule {
  code: string;
  name: string;
  flag: string;
  keywords: RegExp;
  isoCode?: RegExp;
}

const COUNTRY_RULES: CountryRule[] = [
  {
    code: 'HK',
    name: '香港',
    flag: '🇭🇰',
    keywords: /(香港|(?<![a-z])(?:hong\s*kong|hongkong)(?![a-z])|🇭🇰)/i,
    isoCode: /(?:^|[\s\-_|[\]()/])HK(?:$|[\s\-_|[\]()/0-9])/i,
  },
  {
    code: 'TW',
    name: '台湾',
    flag: '🇹🇼',
    keywords: /(台湾|台灣|台北|新北|(?<![a-z])(?:taiwan|taipei)(?![a-z])|🇹🇼)/i,
    isoCode: /(?:^|[\s\-_|[\]()/])TW(?:$|[\s\-_|[\]()/0-9])/i,
  },
  {
    code: 'JP',
    name: '日本',
    flag: '🇯🇵',
    keywords: /(日本|东京|大阪|埼玉|名古屋|(?<![a-z])(?:japan|tokyo|osaka)(?![a-z])|🇯🇵)/i,
    isoCode: /(?:^|[\s\-_|[\]()/])JP(?:$|[\s\-_|[\]()/0-9])/i,
  },
  {
    code: 'SG',
    name: '新加坡',
    flag: '🇸🇬',
    keywords: /(新加坡|狮城|(?<![a-z])singapore(?![a-z])|🇸🇬)/i,
    isoCode: /(?:^|[\s\-_|[\]()/])SG(?:$|[\s\-_|[\]()/0-9])/i,
  },
  {
    code: 'US',
    name: '美国',
    flag: '🇺🇸',
    keywords: /(美国|美國|洛杉矶|硅谷|圣何塞|纽约|西雅图|芝加哥|达拉斯|迈阿密|(?<![a-z])(?:united\s*states|unitedstates|america|usa|los\s*angeles|san\s*jose|new\s*york|seattle|chicago)(?![a-z])|🇺🇸)/i,
    isoCode: /(?:^|[\s\-_|[\]()/])US(?:$|[\s\-_|[\]()/0-9])/i,
  },
  {
    code: 'KR',
    name: '韩国',
    flag: '🇰🇷',
    keywords: /(韩国|韓國|首尔|(?<![a-z])(?:korea|seoul)(?![a-z])|🇰🇷)/i,
    isoCode: /(?:^|[\s\-_|[\]()/])KR(?:$|[\s\-_|[\]()/0-9])/i,
  },
  {
    code: 'MY',
    name: '马来西亚',
    flag: '🇲🇾',
    keywords: /(马来西亚|馬來西亞|吉隆坡|(?<![a-z])(?:malaysia|kuala\s*lumpur)(?![a-z])|🇲🇾)/i,
    isoCode: /(?:^|[\s\-_|[\]()/])MY(?:$|[\s\-_|[\]()/0-9])/i,
  },
  {
    code: 'GB',
    name: '英国',
    flag: '🇬🇧',
    keywords: /(英国|英國|伦敦|曼彻斯特|(?<![a-z])(?:united\s*kingdom|unitedkingdom|britain|england|london|uk)(?![a-z])|🇬🇧)/i,
    isoCode: /(?:^|[\s\-_|[\]()/])(GB|UK)(?:$|[\s\-_|[\]()/0-9])/i,
  },
  {
    code: 'DE',
    name: '德国',
    flag: '🇩🇪',
    keywords: /(德国|德國|法兰克福|柏林|(?<![a-z])(?:germany|frankfurt|berlin)(?![a-z])|🇩🇪)/i,
    isoCode: /(?:^|[\s\-_|[\]()/])DE(?:$|[\s\-_|[\]()/0-9])/i,
  },
  {
    code: 'FR',
    name: '法国',
    flag: '🇫🇷',
    keywords: /(法国|法國|巴黎|(?<![a-z])(?:france|paris)(?![a-z])|🇫🇷)/i,
    isoCode: /(?:^|[\s\-_|[\]()/])FR(?:$|[\s\-_|[\]()/0-9])/i,
  },
  {
    code: 'NL',
    name: '荷兰',
    flag: '🇳🇱',
    keywords: /(荷兰|荷蘭|阿姆斯特丹|(?<![a-z])(?:netherlands|holland|amsterdam)(?![a-z])|🇳🇱)/i,
    isoCode: /(?:^|[\s\-_|[\]()/])NL(?:$|[\s\-_|[\]()/0-9])/i,
  },
  {
    code: 'CA',
    name: '加拿大',
    flag: '🇨🇦',
    keywords: /(加拿大|多伦多|温哥华|蒙特利尔|(?<![a-z])(?:canada|toronto|vancouver|montreal)(?![a-z])|🇨🇦)/i,
    isoCode: /(?:^|[\s\-_|[\]()/])CA(?:$|[\s\-_|[\]()/0-9])/i,
  },
  {
    code: 'AU',
    name: '澳大利亚',
    flag: '🇦🇺',
    keywords: /(澳大利亚|澳洲|悉尼|墨尔本|(?<![a-z])(?:australia|sydney|melbourne)(?![a-z])|🇦🇺)/i,
    isoCode: /(?:^|[\s\-_|[\]()/])AU(?:$|[\s\-_|[\]()/0-9])/i,
  },
  {
    code: 'BR',
    name: '巴西',
    flag: '🇧🇷',
    keywords: /(巴西|圣保罗|(?<![a-z])(?:brazil|sao\s*paulo)(?![a-z])|🇧🇷)/i,
    isoCode: /(?:^|[\s\-_|[\]()/])BR(?:$|[\s\-_|[\]()/0-9])/i,
  },
  {
    code: 'IN',
    name: '印度',
    flag: '🇮🇳',
    keywords: /(印度|孟买|新德里|(?<![a-z])(?:india|mumbai|delhi)(?![a-z])|🇮🇳)/i,
    isoCode: /(?:^|[\s\-_|[\]()/])IN(?:$|[\s\-_|[\]()/0-9])/,
  },
  {
    code: 'TR',
    name: '土耳其',
    flag: '🇹🇷',
    keywords: /(土耳其|伊斯坦布尔|(?<![a-z])(?:turkey|turkiye|istanbul)(?![a-z])|🇹🇷)/i,
    isoCode: /(?:^|[\s\-_|[\]()/])TR(?:$|[\s\-_|[\]()/0-9])/i,
  },
  {
    code: 'RU',
    name: '俄罗斯',
    flag: '🇷🇺',
    keywords: /(俄罗斯|俄羅斯|莫斯科|(?<![a-z])(?:russia|moscow)(?![a-z])|🇷🇺)/i,
    isoCode: /(?:^|[\s\-_|[\]()/])RU(?:$|[\s\-_|[\]()/0-9])/i,
  },
  {
    code: 'VN',
    name: '越南',
    flag: '🇻🇳',
    keywords: /(越南|河内|胡志明|(?<![a-z])vietnam(?![a-z])|🇻🇳)/i,
    isoCode: /(?:^|[\s\-_|[\]()/])VN(?:$|[\s\-_|[\]()/0-9])/i,
  },
  {
    code: 'TH',
    name: '泰国',
    flag: '🇹🇭',
    keywords: /(泰国|曼谷|(?<![a-z])(?:thailand|bangkok)(?![a-z])|🇹🇭)/i,
    isoCode: /(?:^|[\s\-_|[\]()/])TH(?:$|[\s\-_|[\]()/0-9])/i,
  },
  {
    code: 'PH',
    name: '菲律宾',
    flag: '🇵🇭',
    keywords: /(菲律宾|馬尼拉|马尼拉|(?<![a-z])(?:philippines|manila)(?![a-z])|🇵🇭)/i,
    isoCode: /(?:^|[\s\-_|[\]()/])PH(?:$|[\s\-_|[\]()/0-9])/i,
  },
  {
    code: 'ID',
    name: '印尼',
    flag: '🇮🇩',
    keywords: /(印尼|印度尼西亚|雅加达|(?<![a-z])(?:indonesia|jakarta)(?![a-z])|🇮🇩)/i,
    isoCode: /(?:^|[\s\-_|[\]()/])ID(?:$|[\s\-_|[\]()/0-9])/,
  },
  {
    code: 'CH',
    name: '瑞士',
    flag: '🇨🇭',
    keywords: /(瑞士|苏黎世|(?<![a-z])(?:switzerland|zurich)(?![a-z])|🇨🇭)/i,
    isoCode: /(?:^|[\s\-_|[\]()/])CH(?:$|[\s\-_|[\]()/0-9])/i,
  },
  {
    code: 'SE',
    name: '瑞典',
    flag: '🇸🇪',
    keywords: /(瑞典|斯德哥尔摩|(?<![a-z])(?:sweden|stockholm)(?![a-z])|🇸🇪)/i,
    isoCode: /(?:^|[\s\-_|[\]()/])SE(?:$|[\s\-_|[\]()/0-9])/i,
  },
  {
    code: 'IT',
    name: '意大利',
    flag: '🇮🇹',
    keywords: /(意大利|米兰|罗马|(?<![a-z])(?:italy|milan|rome)(?![a-z])|🇮🇹)/i,
    isoCode: /(?:^|[\s\-_|[\]()/])IT(?:$|[\s\-_|[\]()/0-9])/,
  },
  {
    code: 'ES',
    name: '西班牙',
    flag: '🇪🇸',
    keywords: /(西班牙|马德里|(?<![a-z])(?:spain|madrid)(?![a-z])|🇪🇸)/i,
    isoCode: /(?:^|[\s\-_|[\]()/])ES(?:$|[\s\-_|[\]()/0-9])/i,
  },
  {
    code: 'PL',
    name: '波兰',
    flag: '🇵🇱',
    keywords: /(波兰|华沙|(?<![a-z])(?:poland|warsaw)(?![a-z])|🇵🇱)/i,
    isoCode: /(?:^|[\s\-_|[\]()/])PL(?:$|[\s\-_|[\]()/0-9])/i,
  },
  {
    code: 'IE',
    name: '爱尔兰',
    flag: '🇮🇪',
    keywords: /(爱尔兰|都柏林|(?<![a-z])(?:ireland|dublin)(?![a-z])|🇮🇪)/i,
    isoCode: /(?:^|[\s\-_|[\]()/])IE(?:$|[\s\-_|[\]()/0-9])/,
  },
  {
    code: 'AR',
    name: '阿根廷',
    flag: '🇦🇷',
    keywords: /(阿根廷|布宜诺斯艾利斯|(?<![a-z])argentina(?![a-z])|🇦🇷)/i,
    isoCode: /(?:^|[\s\-_|[\]()/])AR(?:$|[\s\-_|[\]()/0-9])/,
  },
  {
    code: 'MX',
    name: '墨西哥',
    flag: '🇲🇽',
    keywords: /(墨西哥|(?<![a-z])mexico(?![a-z])|🇲🇽)/i,
    isoCode: /(?:^|[\s\-_|[\]()/])MX(?:$|[\s\-_|[\]()/0-9])/i,
  },
  {
    code: 'AE',
    name: '阿联酋',
    flag: '🇦🇪',
    keywords: /(阿联酋|迪拜|(?<![a-z])(?:uae|dubai|emirates)(?![a-z])|🇦🇪)/i,
    isoCode: /(?:^|[\s\-_|[\]()/])AE(?:$|[\s\-_|[\]()/0-9])/i,
  },
  {
    code: 'CZ',
    name: '捷克',
    flag: '🇨🇿',
    keywords: /(捷克|布拉格|(?<![a-z])(?:czech|prague)(?![a-z])|🇨🇿)/i,
    isoCode: /(?:^|[\s\-_|[\]()/])CZ(?:$|[\s\-_|[\]()/0-9])/i,
  },
  {
    code: 'AT',
    name: '奥地利',
    flag: '🇦🇹',
    keywords: /(奥地利|維也納|维也纳|(?<![a-z])(?:austria|vienna)(?![a-z])|🇦🇹)/i,
    isoCode: /(?:^|[\s\-_|[\]()/])AT(?:$|[\s\-_|[\]()/0-9])/,
  },
  {
    code: 'BE',
    name: '比利时',
    flag: '🇧🇪',
    keywords: /(比利时|比利時|布鲁塞尔|(?<![a-z])(?:belgium|brussels)(?![a-z])|🇧🇪)/i,
    isoCode: /(?:^|[\s\-_|[\]()/])BE(?:$|[\s\-_|[\]()/0-9])/i,
  },
  {
    code: 'NO',
    name: '挪威',
    flag: '🇳🇴',
    keywords: /(挪威|奥斯陆|(?<![a-z])(?:norway|oslo)(?![a-z])|🇳🇴)/i,
    isoCode: /(?:^|[\s\-_|[\]()/])NO(?:$|[\s\-_|[\]()/0-9])/,
  },
  {
    code: 'FI',
    name: '芬兰',
    flag: '🇫🇮',
    keywords: /(芬兰|芬蘭|赫尔辛基|(?<![a-z])(?:finland|helsinki)(?![a-z])|🇫🇮)/i,
    isoCode: /(?:^|[\s\-_|[\]()/])FI(?:$|[\s\-_|[\]()/0-9])/i,
  },
  {
    code: 'DK',
    name: '丹麦',
    flag: '🇩🇰',
    keywords: /(丹麦|丹麥|哥本哈根|(?<![a-z])(?:denmark|copenhagen)(?![a-z])|🇩🇰)/i,
    isoCode: /(?:^|[\s\-_|[\]()/])DK(?:$|[\s\-_|[\]()/0-9])/i,
  },
  {
    code: 'PT',
    name: '葡萄牙',
    flag: '🇵🇹',
    keywords: /(葡萄牙|里斯本|(?<![a-z])(?:portugal|lisbon)(?![a-z])|🇵🇹)/i,
    isoCode: /(?:^|[\s\-_|[\]()/])PT(?:$|[\s\-_|[\]()/0-9])/i,
  },
  {
    code: 'HU',
    name: '匈牙利',
    flag: '🇭🇺',
    keywords: /(匈牙利|布达佩斯|(?<![a-z])(?:hungary|budapest)(?![a-z])|🇭🇺)/i,
    isoCode: /(?:^|[\s\-_|[\]()/])HU(?:$|[\s\-_|[\]()/0-9])/i,
  },
  {
    code: 'RO',
    name: '罗马尼亚',
    flag: '🇷🇴',
    keywords: /(罗马尼亚|布加勒斯特|(?<![a-z])(?:romania|bucharest)(?![a-z])|🇷🇴)/i,
    isoCode: /(?:^|[\s\-_|[\]()/])RO(?:$|[\s\-_|[\]()/0-9])/i,
  },
  {
    code: 'UA',
    name: '乌克兰',
    flag: '🇺🇦',
    keywords: /(乌克兰|基辅|(?<![a-z])(?:ukraine|kyiv)(?![a-z])|🇺🇦)/i,
    isoCode: /(?:^|[\s\-_|[\]()/])UA(?:$|[\s\-_|[\]()/0-9])/i,
  },
  {
    code: 'IL',
    name: '以色列',
    flag: '🇮🇱',
    keywords: /(以色列|特拉维夫|(?<![a-z])(?:israel|tel\s*aviv)(?![a-z])|🇮🇱)/i,
    isoCode: /(?:^|[\s\-_|[\]()/])IL(?:$|[\s\-_|[\]()/0-9])/i,
  },
  {
    code: 'ZA',
    name: '南非',
    flag: '🇿🇦',
    keywords: /(南非|约翰内斯堡|开普敦|(?<![a-z])(?:south\s*africa|johannesburg|cape\s*town)(?![a-z])|🇿🇦)/i,
    isoCode: /(?:^|[\s\-_|[\]()/])ZA(?:$|[\s\-_|[\]()/0-9])/i,
  },
  {
    code: 'NZ',
    name: '新西兰',
    flag: '🇳🇿',
    keywords: /(新西兰|紐西蘭|奥克兰|(?<![a-z])(?:new\s*zealand|auckland)(?![a-z])|🇳🇿)/i,
    isoCode: /(?:^|[\s\-_|[\]()/])NZ(?:$|[\s\-_|[\]()/0-9])/i,
  },
  {
    code: 'CL',
    name: '智利',
    flag: '🇨🇱',
    keywords: /(智利|圣地亚哥|(?<![a-z])(?:chile|santiago)(?![a-z])|🇨🇱)/i,
    isoCode: /(?:^|[\s\-_|[\]()/])CL(?:$|[\s\-_|[\]()/0-9])/i,
  },
  {
    code: 'CO',
    name: '哥伦比亚',
    flag: '🇨🇴',
    keywords: /(哥伦比亚|波哥大|(?<![a-z])(?:colombia|bogota)(?![a-z])|🇨🇴)/i,
    isoCode: /(?:^|[\s\-_|[\]()/])CO(?:$|[\s\-_|[\]()/0-9])/,
  },
  {
    code: 'LU',
    name: '卢森堡',
    flag: '🇱🇺',
    keywords: /(卢森堡|(?<![a-z])luxembourg(?![a-z])|🇱🇺)/i,
    isoCode: /(?:^|[\s\-_|[\]()/])LU(?:$|[\s\-_|[\]()/0-9])/i,
  },
  {
    code: 'IS',
    name: '冰岛',
    flag: '🇮🇸',
    keywords: /(冰岛|雷克雅未克|(?<![a-z])(?:iceland|reykjavik)(?![a-z])|🇮🇸)/i,
    isoCode: /(?:^|[\s\-_|[\]()/])IS(?:$|[\s\-_|[\]()/0-9])/,
  },
  {
    code: 'GR',
    name: '希腊',
    flag: '🇬🇷',
    keywords: /(希腊|雅典|(?<![a-z])(?:greece|athens)(?![a-z])|🇬🇷)/i,
    isoCode: /(?:^|[\s\-_|[\]()/])GR(?:$|[\s\-_|[\]()/0-9])/i,
  },
  {
    code: 'MO',
    name: '澳门',
    flag: '🇲🇴',
    keywords: /(澳门|澳門|(?<![a-z])(?:macau|macao)(?![a-z])|🇲🇴)/i,
    isoCode: /(?:^|[\s\-_|[\]()/])MO(?:$|[\s\-_|[\]()/0-9])/i,
  },
  {
    code: 'CN',
    name: '中国',
    flag: '🇨🇳',
    keywords: /(中国|大陸|北京|上海|广州|深圳|回国|(?<![a-z])(?:china|beijing|shanghai|guangzhou|shenzhen)(?![a-z])|🇨🇳)/i,
    isoCode: /(?:^|[\s\-_|[\]()/])CN(?:$|[\s\-_|[\]()/0-9])/i,
  },
];

const OTHER_COUNTRY: CountryInfo = {
  code: 'OTHER',
  name: '其他地区',
  flag: '🌐',
};

export function makeCountryTargetId(code: string): string {
  return `${COUNTRY_PREFIX}${code}`;
}

export function isCountryTarget(targetId: string | undefined | null): boolean {
  return typeof targetId === 'string' && targetId.startsWith(COUNTRY_PREFIX);
}

export function extractCountryCode(targetId: string | undefined | null): string | null {
  if (!isCountryTarget(targetId)) return null;
  return (targetId as string).slice(COUNTRY_PREFIX.length) || null;
}

export function getCountryInfoByCode(code: string): CountryInfo {
  const found = COUNTRY_RULES.find((r) => r.code === code);
  return found ? { code: found.code, name: found.name, flag: found.flag } : OTHER_COUNTRY;
}

/** Bounded memo so the per-node regex sweep only runs once per name/exit-location pair. */
const DETECT_CACHE_LIMIT = 2000;
const detectCache = new Map<string, CountryInfo>();

export function detectNodeCountry(node: Pick<ProxyNode, 'name' | 'exitLocation'>): CountryInfo {
  const key = `${node.exitLocation ?? ''}\0${node.name ?? ''}`;
  const cached = detectCache.get(key);
  if (cached) return cached;

  let result: CountryInfo = OTHER_COUNTRY;
  const sources = [node.exitLocation || '', node.name || ''];
  outer: for (const text of sources) {
    if (!text) continue;
    for (const rule of COUNTRY_RULES) {
      if (rule.keywords.test(text)) {
        result = { code: rule.code, name: rule.name, flag: rule.flag };
        break outer;
      }
    }
    for (const rule of COUNTRY_RULES) {
      if (rule.isoCode && rule.isoCode.test(text)) {
        result = { code: rule.code, name: rule.name, flag: rule.flag };
        break outer;
      }
    }
  }

  if (detectCache.size >= DETECT_CACHE_LIMIT) detectCache.clear();
  detectCache.set(key, result);
  return result;
}

/**
 * Composite node quality score (lower is better; Infinity = errored / untested).
 * Uses EWMA latency when available, penalizes packet/probe failure rate, and
 * heavily penalizes consecutive failures while keeping `score === latencyMs`
 * for freshly-tested single-probe nodes.
 */
export function computeNodeQualityScore(node: ProxyNode): number {
  if (node.testError) return Number.POSITIVE_INFINITY;
  const base =
    typeof node.ewmaLatencyMs === 'number' && node.ewmaLatencyMs > 0
      ? node.ewmaLatencyMs
      : typeof node.latencyMs === 'number' && node.latencyMs > 0
        ? node.latencyMs
        : Number.POSITIVE_INFINITY;
  if (!Number.isFinite(base)) return Number.POSITIVE_INFINITY;

  const total = node.probeTotalCount ?? 0;
  const success = Math.min(total, node.probeSuccessCount ?? total);
  const failRate = total >= 2 ? Math.max(0, (total - success) / total) : 0;
  const failures = node.consecutiveFailures ?? 0;
  let score = base * (1 + 2.5 * failRate) + failures * 500;
  if (typeof node.speedMbps === 'number' && Number.isFinite(node.speedMbps) && node.speedMbps > 0) {
    if (node.speedMbps < 1) {
      score += 120;
    } else if (node.speedMbps >= 5) {
      // Throughput is only a tiny tie-breaker: a manually speed-tested node must not
      // outrank a lower-latency node it never actually beat (no large ms discount).
      score -= Math.min(5, Math.round((node.speedMbps - 5) * 4));
    }
  }
  return Math.max(1, score);
}

/**
 * Sort nodes by composite quality first, then untested healthy nodes, then errored nodes.
 */
export function rankNodesByQuality(nodes: ProxyNode[]): ProxyNode[] {
  return [...nodes].sort((a, b) => {
    const sa = computeNodeQualityScore(a);
    const sb = computeNodeQualityScore(b);
    if (sa !== sb) return sa - sb;
    const ea = a.testError ? 1 : 0;
    const eb = b.testError ? 1 : 0;
    return ea - eb;
  });
}

export function pickFastestNode(nodes: ProxyNode[]): ProxyNode | null {
  if (nodes.length === 0) return null;
  const scored = nodes
    .filter((n) => Number.isFinite(computeNodeQualityScore(n)))
    .sort((a, b) => computeNodeQualityScore(a) - computeNodeQualityScore(b));
  if (scored.length > 0) return scored[0];
  const healthy = nodes.find((n) => !n.testError);
  return healthy ?? nodes[0];
}

/** Latency (ms) at or above which an active country node is treated as degraded. */
export const DEGRADED_COUNTRY_LATENCY_MS = 350;

/**
 * Hysteresis-guarded selection to avoid flapping between similarly fast nodes:
 * - Healthy & fast incumbent (< 350ms): keep unless challenger beats by >= 20% AND >= 50ms.
 * - Degraded incumbent (>= 350ms, e.g. 400ms): switch as soon as challenger beats by >= 15% AND >= 50ms.
 * - Severely stalled (> failoverLatencyMs) or errored: switch immediately to any healthy challenger.
 */
export function pickBestNodeWithHysteresis(
  nodes: ProxyNode[],
  currentNodeId?: string | null,
  failoverLatencyMs = 1500,
  degradedLatencyMs = DEGRADED_COUNTRY_LATENCY_MS
): ProxyNode | null {
  const challenger = pickFastestNode(nodes);
  if (!currentNodeId || !challenger || challenger.id === currentNodeId) {
    return challenger;
  }

  const current = nodes.find((n) => n.id === currentNodeId);
  if (!current || current.testError) return challenger;

  const currentRtt =
    typeof current.latencyMs === 'number' && current.latencyMs > 0
      ? current.latencyMs
      : typeof current.ewmaLatencyMs === 'number' && current.ewmaLatencyMs > 0
        ? current.ewmaLatencyMs
        : Number.POSITIVE_INFINITY;
  if (!Number.isFinite(currentRtt) || currentRtt > failoverLatencyMs) {
    return challenger;
  }

  const currentScore = computeNodeQualityScore(current);
  const challengerScore = computeNodeQualityScore(challenger);
  const ratioCutoff = currentRtt >= degradedLatencyMs ? 0.85 : 0.8;
  if (
    Number.isFinite(currentScore) &&
    !(challengerScore <= currentScore * ratioCutoff && currentScore - challengerScore >= 50)
  ) {
    return current;
  }

  return challenger;
}

/** Persisted-in-memory per-country winner, used to keep the auto fastest node stable. */
const countryWinners = new Map<string, string>();

export function getCountryWinnerId(code: string): string | undefined {
  return countryWinners.get(code);
}

export function setCountryWinnerId(code: string, nodeId: string | null): void {
  if (!code) return;
  if (nodeId) {
    countryWinners.set(code, nodeId);
  } else {
    countryWinners.delete(code);
  }
}

export function clearCountryWinners(): void {
  countryWinners.clear();
}

export function groupNodesByCountry(nodes: ProxyNode[]): CountryGroup[] {
  const map = new Map<string, { info: CountryInfo; nodes: ProxyNode[] }>();

  for (const node of nodes) {
    const info = detectNodeCountry(node);
    const bucket = map.get(info.code);
    if (bucket) {
      bucket.nodes.push(node);
    } else {
      map.set(info.code, { info, nodes: [node] });
    }
  }

  const groups: CountryGroup[] = [];
  for (const { info, nodes: list } of map.values()) {
    const sortedNodes = rankNodesByQuality(list);
    const fastestNode = pickFastestNode(sortedNodes);
    const testedCount = sortedNodes.filter(
      (n) => !n.testError && typeof n.latencyMs === 'number' && n.latencyMs > 0,
    ).length;
    const bestLatencyMs =
      fastestNode && !fastestNode.testError && typeof fastestNode.latencyMs === 'number' && fastestNode.latencyMs > 0
        ? fastestNode.latencyMs
        : null;

    groups.push({
      ...info,
      nodes: sortedNodes,
      fastestNode,
      bestLatencyMs,
      testedCount,
    });
  }

  return groups.sort((a, b) => {
    const la = a.fastestNode ? computeNodeQualityScore(a.fastestNode) : Number.MAX_SAFE_INTEGER;
    const lb = b.fastestNode ? computeNodeQualityScore(b.fastestNode) : Number.MAX_SAFE_INTEGER;
    if (la !== lb) return la - lb;
    return b.nodes.length - a.nodes.length;
  });
}

export function resolveTargetNode(
  nodes: ProxyNode[],
  targetId: string | undefined | null,
): ProxyNode | undefined {
  if (!targetId || targetId === 'direct' || targetId === 'block') return undefined;
  const code = extractCountryCode(targetId);
  if (code) {
    const matching = nodes.filter((n) => detectNodeCountry(n).code === code);
    if (matching.length === 0) return undefined;
    const winnerId = getCountryWinnerId(code);
    if (winnerId && matching.some((n) => n.id === winnerId)) {
      const chosen = pickBestNodeWithHysteresis(matching, winnerId);
      if (chosen && chosen.id !== winnerId) setCountryWinnerId(code, chosen.id);
      return chosen ?? undefined;
    }
    // No recorded winner yet: keep legacy behaviour (pure fastest pick).
    return pickFastestNode(matching) ?? undefined;
  }
  return nodes.find((n) => n.id === targetId);
}

export function formatTargetLabel(
  nodes: ProxyNode[],
  targetId: string | undefined | null,
): string {
  if (!targetId || targetId === 'direct') return '直连';
  if (targetId === 'block') return '拦截';
  const code = extractCountryCode(targetId);
  if (code) {
    const info = getCountryInfoByCode(code);
    return `${info.flag} ${info.name} (最快)`;
  }
  return nodes.find((n) => n.id === targetId)?.name ?? '节点已删除';
}
