import type { AppRouteRule, ProxyNode, TunDnsMode, TunSettings } from '../../shared/types';
import { defaultTunStackFor, isTunStack } from '../../shared/tunStack';
import {
  computeNodeQualityScore,
  detectNodeCountry,
  extractCountryCode,
  rankNodesByQuality,
  resolveTargetNode,
} from '../../shared/countryGroups';
import {
  isValidBase64Key32,
  isValidRealityPublicKey,
  normalizeRealityPublicKey,
  normalizeWsPathAndEarlyData,
} from '../parsers/proxyParser';

/**
 * sing-box v1.14 configuration builder.
 *
 * Schema notes (v1.14):
 *  - DNS servers are typed objects: `{ tag, type: "local" }`, `{ tag, type: "https", server, detour }`
 *    (DoH over TCP/443 so proxy nodes without UDP forwarding still resolve), and `{ tag, type: "fakeip", ... }`
 *    to bypass Windows `svchost.exe` DNS cache poisoning in TUN mode.
 *    The legacy `address` field is gone and MUST NOT be emitted.
 *  - Inbound `sniff` fields are gone; sniffing is a `route.rules` action: `{ "action": "sniff" }`.
 *  - `route.default_domain_resolver` must point at a DNS server tag.
 *  - Legacy `block` / `dns` outbound types are gone; reject via `{ "action": "reject" }` rules.
 */

export const LOCAL_DNS_TAG = 'local-dns';
export const FAKEIP_DNS_TAG = 'fakeip-dns';
export const CN_GEOIP_RULE_SET_TAG = 'geoip-cn';
export const CN_GEOSITE_RULE_SET_TAG = 'geosite-cn';
export const FAKEIP_INET4_RANGE = '198.18.0.0/15';
export const FAKEIP_INET6_RANGE = 'fc00::/18';
export const DIRECT_OUTBOUND_TAG = 'direct';
/** Prefix for kernel-side country groups (`auto-<COUNTRY>`). */
export const AUTO_GROUP_PREFIX = 'auto-';
/** Suffix for the inner kernel `urltest` outbound wrapped by an `auto-<COUNTRY>` selector. */
export const AUTO_URLTEST_SUFFIX = '-urltest';
export const TUN_INBOUND_TAG = 'tun-in';
export const TUN_INTERFACE_NAME = 'PrismXTUN';
export const LINUX_TUN_INTERFACE_NAME = 'prismx0';
export const TUN_GATEWAY_ADDRESS = '172.19.0.1/30';
export const TUN_GATEWAY_ADDRESS_V6 = 'fdfe:dcba:9876::1/126';
export const TUN_DNS_ADDRESS = '172.19.0.2';
export const MAC_DEFAULT_DIRECT_DNS = '223.5.5.5';
export const TUN_MTU = 9000;
export const URLTEST_GROUP_MAX_NODES = 10;
export const URLTEST_TOLERANCE_MS = 50;
export const COUNTRY_AUTO_PORT_START = 40001;

/**
 * CIDRs excluded from TUN route capture so coexisting overlay VPNs (Tailscale
 * CGNAT/ULA), APIPA link-local addresses, and LAN multicast/broadcast never
 * collide with PrismXTUN. FakeIP (`198.18.0.0/15`, `fc00::/18`) and private
 * RFC1918 LANs are intentionally NOT excluded here (LAN traffic is handled by
 * `privateDirectRule` so router DNS on port 53 can still be hijacked).
 */
export const TUN_ROUTE_EXCLUDE_ADDRESS: string[] = [
  '100.64.0.0/10',
  '169.254.0.0/16',
  '224.0.0.0/4',
  '255.255.255.255/32',
  'fd7a:115c:a1e0::/48',
  'fe80::/10',
  'ff00::/8',
];

/**
 * Major Mainland China ISP & cloud IPv6 supernets (APNIC / CNNIC allocations).
 * Apps with built-in HttpDNS or hardcoded endpoint lists (notably WeChat MMTLS
 * and image/video upload servers on China Unicom `2408:8756::/32` /
 * `2408:8706::/32`) dial raw IPv6 literals with no DNS query or TLS SNI.
 * Matching these supernets prevents raw domestic IPv6 traffic from leaking into
 * an overseas `route.final` proxy when `bypassCn` is enabled or Windows briefly
 * misses PID resolution.
 */
export const CN_IPV6_CIDRS: string[] = [
  '2408:8000::/20', // China Unicom (covers 2408:8706::/32, 2408:8756::/32)
  '2409:8000::/20', // China Mobile
  '240e::/18',      // China Telecom
  '240c::/20',      // CERNET
  '2402:4e00::/32', // Tencent Cloud CN
  '2400:3200::/32', // Alibaba Cloud CN
];

/**
 * Compact supplemental domestic suffix list used alongside the offline binary
 * `geosite-cn.srs` trie so we do not duplicate 188 overlapping domain suffixes
 * into every CN rule when `geosite-cn.srs` is loaded. Covers critical WeChat
 * and newer domestic PCDN/CDN suffixes that must always stay direct.
 */
export const CN_SUPPLEMENTAL_DOMAIN_SUFFIXES: string[] = [
  '.cn',
  'weixin.qq.com',
  'wx.qq.com',
  'qpic.cn',
  'qlogo.cn',
  'bilivideo.cn',
  'mcdn.bilivideo.cn',
  'szbdyd.com',
  'ksyuncdn.com',
  'kunluncan.com',
  'steamcontent.com',
  'steamserver.net',
  'cdnhwc1.com',
  'cdnhwc2.com',
];

export const CN_BYPASS_DOMAIN_SUFFIXES: string[] = [
  '.cn',
  // WeChat / Tencent ecosystem (login, payment, static assets, CDN)
  'qq.com',
  'weixin.qq.com',
  'weixin.com',
  'wechat.com',
  'wechatos.net',
  'tenpay.com',
  'tencent.com',
  'tencent-cloud.com',
  'tencent-cloud.net',
  'tencentcs.com',
  'tencentyun.com',
  'myqcloud.com',
  'qcloud.com',
  'qcloud.la',
  'qcloudcdn.com',
  'qcloudimg.com',
  'qpic.cn',
  'qlogo.cn',
  'gtimg.com',
  'gtimg.cn',
  'idqqimg.com',
  'weixinbridge.com',
  'servicewechat.com',
  'wxcloudrun.com',
  // `WeChatAppEx.exe` (mini-program/embedded browser) reports to
  // `report-online.sh.wxgateway.com`; without this suffix it falls through to
  // the catch-all FakeIP rule and the report dials a synthetic 198.18.x.x.
  'wxgateway.com',
  'cdntips.com',
  'cdntips.net',
  'cdn-go.cn',
  // WeChat Channels (视频号) & Tencent Live/VOD CDN domains
  'tlivecdn.com',
  'smtcdns.com',
  'smtcdns.net',
  'ovscdns.com',
  'ovscdns.net',
  'myapp.com',
  'sogou.com',
  // ByteDance / Douyin / Toutiao video CDN
  'douyin.com',
  'douyinvod.com',
  'douyinpic.com',
  'douyincdn.com',
  'bytedance.com',
  'bytedance.net',
  'byteimg.com',
  'bytefcdn.com',
  'bytecdntp.com',
  'bytednsdoc.com',
  'bytetos.com',
  'ibytedtos.com',
  'bytegoofy.com',
  'ibytedapm.com',
  'toutiao.com',
  'toutiaoimg.com',
  'toutiaostatic.com',
  'toutiaovod.com',
  'zijieapi.com',
  'snssdk.com',
  'pstatp.com',
  'zjcdn.com',
  'amemv.com',
  'ixigua.com',
  // Bilibili & domestic PCDN / video / image CDNs
  'bilibili.com',
  'hdslb.com',
  'bilivideo.com',
  'bilivideo.cn',
  'mcdn.bilivideo.cn',
  'szbdyd.com',
  'biliapi.net',
  'biliapi.com',
  'biliimg.com',
  'biligame.com',
  'biligame.net',
  'acgvideo.com',
  'acg.tv',
  'b23.tv',
  'iqiyi.com',
  'qy.net',
  'youku.com',
  'ykimg.com',
  'mgtv.com',
  'hunantv.com',
  'huya.com',
  'msstatic.com',
  'douyu.com',
  'kuaishou.com',
  'yximgs.com',
  'kwimgs.com',
  'sinaimg.cn',
  'weibo.cn',
  'weibo.com',
  'xhscdn.com',
  'xhscdn.net',
  'xiaohongshu.com',
  // Major domestic cloud & third-party CDN providers (Aliyun/Baidu/Huawei/Wangsu/Kingsoft/Qiniu/Upyun)
  'baidu.com',
  'bdstatic.com',
  'baidustatic.com',
  'bdydns.com',
  'baidupcs.com',
  'bcebos.com',
  'taobao.com',
  'taobaocdn.com',
  'tbcdn.cn',
  'tmall.com',
  'alicdn.com',
  'aliyun.com',
  'aliyuncs.com',
  'aliyuncdn.com',
  'alicloudccp.com',
  'alipay.com',
  'alipayobjects.com',
  'mmstat.com',
  'amap.com',
  'autonavi.com',
  'kunluncan.com',
  'kunlunsl.com',
  'kunlunar.com',
  'cdngslb.com',
  'ksyuncdn.com',
  'ks-cdn.com',
  'qingcdn.com',
  'qiniucdn.com',
  'qnssl.com',
  'clouddn.com',
  'cdnhwc1.com',
  'cdnhwc2.com',
  'cdnhwc3.com',
  'hc-cdn.com',
  'huaweicloud.com',
  'myhuaweicloud.com',
  'wsdvs.com',
  'wscdns.com',
  'wswebpic.com',
  'ourwebpic.com',
  'upyun.com',
  'upaiyun.com',
  'upyuncdn.com',
  'ctyun.cn',
  // E-commerce, office, gaming CDN, telecom & banks
  'jd.com',
  'jdcloud.com',
  '360buy.com',
  '360buyimg.com',
  'pinduoduo.com',
  'pddpic.com',
  'yangkeduo.com',
  '163.com',
  '163yun.com',
  '126.com',
  '126.net',
  'music.126.net',
  'netease.com',
  'netease.im',
  'zhihu.com',
  'xiaomi.com',
  'xiaomi.net',
  'mi.com',
  'mi-img.com',
  'mifile.cn',
  'huawei.com',
  'oppo.com',
  'vivo.com',
  'honor.com',
  'lenovo.com',
  'meituan.com',
  'dianping.com',
  'feishu.cn',
  'feishucdn.com',
  'larkoffice.com',
  'dingtalk.com',
  'dingtalkapps.com',
  'wps.cn',
  'wpscdn.cn',
  'kdocs.cn',
  'douban.com',
  'ctrip.com',
  'csdn.net',
  'gitee.com',
  'npmmirror.com',
  'steamcontent.com',
  'steamserver.net',
  '10086.cn',
  '10010.com',
  '189.cn',
  '12306.cn',
  'ccb.com',
  'cmbchina.com',
  'icbc.com.cn',
  'abchina.com',
  'boc.cn',
  'bankcomm.com',
];

/**
 * Well-known overseas / commonly DNS-poisoned domain suffixes.
 *
 * Used in two narrow places when `defaultOutbound === 'direct'`:
 *  1. In `real-ip` mode: Windows `svchost.exe` DNS queries for these domains use
 *     proxy DoH instead of ISP DNS, while unknown domestic CDNs stay on `local-dns`.
 *  2. In `fakeip` mode: rescues FakeIP connections whose Windows process lookup
 *     transiently returned empty (`unknown`), preventing 40s direct timeouts.
 */
export const OVERSEAS_PROXY_DNS_DOMAIN_SUFFIXES: string[] = [
  // Google / Gemini / YouTube / Android
  'google.com',
  'google.com.hk',
  'googleapis.com',
  'gstatic.com',
  'googleusercontent.com',
  'googlevideo.com',
  'ggpht.com',
  'gvt1.com',
  'gvt2.com',
  'gvt3.com',
  'withgoogle.com',
  'google-analytics.com',
  'googletagmanager.com',
  'googlesyndication.com',
  'googleadservices.com',
  'doubleclick.net',
  'gmail.com',
  'googlemail.com',
  'youtube.com',
  'youtu.be',
  'ytimg.com',
  'youtube-nocookie.com',
  'android.com',
  'chrome.com',
  'chromium.org',
  'firebaseio.com',
  'firebaseapp.com',
  'deepmind.com',
  'deepmind.google',
  'google.dev',
  'notebooklm.google',
  'antigravity.google',
  // AI platforms (OpenAI / Anthropic / Perplexity / xAI / HuggingFace / Cursor)
  'openai.com',
  'chatgpt.com',
  'oaistatic.com',
  'oaiusercontent.com',
  'anthropic.com',
  'claude.ai',
  'claude.com',
  'perplexity.ai',
  'x.ai',
  'grok.com',
  'huggingface.co',
  'hf.co',
  'cursor.sh',
  'cursor.com',
  'poe.com',
  'midjourney.com',
  'character.ai',
  'cohere.com',
  'mistral.ai',
  'groq.com',
  'openrouter.ai',
  // Developer & Cloud platforms
  'github.com',
  'githubusercontent.com',
  'githubassets.com',
  'github.io',
  'githubcopilot.com',
  'gitlab.com',
  'stackoverflow.com',
  'stackexchange.com',
  'docker.com',
  'docker.io',
  'cloudflare.com',
  'cloudflare-dns.com',
  'workers.dev',
  'pages.dev',
  'vercel.com',
  'vercel.app',
  'netlify.com',
  'npmjs.org',
  'npmjs.com',
  'pypi.org',
  'pythonhosted.org',
  'crates.io',
  'golang.org',
  'pkg.go.dev',
  'amazonaws.com',
  'notion.so',
  'notion.site',
  'figma.com',
  'linear.app',
  'slack.com',
  'slack-edge.com',
  // Messaging, social, media & knowledge
  'telegram.org',
  't.me',
  'tdesktop.com',
  'telegra.ph',
  'telesco.pe',
  'discord.com',
  'discord.gg',
  'discordapp.com',
  'discordapp.net',
  'twitter.com',
  'x.com',
  'twimg.com',
  't.co',
  'facebook.com',
  'fbcdn.net',
  'messenger.com',
  'instagram.com',
  'cdninstagram.com',
  'whatsapp.com',
  'whatsapp.net',
  'threads.net',
  'reddit.com',
  'redd.it',
  'redditstatic.com',
  'redditmedia.com',
  'wikipedia.org',
  'wikimedia.org',
  'wiktionary.org',
  'medium.com',
  'substack.com',
  'quora.com',
  'pinterest.com',
  'twitch.tv',
  'ttvnw.net',
  'spotify.com',
  'scdn.co',
  'netflix.com',
  'nflxvideo.net',
  'disneyplus.com',
  'hulu.com',
  'vimeo.com',
  'soundcloud.com',
  'bbc.com',
  'bbc.co.uk',
  'nytimes.com',
  'wsj.com',
  'bloomberg.com',
  'reuters.com',
  'theguardian.com',
  'economist.com',
  'dropbox.com',
  'onedrive.live.com',
  'steamcommunity.com',
  'steampowered.com',
  'pixiv.net',
  'pximg.net',
  'line.me',
  'line-scdn.net',
  'naver.com',
  'kakao.com',
  'v2ex.com',
  'archive.org',
  'proton.me',
  'protonmail.com',
];

export type SingboxLogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';

export interface SingboxLogConfig {
  level: SingboxLogLevel;
  timestamp: boolean;
  [key: string]: unknown;
}

export interface DnsServerConfig {
  tag: string;
  type: string;
  server?: string;
  server_port?: number;
  detour?: string;
  [key: string]: unknown;
}

export interface DnsRuleConfig {
  server?: string;
  action?: string;
  [key: string]: unknown;
}

export interface DnsConfig {
  servers: DnsServerConfig[];
  rules?: DnsRuleConfig[];
  final?: string;
  independent_cache?: boolean;
  [key: string]: unknown;
}

export interface InboundConfig {
  type: string;
  tag: string;
  listen?: string;
  listen_port?: number;
  interface_name?: string;
  address?: string[];
  mtu?: number;
  auto_route?: boolean;
  strict_route?: boolean;
  stack?: string;
  [key: string]: unknown;
}

export interface OutboundConfig {
  type: string;
  tag: string;
  [key: string]: unknown;
}

export interface RouteRuleConfig {
  action?: string;
  outbound?: string;
  inbound?: string[];
  protocol?: string | string[];
  ip_is_private?: boolean;
  [key: string]: unknown;
}

export interface RouteRuleSetConfig {
  type: 'local' | 'remote' | 'inline';
  tag: string;
  format?: 'binary' | 'source';
  path?: string;
  [key: string]: unknown;
}

export interface CnRuleSetPaths {
  geoipCnPath?: string;
  geositeCnPath?: string;
}

export interface RouteConfig {
  auto_detect_interface?: boolean;
  default_domain_resolver?: string;
  final: string;
  rules: RouteRuleConfig[];
  rule_set?: RouteRuleSetConfig[];
  [key: string]: unknown;
}

/** Clash-compatible control API exposed by sing-box `experimental.clash_api`. */
export interface SingboxClashApiOptions {
  externalController: string;
  secret?: string;
}

export interface SingboxClashApiConfig {
  external_controller: string;
  secret?: string;
}

export interface SingboxCacheFileConfig {
  enabled: boolean;
  path?: string;
  store_fakeip?: boolean;
}

export interface SingboxExperimentalConfig {
  clash_api?: SingboxClashApiConfig;
  cache_file?: SingboxCacheFileConfig;
}

export interface SingboxConfig {
  log: SingboxLogConfig;
  dns: DnsConfig;
  inbounds: InboundConfig[];
  endpoints?: OutboundConfig[];
  outbounds: OutboundConfig[];
  route: RouteConfig;
  experimental?: SingboxExperimentalConfig;
  [key: string]: unknown;
}

function buildLogConfig(level: SingboxLogLevel = 'info'): SingboxLogConfig {
  return { level, timestamp: true };
}

function isEndpointNode(node: ProxyNode): boolean {
  return String(node.singboxOutbound?.type || '').toLowerCase() === 'wireguard';
}

function isNativeUdpNode(node: ProxyNode): boolean {
  return node.protocol === 'hysteria2' || node.protocol === 'wireguard';
}

/**
 * Clone a parsed outbound/endpoint, force its deterministic per-node tag,
 * normalize WebSocket `?ed=` early data, and attach safe universal dial tuning
 * (`connect_timeout`, `tcp_keep_alive`, `udp_fragment`) for proxy outbounds.
 */
function toOutbound(node: ProxyNode): OutboundConfig {
  const outbound = (node.singboxOutbound ?? {}) as Record<string, unknown>;
  const base: Record<string, unknown> = { ...outbound, tag: `out-${node.id}` };

  if (!isEndpointNode(node)) {
    if (base.connect_timeout === undefined) base.connect_timeout = '5s';
    if (base.tcp_keep_alive === undefined) base.tcp_keep_alive = '60s';
    if (base.udp_fragment === undefined) base.udp_fragment = true;
  }

  const rawTransport = outbound.transport;
  if (
    rawTransport &&
    typeof rawTransport === 'object' &&
    !Array.isArray(rawTransport) &&
    String((rawTransport as Record<string, unknown>).type || '').toLowerCase() === 'ws'
  ) {
    const ws = rawTransport as Record<string, unknown>;
    if (typeof ws.path === 'string' && ws.max_early_data === undefined) {
      const wsMeta = normalizeWsPathAndEarlyData(
        ws.path,
        undefined,
        typeof ws.early_data_header_name === 'string' ? ws.early_data_header_name : undefined
      );
      if (wsMeta.maxEarlyData !== undefined) {
        base.transport = {
          ...ws,
          path: wsMeta.path,
          max_early_data: wsMeta.maxEarlyData,
          early_data_header_name: wsMeta.earlyDataHeaderName || 'Sec-WebSocket-Protocol',
        };
      }
    }
  }
  const rawTls = outbound.tls;
  if (rawTls && typeof rawTls === 'object' && !Array.isArray(rawTls)) {
    const tlsObj = rawTls as Record<string, unknown>;
    const rawReality = tlsObj.reality;
    if (rawReality && typeof rawReality === 'object' && !Array.isArray(rawReality)) {
      const realityObj = rawReality as Record<string, unknown>;
      if (realityObj.enabled && typeof realityObj.public_key === 'string') {
        const nextReality: Record<string, unknown> = {
          ...realityObj,
          public_key: normalizeRealityPublicKey(realityObj.public_key),
        };
        if (
          typeof nextReality.short_id === 'string' &&
          nextReality.short_id.trim().length > 0 &&
          !/^[0-9a-fA-F]{1,16}$/.test(nextReality.short_id.trim())
        ) {
          delete nextReality.short_id;
        }
        base.tls = { ...tlsObj, reality: nextReality };
      }
    }
  }
  return base as unknown as OutboundConfig;
}

/**
 * Validate critical cryptographic and endpoint fields before emitting a saved
 * ProxyNode into sing-box config so one corrupt subscription node cannot fail
 * `sing-box check` for every other node. Returns `null` when valid.
 */
export function validateOutboundNodeForSingbox(node: ProxyNode): string | null {
  if (!node || !node.singboxOutbound || typeof node.singboxOutbound !== 'object') {
    return '缺少 singboxOutbound 配置';
  }
  const outbound = node.singboxOutbound as Record<string, unknown>;
  const type = typeof outbound.type === 'string' ? outbound.type.trim().toLowerCase() : '';
  if (!type) return '缺少 outbound type';

  const tls = outbound.tls;
  if (tls && typeof tls === 'object' && !Array.isArray(tls)) {
    const reality = (tls as Record<string, unknown>).reality;
    if (reality && typeof reality === 'object' && !Array.isArray(reality)) {
      const realityObj = reality as Record<string, unknown>;
      if (realityObj.enabled) {
        const pub = typeof realityObj.public_key === 'string' ? realityObj.public_key : '';
        if (!pub || !isValidRealityPublicKey(pub)) {
          return '无效的 Reality public_key（非合法 32 字节 Base64URL）';
        }
      }
    }
  }

  if (type === 'wireguard') {
    if (typeof outbound.private_key === 'string' && !isValidBase64Key32(outbound.private_key)) {
      return '无效的 WireGuard 密钥（非合法 32 字节 Base64）';
    }
    const peers = Array.isArray(outbound.peers) ? outbound.peers : [];
    for (const peer of peers) {
      if (peer && typeof peer === 'object') {
        const pk = (peer as Record<string, unknown>).public_key;
        if (typeof pk === 'string' && !isValidBase64Key32(pk)) {
          return '无效的 WireGuard 密钥（非合法 32 字节 Base64）';
        }
      }
    }
    return null;
  }

  if (outbound.server_port !== undefined) {
    const server = typeof outbound.server === 'string' ? outbound.server.trim() : '';
    const port = Number(outbound.server_port);
    if (!server) return '缺少服务器地址';
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return '无效的服务器端口';
    }
  }

  return null;
}

function splitEndpointsAndOutbounds(nodes: ProxyNode[]): {
  endpoints: OutboundConfig[];
  outbounds: OutboundConfig[];
} {
  const endpoints: OutboundConfig[] = [];
  const outbounds: OutboundConfig[] = [{ type: 'direct', tag: DIRECT_OUTBOUND_TAG }];
  for (const node of nodes) {
    if (isEndpointNode(node)) {
      endpoints.push(toOutbound(node));
    } else {
      outbounds.push(toOutbound(node));
    }
  }
  return { endpoints, outbounds };
}

function targetNodeIdOf(rule: AppRouteRule): string {
  return typeof rule.targetNodeId === 'string' ? rule.targetNodeId : '';
}

/**
 * sing-box evaluates `route.rules` (and `dns.rules`) in order and stops at the
 * first match. A broad `process_name` rule therefore has to come *after* the
 * precise `process_path` rules, otherwise one "Antigravity.exe"-style rule
 * swallows every instance of an executable that exists in several install
 * locations (e.g. one copy per Windows user profile).
 */
function matchSpecificity(rule: AppRouteRule): number {
  return rule.matchType === 'process_path' ? 0 : 1;
}

const WECHAT_SHARED_COMPANIONS: readonly string[] = [
  'WeChatAppEx.exe',
  'wechatappex.exe',
  'WeixinExt.exe',
  'weixinext.exe',
  'WeixinUpdate.exe',
  'weixinupdate.exe',
  'WeChatUtility.exe',
  'WeChatPlayer.exe',
  'WeChatOCR.exe',
  'finderlive.exe',
  'finderliveobs.exe',
  'WxgameDaemon.exe',
  'WeixinShare.exe',
  'shareSender.exe',
];

const MUMU_SHARED_COMPANIONS: readonly string[] = [
  'MuMuVMMHeadless.exe',
  'MuMuNxDevice.exe',
  'NemuHeadless.exe',
  'NemuShell.exe',
];

const COMPANION_PROCESS_NAMES: Record<string, string[]> = {
  'antigravity.exe': ['language_server.exe', 'language_server_windows_x64.exe'],
  'antigravity': ['language_server', 'language_server_macos_arm64', 'language_server_linux_x64'],
  'weixin.exe': [...WECHAT_SHARED_COMPANIONS, 'WeChat.exe'],
  'wechat.exe': [...WECHAT_SHARED_COMPANIONS, 'Weixin.exe'],
  'qq.exe': ['QQExternal.exe', 'QQPlayer.exe', 'QQScreenShot.exe'],
  'bilibili.exe': ['哔哩哔哩.exe', 'bili-helper.exe', 'bilibili-updater.exe'],
  '哔哩哔哩.exe': ['bilibili.exe', 'bili-helper.exe', 'bilibili-updater.exe'],
  'mumunxmain.exe': [...MUMU_SHARED_COMPANIONS],
  'mumuplayer.exe': [...MUMU_SHARED_COMPANIONS],
  'nemudisplay.exe': [...MUMU_SHARED_COMPANIONS],
  'gemini.exe': ['chrome_proxy.exe'],
  'chrome.exe': ['chrome_proxy.exe', 'elevation_service.exe'],
  'msedge.exe': ['msedge_proxy.exe', 'elevation_service.exe'],
  'steam.exe': ['steamwebhelper.exe', 'steamservice.exe'],
  'steam': ['steamwebhelper'],
  'safari': [
    'com.apple.WebKit.Networking',
    'com.apple.WebKit.WebContent',
    'com.apple.Safari.SafeBrowsing.Service',
    'nsurlsessiond',
  ],
  'mail': [
    'maild',
    'accountsd',
    'com.apple.WebKit.Networking',
    'nsurlsessiond',
    'com.apple.internetaccounts',
    'com.apple.MailServiceAgent',
  ],
  'calendar': ['CalendarAgent', 'accountsd', 'nsurlsessiond', 'com.apple.internetaccounts'],
  'contacts': ['AddressBookSourceSync', 'accountsd', 'nsurlsessiond', 'com.apple.internetaccounts'],
  'app store': ['appstored', 'storeaccountd', 'nsurlsessiond', 'com.apple.WebKit.Networking'],
};

/**
 * External helper processes that live OUTSIDE an app's own install directory /
 * `.app` bundle (e.g. WeChat's `WeChatAppEx.exe` / XPlugin binaries under
 * `%APPDATA%\Tencent\xwechat\...`, MuMu's `MuMuVMMHeadless.exe` hypervisor in
 * `C:\Program Files\MuMuVMMVbox\...`, Antigravity's language server, Steam's
 * web helper, macOS XPC services).
 * Only app-specific, unambiguous helper names belong here so unrelated apps are
 * never hijacked.
 */
const EXTERNAL_COMPANION_PROCESS_NAMES: Record<string, string[]> = {
  'antigravity.exe': ['language_server.exe', 'language_server_windows_x64.exe'],
  'weixin.exe': [...WECHAT_SHARED_COMPANIONS, 'WeChat.exe'],
  'wechat.exe': [...WECHAT_SHARED_COMPANIONS, 'Weixin.exe'],
  'qq.exe': ['QQExternal.exe', 'QQPlayer.exe', 'QQScreenShot.exe'],
  'bilibili.exe': ['哔哩哔哩.exe', 'bili-helper.exe', 'bilibili-updater.exe'],
  '哔哩哔哩.exe': ['bilibili.exe', 'bili-helper.exe', 'bilibili-updater.exe'],
  'mumunxmain.exe': [...MUMU_SHARED_COMPANIONS],
  'mumuplayer.exe': [...MUMU_SHARED_COMPANIONS],
  'nemudisplay.exe': [...MUMU_SHARED_COMPANIONS],
  'gemini.exe': ['chrome_proxy.exe'],
  'chrome.exe': ['chrome_proxy.exe'],
  'msedge.exe': ['msedge_proxy.exe'],
  'steam.exe': ['steamwebhelper.exe'],
  'safari': [
    'com.apple.WebKit.Networking',
    'com.apple.WebKit.WebContent',
    'com.apple.Safari.SafeBrowsing.Service',
    'nsurlsessiond',
  ],
  'mail': [
    'maild',
    'accountsd',
    'com.apple.WebKit.Networking',
    'nsurlsessiond',
    'com.apple.internetaccounts',
    'com.apple.MailServiceAgent',
  ],
  'calendar': ['CalendarAgent', 'accountsd', 'nsurlsessiond', 'com.apple.internetaccounts'],
  'contacts': ['AddressBookSourceSync', 'accountsd', 'nsurlsessiond', 'com.apple.internetaccounts'],
  'app store': ['appstored', 'storeaccountd', 'nsurlsessiond', 'com.apple.WebKit.Networking'],
};

/**
 * Cross-directory path regexes for apps whose dynamically downloaded plugins or
 * companion hypervisors execute outside their main install directory (e.g.
 * WeChat 4.x `%APPDATA%\Tencent\xwechat\XPlugin\...`, QQNT plugins under
 * `%APPDATA%\Tencent\QQ\...`, MuMu sibling `nx_device` and `MuMuVMMVbox`).
 * Emitted at tier 2 so explicit higher-priority rules always take precedence.
 */
const COMPANION_PATH_REGEXES: Record<string, string[]> = {
  'weixin.exe': ['(?i)\\\\Tencent\\\\(?:xwechat|WeChat)\\\\'],
  'wechat.exe': ['(?i)\\\\Tencent\\\\(?:xwechat|WeChat)\\\\'],
  'qq.exe': ['(?i)\\\\Tencent\\\\QQ\\\\'],
  'mumunxmain.exe': ['(?i)\\\\Netease\\\\MuMu\\\\', '(?i)\\\\MuMuVMMVbox\\\\'],
  'mumuplayer.exe': ['(?i)\\\\Netease\\\\MuMu\\\\', '(?i)\\\\MuMuVMMVbox\\\\'],
  'nemudisplay.exe': ['(?i)\\\\Netease\\\\MuMu\\\\', '(?i)\\\\MuMuVMMVbox\\\\'],
};

const compiledCompanionRegexCache = new Map<string, RegExp>();

function matchesSingboxPathRegex(processPath: string, singboxPattern: string): boolean {
  if (!processPath || !singboxPattern) return false;
  let compiled = compiledCompanionRegexCache.get(singboxPattern);
  if (!compiled) {
    const caseInsensitive = singboxPattern.startsWith('(?i)');
    const body = caseInsensitive ? singboxPattern.slice(4) : singboxPattern;
    compiled = new RegExp(body, caseInsensitive ? 'i' : undefined);
    compiledCompanionRegexCache.set(singboxPattern, compiled);
  }
  return compiled.test(processPath.replace(/\//g, '\\'));
}

export function companionPathRegexes(matchValue: string): string[] {
  const base = processBasename((matchValue ?? '').trim()).toLowerCase();
  if (!base) return [];
  return COMPANION_PATH_REGEXES[base] ?? [];
}

const GENERIC_SHARED_DIRS_RE =
  /^[a-z]:\\(?:|windows|windows\\system32|windows\\syswow64|windows\\system32\\windowspowershell\\v1\.0|program files|program files \(x86\)|programdata|programdata\\chocolatey\\bin|temp|tmp|users\\[^\\]+|users\\[^\\]+\\(?:desktop|downloads|documents|scoop\\shims|\.cargo\\bin|appdata|appdata\\local|appdata\\local\\programs|appdata\\local\\temp|appdata\\roaming))$/i;

const POSIX_GENERIC_DIRS_RE =
  /^\/(?:|bin|sbin|usr|usr\/bin|usr\/sbin|usr\/local|usr\/local\/bin|usr\/local\/sbin|opt|Applications|System\/Applications|tmp|var\/tmp|home\/[^/]+|Users\/[^/]+|Users\/[^/]+\/Applications)$/i;

interface EmittedRuleMatch {
  tier: 0 | 1 | 2;
  prefixLen: number;
  match: RouteRuleConfig;
  rawPath?: string;
  dirPrefix?: DedicatedAppDirPrefix;
  basenames?: string[];
  companionRegexes?: string[];
}

export interface DedicatedAppDirPrefix {
  /** Directory prefix including the trailing separator, e.g. `C:\Apps\Foo\` or `/Applications/Foo.app/`. */
  prefix: string;
  /** Original directory length, used for longest-prefix precedence. */
  prefixLen: number;
  /** Windows install dirs are matched case-insensitively by sing-box's `(?i)` regex. */
  caseInsensitive: boolean;
}

/**
 * Version-looking install directory segments: `app-1.24.1` (Gemini / Electron
 * auto-updaters), `123.0.6312.86` (Chrome's `Application\<version>`),
 * `2.3.1-beta.2`, `v2.3`.
 */
const VERSION_SEGMENT_RE =
  /^(?:app-)?v?\d+(?:[._]\d+)+(?:[-+][0-9A-Za-z._-]+)?$/i;

function isVersionSegment(segment: string): boolean {
  return VERSION_SEGMENT_RE.test(segment);
}

/**
 * Drops trailing version directory segments from a Windows install dir.
 *
 * Electron/Chrome auto-updaters install into a fresh versioned folder on every
 * update (`…\Google\Gemini\app-1.24.1\` -> `…\Google\Gemini\app-1.26.0\`,
 * `…\Chrome\Application\123.0.6312.86\`). A rule pinned to the old full path
 * then stops matching the new binary, silently falls back to the default
 * outbound, and the app behaves as if it has no network -- which is exactly how
 * "Gemini 昨天还好好的，今天突然离线" happens. Stripping the version makes the
 * derived install-dir prefix survive updates.
 */
function stripVersionedTail(dir: string): string | null {
  const parts = dir.split('\\');
  let index = parts.length - 1;
  let stripped = false;
  while (index > 0 && isVersionSegment(parts[index] ?? '')) {
    index -= 1;
    stripped = true;
  }
  if (!stripped) return null;
  const next = parts.slice(0, index + 1).join('\\');
  // Never collapse to a drive root (`C:`) or an empty prefix.
  return next.length > 2 ? next : null;
}

/**
 * When a rule pins an app by its full `process_path` inside a dedicated install
 * folder or macOS `.app` bundle, match helper subprocesses inside that folder
 * too (e.g. Electron workers or `resources\bin\language_server.exe`), while
 * refusing shared system/temp/package-manager roots.
 *
 * A trailing version directory is stripped first (see `stripVersionedTail`), so
 * the prefix keeps matching after the app updates itself in place.
 *
 * Exported so the live connection matcher in `clashApiClient` can apply the
 * exact same tier-1 precedence without duplicating the (subtle) directory rules.
 */
export function extractDedicatedAppDirPrefix(exePath: string): DedicatedAppDirPrefix | null {
  if (!exePath) return null;

  if (/^[a-zA-Z]:[\\/]/.test(exePath)) {
    const normalized = exePath.replace(/\//g, '\\');
    const lastSep = normalized.lastIndexOf('\\');
    if (lastSep <= 2) return null;
    let dir = normalized.slice(0, lastSep).replace(/\\+$/, '');
    if (!dir) return null;
    dir = stripVersionedTail(dir) ?? dir;
    if (GENERIC_SHARED_DIRS_RE.test(dir)) return null;
    return { prefix: `${dir}\\`, prefixLen: dir.length, caseInsensitive: true };
  }

  if (exePath.startsWith('/')) {
    const normalized = exePath.replace(/\/+$/, '');
    const appIdx = normalized.toLowerCase().indexOf('.app/');
    if (appIdx > 0) {
      const bundleRoot = normalized.slice(0, appIdx + 4);
      return { prefix: `${bundleRoot}/`, prefixLen: bundleRoot.length, caseInsensitive: false };
    }
    const lastSlash = normalized.lastIndexOf('/');
    if (lastSlash <= 0) return null;
    const dir = normalized.slice(0, lastSlash);
    if (!dir || POSIX_GENERIC_DIRS_RE.test(dir)) return null;
    if (!/^\/(?:opt|usr\/lib|usr\/libexec|snap|home\/[^/]+\/(?:\.local\/share|Applications|opt)|Users\/[^/]+\/Applications)\/[^/]+/i.test(dir)) {
      return null;
    }
    return { prefix: `${dir}/`, prefixLen: dir.length, caseInsensitive: false };
  }

  return null;
}

function extractDedicatedAppDirRegex(exePath: string): {
  regex: string;
  prefixLen: number;
  prefix: string;
  caseInsensitive: boolean;
} | null {
  const info = extractDedicatedAppDirPrefix(exePath);
  if (!info) return null;
  const escapedPrefix = escapeRegExpLiteral(info.prefix);
  return {
    regex: info.caseInsensitive ? `(?i)^${escapedPrefix}` : `^${escapedPrefix}`,
    prefixLen: info.prefixLen,
    prefix: info.prefix,
    caseInsensitive: info.caseInsensitive,
  };
}

function escapeRegExpLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** APFS firmlink root under which `/Applications/...` is also visible on modern macOS. */
const MAC_DATA_VOLUME_ROOT = '/System/Volumes/Data';

/** Safari ships from a Cryptex on recent macOS instead of the normal Applications folder. */
const MAC_SAFARI_CRYPTEX_PREFIXES = [
  '/System/Volumes/Preboot/Cryptexes/App/System/Applications/Safari.app/',
  '/System/Cryptexes/App/System/Applications/Safari.app/',
];

/**
 * Extra macOS prefixes that address the same application bundle as `prefix`.
 *
 * Shared by the config emitter (`buildRuleMatches`) and the live connection
 * matcher (`matchRuleToProcess`) so the two can never drift apart. Safari's
 * Cryptex aliases are only emitted for the generated regex: the live matcher
 * already routes the corresponding XPC helper processes by `process_name`
 * (tier 2), and matching the bundle path there would incorrectly promote them
 * to the install-dir tier.
 */
export function macProcessPathAliases(
  prefix: string,
  options?: { includeSafariCryptex?: boolean },
): string[] {
  if (!prefix) return [];
  const aliases: string[] = [];
  if (prefix.startsWith('/Applications/') || prefix.startsWith('/System/Applications/')) {
    aliases.push(`${MAC_DATA_VOLUME_ROOT}${prefix}`);
  }
  if (
    options?.includeSafariCryptex &&
    (prefix === '/Applications/Safari.app/' || prefix === '/System/Applications/Safari.app/')
  ) {
    aliases.push(...MAC_SAFARI_CRYPTEX_PREFIXES);
  }
  return aliases;
}

/** Helper subprocesses that belong to a well-known app (matched by `process_name`). */
export function companionProcessNames(matchValue: string): string[] {
  const lower = (matchValue ?? '').trim().toLowerCase();
  if (!lower) return [];
  return COMPANION_PROCESS_NAMES[lower] ?? [];
}

export interface RuleProcessMatch {
  tier: 0 | 1 | 2;
  prefixLen: number;
}

function processBasename(value: string): string {
  const normalized = value.replace(/\\/g, '/');
  const lastSlash = normalized.lastIndexOf('/');
  return lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized;
}

/**
 * Pure single-rule matcher that mirrors the emitted sing-box precedence:
 *   tier 0: exact `process_path` (raw path plus the lower-case alias used for Windows)
 *   tier 1: dedicated install-dir prefix from `process_path`
 *   tier 2: `process_name` plus companion helper names (case-insensitive)
 *
 * Callers that evaluate a whole rule list must pick the best result with the same
 * ordering as `buildTunConfig`: tier ascending, then tier-1 prefix length descending.
 */
export function matchRuleToProcess(
  rule: AppRouteRule,
  processPath: string,
  processName: string
): RuleProcessMatch | null {
  if (!rule || rule.enabled === false) return null;
  const raw = (rule.matchValue ?? '').trim();
  if (!raw) return null;
  const path = (processPath ?? '').trim();
  const name = (processName ?? '').trim();

  if (rule.matchType === 'process_name') {
    const candidate = processBasename(name).toLowerCase();
    if (candidate) {
      const values = new Set<string>([raw.toLowerCase()]);
      for (const companion of companionProcessNames(raw)) {
        values.add(companion.toLowerCase());
      }
      if (values.has(candidate)) return { tier: 2, prefixLen: 0 };
    }
    if (path) {
      const pathRegexes = companionPathRegexes(raw);
      if (pathRegexes.some((pattern) => matchesSingboxPathRegex(path, pattern))) {
        return { tier: 2, prefixLen: 0 };
      }
    }
    return null;
  }

  if (rule.matchType !== 'process_path') return null;

  // Tier 0: the exact path values emitted by `buildRuleMatches`.
  const isWinPath = /^[a-zA-Z]:[\\/]/.test(raw) || process.platform === 'win32';
  const lowerRaw = raw.toLowerCase();
  if (path === raw) return { tier: 0, prefixLen: raw.length };
  if (isWinPath && lowerRaw !== raw && path === lowerRaw) return { tier: 0, prefixLen: raw.length };

  // Tier 1: helper binaries inside the same dedicated install directory.
  const dir = extractDedicatedAppDirPrefix(raw);
  if (dir && path) {
    const candidate = dir.caseInsensitive ? path.replace(/\//g, '\\').toLowerCase() : path;
    const prefixes = [dir.prefix, ...macProcessPathAliases(dir.prefix)].map((prefix) =>
      dir.caseInsensitive ? prefix.toLowerCase() : prefix,
    );
    if (prefixes.some((prefix) => candidate.startsWith(prefix))) {
      return { tier: 1, prefixLen: dir.prefixLen };
    }
  }

  // Tier 2: external OS daemon helpers mapped by executable basename (e.g. Safari -> WebKit Networking XPC)
  // or cross-directory companion plugin/hypervisor paths (e.g. WeChat XPlugin, MuMuVMMVbox).
  const externalCompanions = EXTERNAL_COMPANION_PROCESS_NAMES[processBasename(raw).toLowerCase()];
  if (externalCompanions && externalCompanions.length > 0) {
    const candidate = processBasename(name).toLowerCase();
    if (candidate && externalCompanions.some((c) => c.toLowerCase() === candidate)) {
      return { tier: 2, prefixLen: 0 };
    }
  }
  if (path) {
    const pathRegexes = companionPathRegexes(raw);
    if (pathRegexes.some((pattern) => matchesSingboxPathRegex(path, pattern))) {
      return { tier: 2, prefixLen: 0 };
    }
  }

  return null;
}

function buildRuleMatches(rule: AppRouteRule): EmittedRuleMatch[] {
  const raw = (rule.matchValue ?? '').trim();
  if (rule.matchType === 'process_name') {
    const lower = raw.toLowerCase();
    const companions = companionProcessNames(raw);
    const seen = new Set<string>();
    const values: string[] = [];
    for (const candidate of [raw, lower, ...companions]) {
      if (candidate && !seen.has(candidate)) {
        seen.add(candidate);
        values.push(candidate);
      }
    }
    const basenames = [...new Set(values.map((v) => processBasename(v).toLowerCase()).filter(Boolean))];
    const matches: EmittedRuleMatch[] = [
      { tier: 2, prefixLen: 0, match: { process_name: values }, basenames },
    ];
    const pathRegexes = companionPathRegexes(raw);
    if (pathRegexes.length > 0) {
      matches.push({
        tier: 2,
        prefixLen: 0,
        match: { process_path_regex: pathRegexes },
        companionRegexes: pathRegexes,
        basenames: [],
      });
    }
    return matches;
  }

  // Windows paths are case-insensitive for the OS, but sing-box compares the
  // resolved image path literally (verified on 1.14.7: an upper-cased path never
  // matches). Emit a lower-cased alias so hand-typed Windows paths keep working.
  const lowerPath = raw.toLowerCase();
  const isWinPath = /^[a-zA-Z]:[\\/]/.test(raw) || process.platform === 'win32';
  const pathValues = isWinPath && lowerPath && lowerPath !== raw ? [raw, lowerPath] : [raw];
  const baseName = processBasename(raw).toLowerCase();
  const matches: EmittedRuleMatch[] = [
    {
      tier: 0,
      prefixLen: raw.length,
      match: { [rule.matchType]: pathValues },
      rawPath: isWinPath ? raw.replace(/\//g, '\\').toLowerCase() : raw,
      basenames: baseName ? [baseName] : [],
    },
  ];
  const dirInfo = extractDedicatedAppDirRegex(raw);
  if (dirInfo) {
    const regexes = [dirInfo.regex];
    for (const alias of macProcessPathAliases(dirInfo.prefix, { includeSafariCryptex: true })) {
      regexes.push(`^${escapeRegExpLiteral(alias)}`);
    }
    matches.push({
      tier: 1,
      prefixLen: dirInfo.prefixLen,
      match: { process_path_regex: regexes },
      dirPrefix: {
        prefix: dirInfo.prefix,
        prefixLen: dirInfo.prefixLen,
        caseInsensitive: dirInfo.caseInsensitive,
      },
      basenames: baseName ? [baseName] : [],
    });
  }
  const externalCompanions = EXTERNAL_COMPANION_PROCESS_NAMES[baseName] ?? [];
  if (externalCompanions.length > 0) {
    const compBasenames = [
      ...new Set(externalCompanions.map((c) => processBasename(c).toLowerCase()).filter(Boolean)),
    ];
    matches.push({
      tier: 2,
      prefixLen: 0,
      match: { process_name: externalCompanions },
      basenames: compBasenames,
    });
  }
  const pathRegexes = companionPathRegexes(raw);
  if (pathRegexes.length > 0) {
    matches.push({
      tier: 2,
      prefixLen: 0,
      match: { process_path_regex: pathRegexes },
      companionRegexes: pathRegexes,
      basenames: [],
    });
  }
  return matches;
}

const PROTOCOL_DIVERSITY_ORDER: readonly string[] = [
  'hysteria2',
  'vless',
  'trojan',
  'vmess',
  'shadowsocks',
  'wireguard',
  'socks',
  'http',
];

function isUntestedHealthy(node: ProxyNode): boolean {
  return !node.testError && !Number.isFinite(computeNodeQualityScore(node));
}

/**
 * Selects up to `maxNodes` healthy members for a country `auto-<CODE>` urltest
 * group with protocol diversity and untested-node exploration guarantees:
 *
 *  1. Up to 2 best `hysteria2` nodes (tested or untested) so fast UDP/QUIC
 *     nodes are never crowded out by slow tested TCP/VLESS nodes.
 *  2. At least 1 best node per remaining distinct protocol present in the country.
 *  3. Up to 2 untested healthy nodes (preferring high-throughput protocols) so
 *     sing-box's kernel urltest can discover fast untested candidates automatically.
 *  4. Fill remaining slots by overall composite quality score (`rankNodesByQuality`).
 *  5. Sort deterministically by node ID so intra-group latency fluctuations do
 *     not churn the generated sing-box JSON fingerprint.
 */
export function selectUrltestGroupMembers(
  healthyNodes: readonly ProxyNode[],
  maxNodes = URLTEST_GROUP_MAX_NODES,
  options?: { stableSortById?: boolean }
): ProxyNode[] {
  const stableSortById = options?.stableSortById !== false;
  const ranked = rankNodesByQuality(healthyNodes.filter((n) => !n.testError));
  if (ranked.length <= maxNodes) {
    return stableSortById
      ? [...ranked].sort((a, b) => a.id.localeCompare(b.id))
      : [...ranked];
  }

  const selected: ProxyNode[] = [];
  const selectedIds = new Set<string>();
  const pick = (node: ProxyNode | undefined): boolean => {
    if (!node || selectedIds.has(node.id) || selected.length >= maxNodes) return false;
    selectedIds.add(node.id);
    selected.push(node);
    return true;
  };

  // 1. Reserve up to 2 slots for Hysteria2 (tested fastest first, else untested).
  const hy2Nodes = ranked.filter((n) => n.protocol === 'hysteria2');
  for (const node of hy2Nodes.slice(0, 2)) {
    pick(node);
  }

  // 2. Ensure protocol diversity: at least 1 best node from every other protocol present.
  for (const proto of PROTOCOL_DIVERSITY_ORDER) {
    if (proto === 'hysteria2') continue;
    const candidate = ranked.find((n) => n.protocol === proto && !selectedIds.has(n.id));
    pick(candidate);
  }

  // 3. Reserve up to 2 untested exploration slots so untested fast nodes can enter urltest.
  const untestedAlready = selected.filter(isUntestedHealthy).length;
  const untestedBudget = Math.max(0, 2 - untestedAlready);
  if (untestedBudget > 0) {
    const untestedPool = ranked
      .filter((n) => isUntestedHealthy(n) && !selectedIds.has(n.id))
      .sort((a, b) => {
        const pa = PROTOCOL_DIVERSITY_ORDER.indexOf(a.protocol);
        const pb = PROTOCOL_DIVERSITY_ORDER.indexOf(b.protocol);
        return (pa < 0 ? 99 : pa) - (pb < 0 ? 99 : pb);
      });
    for (const node of untestedPool.slice(0, untestedBudget)) {
      pick(node);
    }
  }

  // 4. Fill remaining slots with the overall best quality-ranked nodes.
  for (const node of ranked) {
    if (selected.length >= maxNodes) break;
    pick(node);
  }

  return stableSortById
    ? selected.sort((a, b) => a.id.localeCompare(b.id))
    : rankNodesByQuality(selected);
}

function buildExperimentalConfig(options?: {
  clashApi?: SingboxClashApiOptions;
  cacheFilePath?: string;
}): Pick<SingboxConfig, 'experimental'> {
  const externalController = options?.clashApi?.externalController?.trim();
  const cacheFilePath = options?.cacheFilePath?.trim();
  if (!externalController && !cacheFilePath) return {};
  const secret = options?.clashApi?.secret;
  const experimental: SingboxExperimentalConfig = {};
  if (externalController) {
    experimental.clash_api = {
      external_controller: externalController,
      ...(secret ? { secret } : {}),
    };
  }
  if (cacheFilePath) {
    experimental.cache_file = {
      enabled: true,
      path: cacheFilePath,
      store_fakeip: true,
    };
  }
  return { experimental };
}

/**
 * Deterministic loopback mixed-inbound port per country for countries with 2+ healthy nodes.
 * Enables built-in browser tabs using `country:<CODE>` to ride kernel-native `urltest` groups.
 */
export function computeCountryAutoPorts(nodes: ProxyNode[]): Map<string, number> {
  const result = new Map<string, number>();
  const safeNodes = Array.isArray(nodes) ? nodes : [];
  const usedPorts = new Set<number>(safeNodes.map((n) => n.localPort));
  const counts = new Map<string, number>();

  for (const node of safeNodes) {
    if (node.testError) continue;
    const code = detectNodeCountry(node).code;
    if (!code) continue;
    counts.set(code, (counts.get(code) ?? 0) + 1);
  }

  let nextPort = COUNTRY_AUTO_PORT_START;
  for (const code of [...counts.keys()].sort()) {
    if ((counts.get(code) ?? 0) < 2) continue;
    while (usedPorts.has(nextPort)) {
      nextPort += 1;
    }
    usedPorts.add(nextPort);
    result.set(code, nextPort);
    nextPort += 1;
  }

  return result;
}

/**
 * Browser-core config: one `mixed` inbound per node, each pinned to its own outbound,
 * plus optional per-country kernel `urltest` groups on dedicated loopback ports (40001+).
 */
export function buildBrowserConfig(
  nodes: ProxyNode[],
  options?: { clashApi?: SingboxClashApiOptions; enableCountryUrltest?: boolean }
): SingboxConfig {
  const safeNodes = (Array.isArray(nodes) ? nodes : []).filter(
    (node) => validateOutboundNodeForSingbox(node) === null
  );

  const inbounds: InboundConfig[] = safeNodes.map((node) => ({
    type: 'mixed',
    tag: `in-${node.id}`,
    listen: '127.0.0.1',
    listen_port: node.localPort,
  }));

  const { endpoints, outbounds } = splitEndpointsAndOutbounds(safeNodes);

  const routeRules: RouteRuleConfig[] = [
    { action: 'sniff' },
    { ip_cidr: ['::/0'], action: 'reject' },
    ...safeNodes.map((node) => ({
      inbound: [`in-${node.id}`],
      outbound: `out-${node.id}`,
    })),
  ];

  if (options?.enableCountryUrltest) {
    const autoPorts = computeCountryAutoPorts(safeNodes);
    for (const [code, port] of autoPorts.entries()) {
      const topNodes = selectUrltestGroupMembers(
        safeNodes.filter((n) => !n.testError && detectNodeCountry(n).code === code),
        URLTEST_GROUP_MAX_NODES,
        { stableSortById: false }
      );
      if (topNodes.length < 2) continue;

      const groupTag = `auto-${code}`;
      const inboundTag = `in-${groupTag}`;
      inbounds.push({
        type: 'mixed',
        tag: inboundTag,
        listen: '127.0.0.1',
        listen_port: port,
      });
      outbounds.push({
        type: 'urltest',
        tag: groupTag,
        outbounds: topNodes.map((n) => `out-${n.id}`),
        url: 'http://cp.cloudflare.com/generate_204',
        // Keep `1m` active failover while browsing, but drop `idle_timeout` to
        // `5m` (down from `30m`) so unused country groups stop probing quickly
        // when the user is only using TUN or browsing direct.
        interval: '1m',
        tolerance: URLTEST_TOLERANCE_MS,
        idle_timeout: '5m',
        // Deliberately NOT `interrupt_exist_connections`. Dropping every socket
        // whenever the group re-selects makes a jittery node look like "the
        // browser is laggy": pages stall mid-load and reload, every minute. A
        // page that really did land on a dead member is covered by the tab's
        // own retry (`scheduleCountryAutoRetry`), which reloads it once the
        // group has moved to a healthy member -- without touching anyone else.
        interrupt_exist_connections: false,
      });
      routeRules.push({
        inbound: [inboundTag],
        outbound: groupTag,
      });
    }
  }

  return {
    ...buildExperimentalConfig(options),
    log: buildLogConfig('warn'),
    dns: {
      servers: [{ tag: LOCAL_DNS_TAG, type: 'local' }],
      strategy: 'ipv4_only',
      final: LOCAL_DNS_TAG,
      independent_cache: true,
    },
    inbounds,
    ...(endpoints.length > 0 ? { endpoints } : {}),
    outbounds,
    route: {
      default_domain_resolver: LOCAL_DNS_TAG,
      final: DIRECT_OUTBOUND_TAG,
      rules: routeRules,
    },
  };
}

/**
 * TUN config: transparent system-wide routing driven by per-application rules.
 * Only nodes that are actually referenced by an enabled rule (or by the default
 * outbound) are emitted, so the config stays small and `sing-box check` fast.
 */
/**
 * Resolves the outbound tag that a TUN target maps to, without building a whole
 * config.
 *
 * `buildTunConfig` and `computeResolvedTunSignature` MUST agree on this value.
 * The health monitor only asks for a core reload when the resolved tag changes,
 * so any drift causes either a needless 5-second outage (the signature churns
 * while the generated config is actually stable) or a silently missed route
 * change.
 *
 * A country target backed by two or more healthy nodes resolves to its
 * kernel-side `urltest` group (`auto-XX`). That tag is stable while the best
 * node comes and goes, because sing-box re-selects inside the group by itself.
 */
export function resolveTunTargetOutboundTag(nodes: ProxyNode[], targetId: string): string {
  if (!targetId) return '';
  if (targetId === DIRECT_OUTBOUND_TAG || targetId === 'block') return targetId;

  const safeNodes = (Array.isArray(nodes) ? nodes : []).filter(
    (node) => validateOutboundNodeForSingbox(node) === null
  );
  const countryCode = extractCountryCode(targetId);
  if (countryCode) {
    // Two or more *healthy* nodes means the target rides a kernel `urltest`
    // group. That tag is stable while the fast node changes, which is what
    // keeps a best-node flip from restarting the core.
    const healthy = rankNodesByQuality(
      safeNodes.filter((node) => !node.testError && detectNodeCountry(node).code === countryCode)
    );
    if (healthy.length >= 2) return `${AUTO_GROUP_PREFIX}${countryCode}`;
  }

  const node = resolveTargetNode(safeNodes, targetId);
  return node ? `out-${node.id}` : '';
}

/**
 * Member-aware target fingerprint for `computeResolvedTunSignature`.
 *
 * When a target maps to a country group (`auto-XX`), includes the sorted member
 * IDs selected by `selectUrltestGroupMembers` (`auto-SG[id1,id2,...]`).
 *  - Intra-group latency swaps leave the member ID set identical -> no reload.
 *  - Newly discovered faster nodes entering the group or dead nodes leaving it
 *    change the member ID set -> triggers a synchronized reload.
 */
export function resolveTunTargetSignaturePart(nodes: ProxyNode[], targetId: string): string {
  const tag = resolveTunTargetOutboundTag(nodes, targetId);
  if (!tag || !tag.startsWith(AUTO_GROUP_PREFIX)) return tag;
  const countryCode = tag.slice(AUTO_GROUP_PREFIX.length);
  const safeNodes = (Array.isArray(nodes) ? nodes : []).filter(
    (node) => validateOutboundNodeForSingbox(node) === null
  );
  const members = selectUrltestGroupMembers(
    safeNodes.filter((node) => !node.testError && detectNodeCountry(node).code === countryCode),
    URLTEST_GROUP_MAX_NODES
  );
  if (members.length < 2) return tag;
  return `${tag}[${members.map((m) => m.id).join(',')}]`;
}

/**
 * Deterministic fingerprint of browser-core's `auto-XX` urltest group members,
 * used by `nodes:testAll` and `CountryHealthMonitor` to decide whether
 * `browser-core` needs a restart after speed tests discover faster nodes.
 */
export function computeBrowserAutoGroupsSignature(nodes: ProxyNode[]): string {
  const safeNodes = (Array.isArray(nodes) ? nodes : []).filter(
    (node) => validateOutboundNodeForSingbox(node) === null
  );
  const autoPorts = computeCountryAutoPorts(safeNodes);
  const parts: string[] = [];
  for (const code of [...autoPorts.keys()].sort()) {
    const members = selectUrltestGroupMembers(
      safeNodes.filter((node) => !node.testError && detectNodeCountry(node).code === code),
      URLTEST_GROUP_MAX_NODES
    );
    if (members.length < 2) continue;
    parts.push(`${AUTO_GROUP_PREFIX}${code}[${members.map((m) => m.id).join(',')}]`);
  }
  return parts.join('|');
}

/** First finite-score node of an already quality-sorted country bucket. */
function pickFastestRanked(ranked: readonly ProxyNode[]): ProxyNode | null {
  const scored = ranked.find((node) => Number.isFinite(computeNodeQualityScore(node)));
  if (scored) return scored;
  const healthy = ranked.find((node) => !node.testError);
  return healthy ?? ranked[0] ?? null;
}

export function buildTunConfig(
  nodes: ProxyNode[],
  rules: AppRouteRule[],
  tunSettings: TunSettings,
  targetPlatform: NodeJS.Platform = process.platform,
  options?: {
    clashApi?: SingboxClashApiOptions;
    cacheFilePath?: string;
    directDnsServer?: string;
    adoptProxyPorts?: number[];
    /**
     * Whether this host has a usable global IPv6 address. When it does not,
     * `direct`-targeted IPv6 traffic can never succeed and is rejected up front
     * (see `rejectIpv6Direct` below). Left undefined when unknown.
     */
    hostIpv6Available?: boolean;
    /**
     * Optional paths to local binary sing-box `.srs` rule-sets (`geoip-cn.srs`
     * and `geosite-cn.srs`). When supplied, they augment the built-in CN domain
     * and IPv6 lists with full Mainland China IPv4/IPv6 CIDR and domain coverage
     * with zero runtime network downloads.
     */
    cnRuleSetPaths?: CnRuleSetPaths;
  }
): SingboxConfig {
  const safeNodes = (Array.isArray(nodes) ? nodes : []).filter(
    (node) => validateOutboundNodeForSingbox(node) === null
  );
  const safeRules = Array.isArray(rules) ? rules : [];
  // Sort user rules cleanly first, then expand into strict 3-tier precedence:
  //   tier 0: exact `process_path` matches
  //   tier 1: dedicated install-dir `process_path_regex` (longest dir prefix first)
  //   tier 2: broad `process_name` matches (with companion helpers)
  const enabledRules = safeRules
    .filter((rule) => rule && rule.enabled)
    .sort((a, b) => matchSpecificity(a) - matchSpecificity(b));

  // Group once instead of re-filtering + re-ranking the whole node list for
  // every enabled rule. `rankedByCountry` keeps all country nodes quality
  // ordered; `healthyByCountry` is the same list without errored nodes.
  const nodeById = new Map<string, ProxyNode>();
  const nodesByCountry = new Map<string, ProxyNode[]>();
  for (const node of safeNodes) {
    nodeById.set(node.id, node);
    const code = detectNodeCountry(node).code;
    if (!code) continue;
    const bucket = nodesByCountry.get(code);
    if (bucket) bucket.push(node);
    else nodesByCountry.set(code, [node]);
  }
  const healthyByCountry = new Map<string, ProxyNode[]>();
  const fastestByCountry = new Map<string, ProxyNode | null>();
  for (const [code, bucket] of nodesByCountry) {
    const ranked = rankNodesByQuality(bucket);
    healthyByCountry.set(code, ranked.filter((node) => !node.testError));
    fastestByCountry.set(code, pickFastestRanked(ranked));
  }

  /** Same resolution as `resolveTunTargetOutboundTag`, against the pre-grouped maps. */
  const resolveTargetTag = (targetId: string): string => {
    if (!targetId || targetId === DIRECT_OUTBOUND_TAG || targetId === 'block') return targetId;
    const countryCode = extractCountryCode(targetId);
    if (countryCode) {
      const healthy = healthyByCountry.get(countryCode) ?? [];
      if (healthy.length >= 2) return `${AUTO_GROUP_PREFIX}${countryCode}`;
      const fastest = fastestByCountry.get(countryCode);
      return fastest ? `out-${fastest.id}` : '';
    }
    const node = nodeById.get(targetId);
    return node ? `out-${node.id}` : '';
  };

  const referenced: ProxyNode[] = [];
  const referencedIds = new Set<string>();
  const resolvedOutboundTagMap = new Map<string, string>();
  const resolvedDnsTagMap = new Map<string, string>();
  const targetAllowsQuicMap = new Map<string, boolean>();
  const countryGroupOutbounds: OutboundConfig[] = [];
  const countryGroupDnsTags: string[] = [];
  const countryGroupTagsAdded = new Set<string>();

  const pushReferencedNode = (node: ProxyNode): void => {
    if (!referencedIds.has(node.id)) {
      referencedIds.add(node.id);
      referenced.push(node);
    }
  };

  const addReference = (targetId: string): void => {
    if (!targetId || targetId === DIRECT_OUTBOUND_TAG || targetId === 'block') return;
    if (resolvedOutboundTagMap.has(targetId)) return;

    // Single source of truth: this is the exact same resolution the health
    // monitor uses to decide whether a reload is needed.
    const tag = resolveTargetTag(targetId);
    if (!tag) return;

    if (tag.startsWith(AUTO_GROUP_PREFIX)) {
      const countryCode = tag.slice(AUTO_GROUP_PREFIX.length);
      const healthy = healthyByCountry.get(countryCode) ?? [];
      const groupNodes = selectUrltestGroupMembers(healthy, URLTEST_GROUP_MAX_NODES);
      if (groupNodes.length < 2) return;
      for (const node of groupNodes) {
        pushReferencedNode(node);
      }
      if (!countryGroupTagsAdded.has(tag)) {
        countryGroupTagsAdded.add(tag);
        const memberTags = groupNodes.map((n) => `out-${n.id}`);
        const urltestTag = `${tag}${AUTO_URLTEST_SUFFIX}`;
        countryGroupOutbounds.push(
          {
            type: 'urltest',
            tag: urltestTag,
            outbounds: memberTags,
            url: 'http://cp.cloudflare.com/generate_204',
            // Matches the browser group: a dead member is noticed within a minute
            // instead of three. TUN keeps `interrupt_exist_connections: false` --
            // that switch would drop every connection on the machine; stale slow
            // connections are closed selectively via Clash API instead.
            interval: '1m',
            tolerance: URLTEST_TOLERANCE_MS,
            idle_timeout: '30m',
            interrupt_exist_connections: false,
          },
          {
            type: 'selector',
            tag,
            outbounds: [urltestTag, ...memberTags],
            default: urltestTag,
            interrupt_exist_connections: false,
          }
        );
        countryGroupDnsTags.push(tag);
      }
      resolvedOutboundTagMap.set(targetId, tag);
      resolvedDnsTagMap.set(targetId, `dns-${tag}`);
      targetAllowsQuicMap.set(targetId, groupNodes.some(isNativeUdpNode));
      return;
    }

    const node = tag.startsWith('out-') ? nodeById.get(tag.slice('out-'.length)) : undefined;
    if (!node) return;
    pushReferencedNode(node);
    resolvedOutboundTagMap.set(targetId, tag);
    resolvedDnsTagMap.set(targetId, `dns-${node.id}`);
    targetAllowsQuicMap.set(targetId, isNativeUdpNode(node));
  };

  for (const rule of enabledRules) {
    addReference(targetNodeIdOf(rule));
  }

  const defaultOutbound = typeof tunSettings?.defaultOutbound === 'string'
    ? tunSettings.defaultOutbound
    : DIRECT_OUTBOUND_TAG;
  addReference(defaultOutbound);

  const defaultOutboundTag = resolvedOutboundTagMap.get(defaultOutbound) ?? DIRECT_OUTBOUND_TAG;
  const defaultDnsTag = resolvedDnsTagMap.get(defaultOutbound) ?? LOCAL_DNS_TAG;
  const defaultAllowsQuic = targetAllowsQuicMap.get(defaultOutbound) ?? false;
  const blockQuicOnProxy = Boolean(tunSettings?.blockQuicOnProxy);
  const bypassCn = Boolean(tunSettings?.bypassCn);
  const localDnsForCn = tunSettings?.localDnsForCn !== false;
  const dnsMode: TunDnsMode = tunSettings?.dnsMode === 'real-ip' ? 'real-ip' : 'fakeip';
  // FakeIP is only ever emitted for proxy targets. `real-ip` disables it outright
  // so direct apps always receive real addresses from the resolver.
  const useFakeip = dnsMode === 'fakeip' && referenced.length > 0;
  const strictRoute = Boolean(tunSettings?.strictRoute);
  const ipv4OnlyDns = Boolean(tunSettings?.ipv4OnlyDns);
  // Fall back to the platform default (gVisor on Windows, kernel stack elsewhere).
  const stack = isTunStack(tunSettings?.stack) ? tunSettings.stack : defaultTunStackFor();

  // --- inbounds --------------------------------------------------------------
  // On macOS, omitting interface_name allows sing-box to auto-allocate a free utunN device.
  const tunInterfaceProps =
    targetPlatform === 'win32'
      ? { interface_name: TUN_INTERFACE_NAME }
      : targetPlatform === 'linux'
        ? { interface_name: LINUX_TUN_INTERFACE_NAME }
        : {};

  const inbounds: InboundConfig[] = [
    {
      type: 'tun',
      tag: TUN_INBOUND_TAG,
      ...tunInterfaceProps,
      // Both families are always bound to the device. `auto_route` derives the routes it
      // installs from these prefixes, so dropping the IPv6 gateway when `ipv4OnlyDns` is
      // on left no IPv6 route at all: dual-stack hosts then sent IPv6 straight out of the
      // physical NIC (any app that resolves AAAA on its own, e.g. built-in DoH), bypassing
      // the tunnel entirely. Capturing IPv6 and routing it like everything else closes
      // that hole; `ipv4OnlyDns` only suppresses AAAA answers, it is not a routing policy.
      address: [TUN_GATEWAY_ADDRESS, TUN_GATEWAY_ADDRESS_V6],
      mtu: Number.isFinite(tunSettings?.mtu) && (tunSettings.mtu ?? 0) >= 1280 ? Number(tunSettings.mtu) : TUN_MTU,
      auto_route: true,
      strict_route: strictRoute,
      stack,
      route_exclude_address: [...TUN_ROUTE_EXCLUDE_ADDRESS],
    },
  ];
  const seenAdoptPorts = new Set<number>();
  const adoptInboundTags: string[] = [];
  for (const rawPort of options?.adoptProxyPorts ?? []) {
    const port = Number(rawPort);
    if (!Number.isInteger(port) || port < 1024 || port > 65535 || seenAdoptPorts.has(port)) continue;
    seenAdoptPorts.add(port);
    const adoptTag = `in-adopt-${port}`;
    adoptInboundTags.push(adoptTag);
    inbounds.push({
      type: 'mixed',
      tag: adoptTag,
      listen: '127.0.0.1',
      listen_port: port,
    });
  }

  // --- endpoints & outbounds -------------------------------------------------
  const { endpoints, outbounds } = splitEndpointsAndOutbounds(referenced);
  if (countryGroupOutbounds.length > 0) {
    outbounds.push(...countryGroupOutbounds);
  }

  // Build ordered expanded rule entries across the 3 precedence tiers
  interface ExpandedRule {
    tier: 0 | 1 | 2;
    prefixLen: number;
    seq: number;
    match: RouteRuleConfig;
    rawPath?: string;
    dirPrefix?: DedicatedAppDirPrefix;
    basenames: string[];
    companionRegexes?: string[];
    targetId: string;
    outboundTag?: string;
    dnsTag?: string;
    allowQuicUdp443?: boolean;
    bypassCn?: boolean;
    fullyHandledPreSniff?: boolean;
    ipv6RejectedPreSniff?: boolean;
  }
  const expandedRules: ExpandedRule[] = [];
  let seq = 0;
  for (const rule of enabledRules) {
    const targetId = targetNodeIdOf(rule);
    const isSpecial = targetId === 'block' || targetId === DIRECT_OUTBOUND_TAG;
    const outboundTag = isSpecial ? undefined : resolvedOutboundTagMap.get(targetId);
    const dnsTag = isSpecial ? undefined : resolvedDnsTagMap.get(targetId);
    const allowQuicUdp443 = isSpecial ? true : Boolean(targetAllowsQuicMap.get(targetId));
    const ruleBypassCn = !isSpecial && Boolean(rule.bypassCn);
    for (const item of buildRuleMatches(rule)) {
      expandedRules.push({
        tier: item.tier,
        prefixLen: item.prefixLen,
        seq: seq++,
        match: item.match,
        rawPath: item.rawPath,
        dirPrefix: item.dirPrefix,
        basenames: item.basenames ?? [],
        companionRegexes: item.companionRegexes,
        targetId,
        outboundTag,
        dnsTag,
        allowQuicUdp443,
        bypassCn: ruleBypassCn,
      });
    }
  }
  expandedRules.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    if (a.tier === 1 && a.prefixLen !== b.prefixLen) return b.prefixLen - a.prefixLen;
    return a.seq - b.seq;
  });

  const geositeCnPath = options?.cnRuleSetPaths?.geositeCnPath?.trim() ?? '';
  const geoipCnPath = options?.cnRuleSetPaths?.geoipCnPath?.trim() ?? '';
  let usedGeositeCn = false;
  let usedGeoipCn = false;
  const hasPerRuleBypassCn = expandedRules.some((item) => Boolean(item.outboundTag && item.bypassCn));
  const useGeositeCnTag = (): string | null => {
    if (!geositeCnPath) return null;
    usedGeositeCn = true;
    return CN_GEOSITE_RULE_SET_TAG;
  };
  const useGeoipCnTag = (): string | null => {
    if (!geoipCnPath) return null;
    usedGeoipCn = true;
    return CN_GEOIP_RULE_SET_TAG;
  };
  const useAvailableCnRuleSets = (): string[] => {
    const sets: string[] = [];
    const geosite = useGeositeCnTag();
    const geoip = useGeoipCnTag();
    if (geosite) sets.push(geosite);
    if (geoip) sets.push(geoip);
    return sets;
  };

  // --- dns -------------------------------------------------------------------
  const rawDirectDns = options?.directDnsServer?.trim() ?? '';
  const isValidIpv4 =
    /^(?:\d{1,3}\.){3}\d{1,3}$/.test(rawDirectDns) &&
    rawDirectDns.split('.').every((octet) => Number(octet) >= 0 && Number(octet) <= 255);
  const macDirectDns = isValidIpv4 ? rawDirectDns : MAC_DEFAULT_DIRECT_DNS;
  const localDnsServer: DnsServerConfig =
    targetPlatform === 'darwin'
      ? { tag: LOCAL_DNS_TAG, type: 'udp', server: macDirectDns }
      : { tag: LOCAL_DNS_TAG, type: 'local' };
  const dnsServers: DnsServerConfig[] = [localDnsServer];
  for (const node of referenced) {
    dnsServers.push({
      tag: `dns-${node.id}`,
      type: 'https',
      server: '1.1.1.1',
      detour: `out-${node.id}`,
    });
  }
  for (const groupTag of countryGroupDnsTags) {
    dnsServers.push({
      tag: `dns-${groupTag}`,
      type: 'https',
      server: '1.1.1.1',
      detour: groupTag,
    });
  }
  if (useFakeip) {
    dnsServers.push({
      tag: FAKEIP_DNS_TAG,
      type: 'fakeip',
      inet4_range: FAKEIP_INET4_RANGE,
      ...(!ipv4OnlyDns ? { inet6_range: FAKEIP_INET6_RANGE } : {}),
    });
  }

  const dnsRules: DnsRuleConfig[] = [
    // Prevent browser-core sing-box DNS queries from looping back through a proxy outbound
    { process_name: ['sing-box.exe', 'sing-box'], server: LOCAL_DNS_TAG },
  ];
  if (ipv4OnlyDns) {
    // Return empty NOERROR for AAAA queries so apps never stall dialing IPv6 on IPv4-only proxies
    dnsRules.push({ query_type: ['AAAA'], action: 'predefined', rcode: 'NOERROR' });
  }
  if (useFakeip) {
    // Suppress HTTPS/SVCB (type 65/64) records under FakeIP so browsers do not
    // stall on ISP DNS via svchost.exe or bypass FakeIP via real ipv4hint/ipv6hint.
    dnsRules.push({ query_type: ['HTTPS', 'SVCB'], action: 'predefined', rcode: 'NOERROR' });
  }
  if (referenced.length > 0) {
    // Keep LAN / local suffixes and Windows NCSI connectivity probes on local DNS
    // before FakeIP rules apply (prevents IPv6-only `ipv6.msftconnecttest.com` from
    // getting a synthetic A FakeIP and spamming empty-result lookup errors).
    dnsRules.push({
      domain_suffix: [
        '.local',
        '.lan',
        '.home.arpa',
        '.internal',
        '.localhost',
        '.ts.net',
        'msftconnecttest.com',
        'msftncsi.com',
      ],
      server: LOCAL_DNS_TAG,
    });
  }
  const fakeipQueryTypes = ipv4OnlyDns ? ['A'] : ['A', 'AAAA'];
  // 1. Direct apps and strict proxy apps (default `bypassCn: false`) take
  //    precedence over global CN local-DNS rules so an app explicitly pinned to
  //    an overseas node resolves Chinese domains on that overseas node too.
  for (const item of expandedRules) {
    if (item.targetId === DIRECT_OUTBOUND_TAG) {
      dnsRules.push({ ...item.match, server: LOCAL_DNS_TAG });
    } else if (item.dnsTag && !item.bypassCn) {
      if (useFakeip) {
        // Return <1ms synthetic FakeIP for A/AAAA so the remote proxy node resolves the
        // domain locally without paying a per-domain DoH round-trip first.
        dnsRules.push({ ...item.match, query_type: fakeipQueryTypes, server: FAKEIP_DNS_TAG });
      }
      // Non-A/AAAA lookups (TXT/HTTPS/SVCB) still detour cleanly through the rule's node/group.
      dnsRules.push({ ...item.match, server: item.dnsTag });
    }
  }
  // 2. Mainland China local-DNS rules (also covers Windows `svchost.exe`
  //    queries on behalf of direct domestic apps like WeChat & mini-programs,
  //    and proxy rules that explicitly opted into per-rule `bypassCn`).
  //    When offline `geosite-cn.srs` is loaded, emit only the compact
  //    supplemental list instead of duplicating all 188 fallback suffixes.
  const effectiveCnDomainSuffixes = Boolean(geositeCnPath)
    ? CN_SUPPLEMENTAL_DOMAIN_SUFFIXES
    : CN_BYPASS_DOMAIN_SUFFIXES;
  if (referenced.length > 0 && (bypassCn || localDnsForCn || hasPerRuleBypassCn)) {
    dnsRules.push({
      domain_suffix: effectiveCnDomainSuffixes,
      server: LOCAL_DNS_TAG,
    });
    const geositeTag = useGeositeCnTag();
    if (geositeTag) {
      dnsRules.push({
        rule_set: [geositeTag],
        server: LOCAL_DNS_TAG,
      });
    }
  }
  // 3. Per-rule `bypassCn: true` proxy apps resolve CN domains locally (step 2
  //    above) and everything else through FakeIP / their designated proxy DoH.
  for (const item of expandedRules) {
    if (item.dnsTag && item.bypassCn) {
      if (useFakeip) {
        dnsRules.push({ ...item.match, query_type: fakeipQueryTypes, server: FAKEIP_DNS_TAG });
      }
      dnsRules.push({ ...item.match, server: item.dnsTag });
    }
  }
  if (referenced.length > 0) {
    if (useFakeip) {
      // Catch system DNS resolvers (e.g. Windows svchost.exe) with FakeIP so poisoned
      // ISP answers never reach proxy outbounds (`sing-box` maps FakeIPs back to domains).
      dnsRules.push({
        query_type: fakeipQueryTypes,
        server: FAKEIP_DNS_TAG,
      });
    } else {
      // Real-IP mode: FakeIP is never emitted.
      const fallbackRemoteDnsTag =
        defaultDnsTag !== LOCAL_DNS_TAG
          ? defaultDnsTag
          : expandedRules.find((item) => Boolean(item.dnsTag))?.dnsTag ??
            dnsServers.find(
              (server) => server.tag !== LOCAL_DNS_TAG && server.tag !== FAKEIP_DNS_TAG
            )?.tag;
      if (defaultOutboundTag === DIRECT_OUTBOUND_TAG) {
        // Split-tunnel default-direct mode: Windows `svchost.exe` resolves DNS for
        // BOTH direct domestic apps (whose third-party/PCDN domains cannot all be
        // enumerated) AND proxied apps. Only route known overseas / DNS-poisoned
        // domains through proxy DoH; let unknown system queries fall through to
        // `dns.final = local-dns` so domestic CDNs/PCDNs never get overseas IPs.
        if (fallbackRemoteDnsTag) {
          dnsRules.push({
            domain_suffix: OVERSEAS_PROXY_DNS_DOMAIN_SUFFIXES,
            server: fallbackRemoteDnsTag,
          });
        }
      } else if (fallbackRemoteDnsTag && defaultDnsTag === LOCAL_DNS_TAG) {
        dnsRules.push({ server: fallbackRemoteDnsTag });
      }
    }
  }

  const dns: DnsConfig = {
    servers: dnsServers,
    rules: dnsRules,
    independent_cache: true,
    ...(ipv4OnlyDns ? { strategy: 'ipv4_only' } : {}),
    final: defaultDnsTag,
  };

  // --- route -----------------------------------------------------------------
  // FakeIP assigns synthetic addresses inside `198.18.0.0/15` (and `fc00::/18`),
  // which `sing-box` considers `ip_is_private`. Exclude those CIDRs only while
  // FakeIP is active so per-app proxy rules evaluate instead of short-circuiting
  // to `direct`. In `real-ip` mode there are no synthetic addresses to exclude.
  const fakeipCidrs = ipv4OnlyDns
    ? [FAKEIP_INET4_RANGE]
    : [FAKEIP_INET4_RANGE, FAKEIP_INET6_RANGE];
  const privateDirectRule: RouteRuleConfig = useFakeip
    ? {
        type: 'logical',
        mode: 'and',
        rules: [
          { ip_is_private: true },
          { ip_cidr: fakeipCidrs, invert: true },
        ],
        outbound: DIRECT_OUTBOUND_TAG,
      }
    : { ip_is_private: true, outbound: DIRECT_OUTBOUND_TAG };

  // Helper: check if promoting a direct/block rule ahead of `sniff` could
  // shadow any earlier higher-priority rule pointing to a different target.
  const isShadowedByEarlierDifferentTarget = (index: number): boolean => {
    const item = expandedRules[index];
    for (let i = 0; i < index; i += 1) {
      const prev = expandedRules[i];
      if (prev.targetId === item.targetId) continue;
      if (item.tier === 0) {
        if (prev.tier === 0 && prev.rawPath && item.rawPath && prev.rawPath === item.rawPath) {
          return true;
        }
      } else if (item.tier === 1 && item.dirPrefix) {
        const prefix = item.dirPrefix.caseInsensitive
          ? item.dirPrefix.prefix.toLowerCase()
          : item.dirPrefix.prefix;
        if (prev.tier === 0 && prev.rawPath) {
          const prevPath = item.dirPrefix.caseInsensitive ? prev.rawPath.toLowerCase() : prev.rawPath;
          if (prevPath.startsWith(prefix)) return true;
        }
        if (prev.tier === 1 && prev.dirPrefix) {
          const prevPrefix = item.dirPrefix.caseInsensitive
            ? prev.dirPrefix.prefix.toLowerCase()
            : prev.dirPrefix.prefix;
          if (prevPrefix.startsWith(prefix)) return true;
        }
      } else if (item.tier === 2) {
        if (item.basenames.length > 0 && prev.basenames.some((name) => item.basenames.includes(name))) {
          return true;
        }
        if (item.companionRegexes && item.companionRegexes.length > 0) {
          const prevTargetPath = prev.rawPath ?? prev.dirPrefix?.prefix ?? '';
          if (
            prevTargetPath &&
            item.companionRegexes.some((pattern) => matchesSingboxPathRegex(prevTargetPath, pattern))
          ) {
            return true;
          }
        }
      }
    }
    return false;
  };

  // A host without a global IPv6 address cannot dial public IPv6 at all, and many
  // dual-stack ISP networks hand out global IPv6 prefixes (e.g. 2408::) whose
  // actual IPv6 egress is blackholed. Rejecting direct IPv6 up front — both when
  // the host lacks global IPv6 and when `ipv4OnlyDns` is on — makes apps fall back
  // to IPv4 in <1ms instead of hanging 5s.
  const rejectIpv6Direct = ipv4OnlyDns || options?.hostIpv6Available === false;

  const routeRules: RouteRuleConfig[] = [
    // 1. Sniff ONLY DNS on port 53 so non-standard binary UDP packets (WeChat
    // MMTLS, QQ, games) on other ports never touch the DNS sniffer or trigger
    // `unpack request: bad header bits` / `dns: bad question size: 0` spam.
    { port: [53], action: 'sniff', sniffer: ['dns'], timeout: '100ms' },
    { protocol: 'dns', port: [53], action: 'hijack-dns' },
    // 2. Private/LAN direct & browser-core loop protection — 0ms sniff overhead.
    privateDirectRule,
    { process_name: ['sing-box.exe', 'sing-box'], outbound: DIRECT_OUTBOUND_TAG },
  ];

  // 3. Pre-sniff 0ms fast-path for explicit `direct` (non-FakeIP) and `block`
  // process rules that are not shadowed by a higher-priority rule targeting a
  // different outbound.
  //
  // This applies even when `bypassCn` is enabled: an explicit `direct` app
  // already routes every domain directly, so forcing its binary protocols
  // (WeChat MMTLS / image upload, QQ, games) through the 100ms sniff rule gains
  // nothing and stalls short-lived TCP/UDP sockets. Proxied apps and
  // global-proxy defaults still fall through to `sniff` and Step 5 (`bypassCn`).
  for (let i = 0; i < expandedRules.length; i += 1) {
    const item = expandedRules[i];
    if (item.targetId === 'block') {
      if (!isShadowedByEarlierDifferentTarget(i)) {
        routeRules.push({ ...item.match, action: 'reject' });
        item.fullyHandledPreSniff = true;
      }
    } else if (item.targetId === DIRECT_OUTBOUND_TAG) {
      if (!isShadowedByEarlierDifferentTarget(i)) {
        if (rejectIpv6Direct) {
          routeRules.push({ ...item.match, ip_version: 6, action: 'reject' });
          item.ipv6RejectedPreSniff = true;
        }
        if (useFakeip) {
          // Real-IP connections take the 0ms fast-path; FakeIP connections fall
          // through to the scoped sniff rule below so the domain is restored.
          routeRules.push({
            type: 'logical',
            mode: 'and',
            rules: [item.match, { ip_cidr: fakeipCidrs, invert: true }],
            outbound: DIRECT_OUTBOUND_TAG,
          });
        } else {
          routeRules.push({ ...item.match, outbound: DIRECT_OUTBOUND_TAG });
          item.fullyHandledPreSniff = true;
        }
      }
    }
  }

  // 4. Protocol/SNI sniffing:
  //  - In default-direct split-tunnel mode, scope sniffing strictly to FakeIP
  //    destinations, explicitly proxied apps, and adopted proxy ports. Unlisted
  //    direct apps (WeChat, QQ, Bilibili, games) dialing real IPs NEVER hit sniff
  //    and pay 0ms overhead.
  //  - In global-proxy / default-block mode, sniff all remaining traffic.
  if (defaultOutboundTag === DIRECT_OUTBOUND_TAG && defaultOutbound !== 'block') {
    const sniffTriggers: RouteRuleConfig[] = [];
    if (useFakeip) {
      sniffTriggers.push({ ip_cidr: fakeipCidrs });
      // Also sniff unknown-process connections (empty process_path) so TLS SNI
      // can be inspected by the unknown-process overseas rescue rule below
      // without adding any sniff delay to known direct apps (WeChat/QQ/Bilibili).
      sniffTriggers.push({ process_path_regex: ['.+'], invert: true });
    }
    if (adoptInboundTags.length > 0) {
      sniffTriggers.push({ inbound: adoptInboundTags });
    }
    for (const item of expandedRules) {
      if (item.outboundTag) {
        sniffTriggers.push(item.match);
      }
    }
    if (sniffTriggers.length === 1) {
      routeRules.push({ ...sniffTriggers[0], action: 'sniff', timeout: '100ms' });
    } else if (sniffTriggers.length > 1) {
      routeRules.push({
        type: 'logical',
        mode: 'or',
        rules: sniffTriggers,
        action: 'sniff',
        timeout: '100ms',
      });
    }
  } else {
    routeRules.push({ action: 'sniff', timeout: '100ms' });
  }

  // 5. Post-sniff explicit per-app rules (tier-ordered, BEFORE global bypassCn).
  //
  // Explicit user rules always win over global `bypassCn` by default: when a
  // user pins an app (e.g. Edge -> JP) to an overseas outbound, Chinese domains
  // from that app also go overseas unless the user explicitly enabled per-rule
  // `rule.bypassCn = true` ("国内直连").
  for (const item of expandedRules) {
    if (item.fullyHandledPreSniff) continue;
    if (item.targetId === 'block') {
      routeRules.push({ ...item.match, action: 'reject' });
    } else if (item.targetId === DIRECT_OUTBOUND_TAG) {
      if (rejectIpv6Direct && !item.ipv6RejectedPreSniff) {
        routeRules.push({ ...item.match, ip_version: 6, action: 'reject' });
      }
      routeRules.push({ ...item.match, outbound: DIRECT_OUTBOUND_TAG });
    } else if (item.outboundTag) {
      if (item.bypassCn) {
        const cnRuleSets = useAvailableCnRuleSets();
        if (rejectIpv6Direct) {
          routeRules.push({
            type: 'logical',
            mode: 'and',
            rules: [item.match, { domain_suffix: effectiveCnDomainSuffixes }, { ip_version: 6 }],
            action: 'reject',
          });
          if (cnRuleSets.length > 0) {
            routeRules.push({
              type: 'logical',
              mode: 'and',
              rules: [item.match, { rule_set: cnRuleSets }, { ip_version: 6 }],
              action: 'reject',
            });
          }
          routeRules.push({
            type: 'logical',
            mode: 'and',
            rules: [item.match, { ip_cidr: CN_IPV6_CIDRS }],
            action: 'reject',
          });
        }
        routeRules.push({
          type: 'logical',
          mode: 'and',
          rules: [item.match, { domain_suffix: effectiveCnDomainSuffixes }],
          outbound: DIRECT_OUTBOUND_TAG,
        });
        if (cnRuleSets.length > 0) {
          routeRules.push({
            type: 'logical',
            mode: 'and',
            rules: [item.match, { rule_set: cnRuleSets }],
            outbound: DIRECT_OUTBOUND_TAG,
          });
        }
        if (!rejectIpv6Direct) {
          routeRules.push({
            type: 'logical',
            mode: 'and',
            rules: [item.match, { ip_cidr: CN_IPV6_CIDRS }],
            outbound: DIRECT_OUTBOUND_TAG,
          });
        }
      }
      if (blockQuicOnProxy && !item.allowQuicUdp443) {
        routeRules.push({ ...item.match, network: 'udp', port: [443], action: 'reject' });
      }
      routeRules.push({ ...item.match, outbound: item.outboundTag });
    }
  }

  // 5b. Global Mainland China bypass (when enabled) for unmatched / default
  // traffic and unknown-process connections (includes offline `geosite-cn` &
  // `geoip-cn` rule-sets when available, covering raw CN IPv4 endpoints such as
  // WeChat HttpDNS / MMTLS servers).
  if (bypassCn && referenced.length > 0) {
    const cnRuleSets = useAvailableCnRuleSets();
    if (rejectIpv6Direct) {
      routeRules.push({
        domain_suffix: effectiveCnDomainSuffixes,
        ip_version: 6,
        action: 'reject',
      });
      if (cnRuleSets.length > 0) {
        routeRules.push({
          rule_set: cnRuleSets,
          ip_version: 6,
          action: 'reject',
        });
      }
      routeRules.push({
        ip_cidr: CN_IPV6_CIDRS,
        action: 'reject',
      });
    } else {
      routeRules.push({
        ip_cidr: CN_IPV6_CIDRS,
        outbound: DIRECT_OUTBOUND_TAG,
      });
    }
    routeRules.push({
      domain_suffix: effectiveCnDomainSuffixes,
      outbound: DIRECT_OUTBOUND_TAG,
    });
    if (cnRuleSets.length > 0) {
      routeRules.push({
        rule_set: cnRuleSets,
        outbound: DIRECT_OUTBOUND_TAG,
      });
    }
  }

  // 6. Unknown-process overseas rescue: on Windows, transient process-table
  // lookup failures leave `process_path` empty (`unknown`). In sing-box v1.14,
  // FakeIP reverse-lookup rewrites `Destination` from `198.18.x.x` to the FQDN
  // and clears `Destination.Addr` before `route.rules`, so matching `ip_cidr`
  // against FakeIP would miss every FakeIP connection. Match empty
  // `process_path` + known overseas domain suffix directly so leaked Google /
  // AI / GitHub connections route via the active proxy outbound instead of
  // falling through to `direct` and hanging for 40 seconds.
  if (useFakeip && defaultOutboundTag === DIRECT_OUTBOUND_TAG && defaultOutbound !== 'block') {
    const fallbackProxyRule = expandedRules.find((item) => Boolean(item.outboundTag));
    if (fallbackProxyRule?.outboundTag) {
      if (blockQuicOnProxy && !fallbackProxyRule.allowQuicUdp443) {
        routeRules.push({
          type: 'logical',
          mode: 'and',
          rules: [
            { process_path_regex: ['.+'], invert: true },
            { domain_suffix: OVERSEAS_PROXY_DNS_DOMAIN_SUFFIXES },
            { network: 'udp', port: [443] },
          ],
          action: 'reject',
        });
      }
      routeRules.push({
        type: 'logical',
        mode: 'and',
        rules: [
          { process_path_regex: ['.+'], invert: true },
          { domain_suffix: OVERSEAS_PROXY_DNS_DOMAIN_SUFFIXES },
        ],
        outbound: fallbackProxyRule.outboundTag,
      });
    }
  }

  // 6b. Symmetric protection in global-proxy default mode (`defaultOutbound` is
  // a proxy and `bypassCn` is off):
  //  - When `localDnsForCn` is enabled or the user configured explicit `direct`
  //    app rules (e.g. WeChat), rescue unknown-process domestic domains back to
  //    `direct` instead of leaking them into the overseas proxy when Windows
  //    transiently fails PID resolution.
  //  - Guard raw Mainland China IPv6 literals (e.g. WeChat's hardcoded China
  //    Unicom upload servers `2408:8756::/32`) so they never leak to
  //    `route.final` proxy: reject immediately when `rejectIpv6Direct` is
  //    active (forcing <1ms IPv4 fallback), or route unknown-process CN IPv6
  //    directly when host IPv6 is enabled.
  const hasDirectAppRule = expandedRules.some((item) => item.targetId === DIRECT_OUTBOUND_TAG);
  if (
    !bypassCn &&
    defaultOutboundTag !== DIRECT_OUTBOUND_TAG &&
    defaultOutbound !== 'block' &&
    referenced.length > 0 &&
    (localDnsForCn || hasDirectAppRule)
  ) {
    const cnRuleSets = useAvailableCnRuleSets();
    if (rejectIpv6Direct) {
      routeRules.push({
        type: 'logical',
        mode: 'and',
        rules: [
          { process_path_regex: ['.+'], invert: true },
          { domain_suffix: effectiveCnDomainSuffixes },
          { ip_version: 6 },
        ],
        action: 'reject',
      });
      if (cnRuleSets.length > 0) {
        routeRules.push({
          type: 'logical',
          mode: 'and',
          rules: [
            { process_path_regex: ['.+'], invert: true },
            { rule_set: cnRuleSets },
            { ip_version: 6 },
          ],
          action: 'reject',
        });
      }
    }
    routeRules.push({
      type: 'logical',
      mode: 'and',
      rules: [
        { process_path_regex: ['.+'], invert: true },
        { domain_suffix: effectiveCnDomainSuffixes },
      ],
      outbound: DIRECT_OUTBOUND_TAG,
    });
    if (cnRuleSets.length > 0) {
      routeRules.push({
        type: 'logical',
        mode: 'and',
        rules: [
          { process_path_regex: ['.+'], invert: true },
          { rule_set: cnRuleSets },
        ],
        outbound: DIRECT_OUTBOUND_TAG,
      });
    }
    if (rejectIpv6Direct) {
      routeRules.push({
        ip_cidr: CN_IPV6_CIDRS,
        action: 'reject',
      });
    } else {
      routeRules.push({
        type: 'logical',
        mode: 'and',
        rules: [
          { process_path_regex: ['.+'], invert: true },
          { ip_cidr: CN_IPV6_CIDRS },
        ],
        outbound: DIRECT_OUTBOUND_TAG,
      });
    }
  }

  if (rejectIpv6Direct && defaultOutboundTag === DIRECT_OUTBOUND_TAG) {
    // Everything not claimed by a proxy rule above falls through to `direct`,
    // so an unmatched IPv6 connection is just as doomed.
    routeRules.push({ ip_version: 6, action: 'reject' });
  }

  if (blockQuicOnProxy && defaultOutboundTag !== DIRECT_OUTBOUND_TAG && !defaultAllowsQuic) {
    routeRules.push({ network: 'udp', port: [443], action: 'reject' });
  }

  if (defaultOutbound === 'block') {
    // There is no `block` outbound in sing-box v1.14, so an unmatched
    // connection would silently fall through to `direct` (route.final). Emit an
    // explicit catch-all reject as the last rule instead.
    routeRules.push({ action: 'reject' });
  }

  const routeRuleSets: RouteRuleSetConfig[] = [];
  if (usedGeositeCn && geositeCnPath) {
    routeRuleSets.push({
      type: 'local',
      tag: CN_GEOSITE_RULE_SET_TAG,
      format: 'binary',
      path: geositeCnPath,
    });
  }
  if (usedGeoipCn && geoipCnPath) {
    routeRuleSets.push({
      type: 'local',
      tag: CN_GEOIP_RULE_SET_TAG,
      format: 'binary',
      path: geoipCnPath,
    });
  }

  return {
    ...buildExperimentalConfig({
      clashApi: options?.clashApi,
      ...(referenced.length > 0 && options?.cacheFilePath?.trim()
        ? { cacheFilePath: options.cacheFilePath }
        : {}),
    }),
    // The TUN log is written to disk by the elevated helper and every re-captured
    // connection used to emit several lines at `info` (a busy browser core can
    // produce tens of MB per hour), so keep the file at `warn`.
    log: buildLogConfig('warn'),
    dns,
    inbounds,
    ...(endpoints.length > 0 ? { endpoints } : {}),
    outbounds,
    route: {
      auto_detect_interface: true,
      default_domain_resolver: LOCAL_DNS_TAG,
      final: defaultOutboundTag,
      rules: routeRules,
      ...(routeRuleSets.length > 0 ? { rule_set: routeRuleSets } : {}),
    },
  };
}

/** Pretty JSON for the TUN config preview panel. */
export function stringifySingboxConfig(config: SingboxConfig): string {
  return JSON.stringify(config, null, 2);
}
