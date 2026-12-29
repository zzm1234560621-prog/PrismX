/**
 * End-to-end core tests for multiroute-browser.
 *
 * Run with either:
 *   node --test tests/core.test.ts                       (Node 24 type stripping)
 *   esbuild tests/core.test.ts --bundle --platform=node --format=cjs --outfile=tests/core.test.cjs
 *   node --test tests/core.test.cjs
 *
 * Suites:
 *   1. Universal proxy parser (URIs, subscriptions, JSON configs, ports/outbounds)
 *   2. Real `bin/sing-box.exe check` validation of generated browser/TUN configs
 *   3. Real two-node routing through `bin/sing-box.exe run` (Node-A vs Node-B headers)
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';

// The explicit `.ts` extensions let Node's native TypeScript loader run this file
// unbundled; the `@ts-ignore` comments keep `tsc --noEmit` happy because the repo
// tsconfig does not enable `allowImportingTsExtensions`.
// @ts-ignore -- runtime extension required by Node's native TS loader
import { CountryHealthMonitor, collectActiveTargets, computeResolvedTunSignature } from '../src/main/core/countryHealthMonitor.ts';
// @ts-ignore -- runtime extension required by Node's native TS loader
import { CountryAutoGuard, OutboundFailureTracker, extractFailingProxyOutboundFromLogLine } from '../src/main/core/countryAutoGuard.ts';
// @ts-ignore -- runtime extension required by Node's native TS loader
import { computeNodeQualityScore, pickBestNodeWithHysteresis, pickFastestNode } from '../src/shared/countryGroups.ts';
// @ts-ignore -- runtime extension required by Node's native TS loader
import { COUNTRY_LOCALES, getCountryLocale, resolveLocaleForTarget } from '../src/shared/countryLocale.ts';
// @ts-ignore -- runtime extension required by Node's native TS loader
import { buildSearchUrl, getSearchEngineDisplay } from '../src/shared/searchEngines.ts';
// @ts-ignore -- runtime extension required by Node's native TS loader
import { getNodeSecurityWarnings } from '../src/shared/nodeSecurity.ts';
// @ts-ignore -- runtime extension required by Node's native TS loader
import { lookupExitInfo, measureNodeDownloadSpeed } from '../src/main/core/nodeTester.ts';
// @ts-ignore -- runtime extension required by Node's native TS loader
import { AUTO_URLTEST_SUFFIX, CN_BYPASS_DOMAIN_SUFFIXES, CN_GEOIP_RULE_SET_TAG, CN_GEOSITE_RULE_SET_TAG, CN_IPV6_CIDRS, CN_SUPPLEMENTAL_DOMAIN_SUFFIXES, COUNTRY_AUTO_PORT_START, FAKEIP_DNS_TAG, FAKEIP_INET4_RANGE, FAKEIP_INET6_RANGE, LINUX_TUN_INTERFACE_NAME, LOCAL_DNS_TAG, MAC_DEFAULT_DIRECT_DNS, OVERSEAS_PROXY_DNS_DOMAIN_SUFFIXES, TUN_DNS_ADDRESS, TUN_GATEWAY_ADDRESS, TUN_GATEWAY_ADDRESS_V6, TUN_INBOUND_TAG, TUN_INTERFACE_NAME, TUN_MTU, TUN_ROUTE_EXCLUDE_ADDRESS, URLTEST_GROUP_MAX_NODES, buildBrowserConfig, buildTunConfig, computeBrowserAutoGroupsSignature, computeCountryAutoPorts, extractDedicatedAppDirPrefix, matchRuleToProcess, selectUrltestGroupMembers, stringifySingboxConfig, validateOutboundNodeForSingbox } from '../src/main/core/configBuilder.ts';
// @ts-ignore -- runtime extension required by Node's native TS loader
import { allocateLocalPort, decodeBase64Flexible, isValidRealityPublicKey, parseProxyInput } from '../src/main/parsers/proxyParser.ts';
// @ts-ignore -- runtime extension required by Node's native TS loader
import { parseAndMergeAppRules, serializeAppRules } from '../src/shared/appRulesCodec.ts';
// @ts-ignore -- runtime extension required by Node's native TS loader
import { buildLoadErrorPageUrl, describeLoadError, isErrorPageUrl } from '../src/shared/errorPage.ts';
// @ts-ignore -- runtime extension required by Node's native TS loader
import { extractDroppedLinkUrl, resolveDroppedTabTarget } from '../src/shared/linkDrop.ts';
// @ts-ignore -- runtime extension required by Node's native TS loader
import { buildChromeBaselineScript, buildFingerprintInjectionScript, buildStandardChromeClientHints, deriveFingerprintProfile, isSameSiteUrl, sanitizeChromeUserAgent } from '../src/shared/fingerprintProfile.ts';
// @ts-ignore -- runtime extension required by Node's native TS loader
import { aggregateTrafficSnapshot, buildCountryGroupStatuses, createInitialTrafficRateState, inspectTunBlindWindowConnections, isFakeipAddress, isLatestProxyProbeFailed, latestProxyDelayMs, matchConnectionToRule } from '../src/main/core/clashApiClient.ts';
// @ts-ignore -- runtime extension required by Node's native TS loader
import { SubscriptionAutoRefresher, computeSubscriptionNodeDiff } from '../src/main/core/subscriptionRefresher.ts';
// @ts-ignore -- runtime extension required by Node's native TS loader
import { AUTOSTART_MINIMIZED_FLAG, applyLinuxAutostart, buildLinuxAutostartDesktopEntry, isLaunchedMinimized, macAutoLaunchHiddenSupported, resolveAutoLaunchExec } from '../src/main/system/autoLaunch.ts';
// @ts-ignore -- runtime extension required by Node's native TS loader
import { allocateUniqueFilePath, sanitizeDownloadFilename } from '../src/shared/downloadFilename.ts';
// @ts-ignore -- runtime extension required by Node's native TS loader
import { formatShortcutLabel, matchShortcutInput } from '../src/shared/shortcuts.ts';
// @ts-ignore -- runtime extension required by Node's native TS loader
import { isMacSystemAppBundle, parseLinuxDesktopEntry } from '../src/main/system/processScanner.ts';
// @ts-ignore -- runtime extension required by Node's native TS loader
import { AppUpdater, buildLinuxUpdateScript, buildMacUpdateScript, buildWindowsUpdateScript, buildWindowsUpdaterSpawn, compareSemver, parseSha256Sums, resolveMacAppBundlePath, selectReleaseAsset } from '../src/main/system/appUpdater.ts';
// @ts-ignore -- runtime extension required by Node's native TS loader
import { describeSecretStorage } from '../src/main/system/secretStorage.ts';
// @ts-ignore -- runtime extension required by Node's native TS loader
import { defaultTunStackFor, resolveTunStack } from '../src/shared/tunStack.ts';
// @ts-ignore -- runtime extension required by Node's native TS loader
import { createTrayIconRgba, decideCloseShortcutBehavior, shouldHideLastWindowToBackground } from '../src/main/system/backgroundMode.ts';
// @ts-ignore -- runtime extension required by Node's native TS loader
import { applyPartitionGc, collectKeepPartitions, partitionDirName, planPartitionGc } from '../src/main/storage/partitionGc.ts';
// @ts-ignore -- runtime extension required by Node's native TS loader
import { parseBookmarksHtml, serializeBookmarksHtml } from '../src/shared/bookmarkHtml.ts';
// @ts-ignore -- runtime extension required by Node's native TS loader
import { applyAssetSession, assetIdFromRuntimeNodeId, assetRuntimeNodeId, buildExtractedAssetPatch, isAssetRotationDue, isAssetUsable, makeAssetSessionId, parseAssetImport, selectAssetsDueForRotation, shouldRotateAfterFailures } from '../src/shared/proxyAsset.ts';
// @ts-ignore -- runtime extension required by Node's native TS loader
import { buildAssetNodes, isAssetNodeId, materializeAssetNode, stripAssetNodes } from '../src/main/core/assetNodes.ts';
// @ts-ignore -- runtime extension required by Node's native TS loader
import { SingboxManager, buildPosixShellLauncherScript, detectRivalProxyClientFromTasklistCsv, extractFailingOutboundFromSingboxError, parseMacScutilDirectDns } from '../src/main/core/singboxManager.ts';
// @ts-ignore -- runtime extension required by Node's native TS loader
import { collectProcessEnvProxies, extractLoopbackProxyPorts } from '../src/main/core/systemProxy.ts';
// @ts-ignore -- runtime extension required by Node's native TS loader
import { isProbeableGateway, isTunSubnetAddress, isVirtualInterfaceName, parseLinuxDefaultGateways, parseMacDefaultGateway, parseWindowsDefaultGateways, selectProbeGateways } from '../src/main/system/netProbe.ts';
// @ts-ignore -- runtime extension required by Node's native TS loader
import { decideTunRestoreOnLaunch } from '../src/shared/tunRestore.ts';
// @ts-ignore -- runtime extension required by Node's native TS loader
import { buildSingboxMemoryEnv, isLowSpecHost, resolveRuntimePerformanceProfile, shouldDestroyHiddenWindowInTray } from '../src/shared/performanceProfile.ts';
// @ts-ignore -- runtime extension required by Node's native TS loader
import { computeSubscriptionUsageSummary, extractSubscriptionHeaders, extractUserInfoFromNodeRemarks, extractUserInfoFromRawBody, mergeSubscriptionUserInfo, parseContentDispositionFilename, parseCurlResponseWithHeaders, parseProfileUpdateIntervalHours, parseProfileWebPageUrl, parseSubscriptionUserInfoHeader } from '../src/shared/subscriptionInfo.ts';
// @ts-ignore -- runtime extension required by Node's native TS loader
import { logStore } from '../src/renderer/lib/logStore.ts';
// @ts-ignore -- runtime extension required by Node's native TS loader
import type { AppRouteRule, CoreStatus, ProxyNode, ProxyProtocol, TunSettings } from '../src/shared/types.ts';

// ---------------------------------------------------------------------------
// Environment helpers
// ---------------------------------------------------------------------------

const SINGBOX_NAME = process.platform === 'win32' ? 'sing-box.exe' : 'sing-box';

/** Locate the repository root from cwd or the entry script path. */
function resolveRepoRoot(): string {
  const starts: string[] = [process.cwd()];
  const entry = process.argv[1];
  if (entry) starts.push(path.dirname(path.resolve(entry)));

  for (const start of starts) {
    let dir = start;
    for (let depth = 0; depth < 8; depth += 1) {
      if (
        fs.existsSync(path.join(dir, 'bin', SINGBOX_NAME)) ||
        (fs.existsSync(path.join(dir, 'package.json')) && fs.existsSync(path.join(dir, 'src')))
      ) {
        return dir;
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  throw new Error(`Unable to locate repository root (bin/${SINGBOX_NAME}) from ${process.cwd()}`);
}

const REPO_ROOT = resolveRepoRoot();
const SINGBOX_BIN = path.join(REPO_ROOT, 'bin', SINGBOX_NAME);
const SINGBOX_AVAILABLE = fs.existsSync(SINGBOX_BIN);

const TEST_TIMEOUT_MS = 90_000;
const CONFIG_CHECK_TIMEOUT_MS = 30_000;
const PORT_READY_TIMEOUT_MS = 30_000;

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function safeRemove(target: string): void {
  try {
    fs.rmSync(target, { recursive: true, force: true });
  } catch {
    // Best effort only — never mask the actual test failure.
  }
}

function isPrivateDirectRule(
  rule: Record<string, unknown> | undefined,
  expectedExcludedCidrs?: string[]
): boolean {
  if (!rule || rule.outbound !== 'direct') return false;
  if (rule.ip_is_private === true) {
    return !expectedExcludedCidrs || expectedExcludedCidrs.length === 0;
  }
  if (rule.type === 'logical' && rule.mode === 'and' && Array.isArray(rule.rules)) {
    const subRules = rule.rules as Array<Record<string, unknown>>;
    const hasPrivate = subRules.some((r) => r.ip_is_private === true);
    const cidrExclude = subRules.find((r) => r.invert === true && Array.isArray(r.ip_cidr));
    if (!hasPrivate || !cidrExclude) return false;
    if (expectedExcludedCidrs) {
      const cidrs = cidrExclude.ip_cidr as string[];
      return expectedExcludedCidrs.every((c) => cidrs.includes(c));
    }
    return true;
  }
  return false;
}

/** Run `sing-box check -c <file>` and capture output through a temp log file (no pipes). */
function runSingboxCheck(config: unknown, label: string): { status: number; output: string } {
  const dir = tempDir('mrb-check-');
  const configPath = path.join(dir, `${label}.json`);
  const logPath = path.join(dir, `${label}.log`);
  fs.writeFileSync(configPath, stringifySingboxConfig(config as never), 'utf8');

  const logFd = fs.openSync(logPath, 'w');
  try {
    execFileSync(SINGBOX_BIN, ['check', '-c', configPath], {
      stdio: ['ignore', logFd, logFd],
      timeout: CONFIG_CHECK_TIMEOUT_MS,
      windowsHide: true,
    });
    const output = fs.readFileSync(logPath, 'utf8');
    return { status: 0, output };
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { status?: number | null };
    let output = '';
    try {
      output = fs.readFileSync(logPath, 'utf8');
    } catch {
      output = '';
    }
    return {
      status: typeof err.status === 'number' ? err.status : -1,
      output: `${output}${error instanceof Error ? `\n${error.message}` : ''}`,
    };
  } finally {
    fs.closeSync(logFd);
    safeRemove(dir);
  }
}

function assertCheckOk(result: { status: number; output: string }, label: string): void {
  assert.equal(
    result.status,
    0,
    `sing-box check failed for ${label} (exit ${result.status})\n${result.output}`
  );
  assert.ok(
    !/FATAL|ERROR/i.test(result.output),
    `sing-box check reported diagnostics for ${label}:\n${result.output}`
  );
}

// ---------------------------------------------------------------------------
// Shared fixtures
// ---------------------------------------------------------------------------

const VMESS_UUID = '11111111-1111-4111-8111-111111111111';
const VLESS_UUID = '22222222-2222-4222-8222-222222222222';
/** 32 random bytes, base64url — the shape sing-box expects for Reality public_key. */
const REALITY_PUBLIC_KEY = '5z8a7XYhA6hFhkpAOofEHUk0CZpBfkyXetLe3qu6Hc8';

function b64(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64');
}

function vmessUri(overrides: Record<string, unknown> = {}): string {
  const payload = {
    v: '2',
    ps: 'VMess WS TLS',
    add: 'vmess.example.com',
    port: '443',
    id: VMESS_UUID,
    aid: '0',
    scy: 'auto',
    net: 'ws',
    host: 'cdn.example.com',
    path: '/ws-path',
    tls: 'tls',
    sni: 'vmess.example.com',
    alpn: 'h2,http/1.1',
    fp: 'chrome',
    ...overrides,
  };
  return `vmess://${b64(JSON.stringify(payload))}`;
}

function vlessRealityUri(): string {
  const params = new URLSearchParams({
    encryption: 'none',
    security: 'reality',
    sni: 'www.microsoft.com',
    fp: 'chrome',
    pbk: REALITY_PUBLIC_KEY,
    sid: 'ab12',
    type: 'tcp',
    flow: 'xtls-rprx-vision',
  });
  return `vless://${VLESS_UUID}@vless.example.com:443?${params.toString()}#VLESS%20Reality%20Vision`;
}

function trojanGrpcUri(): string {
  const params = new URLSearchParams({
    security: 'tls',
    type: 'grpc',
    serviceName: 'trojan-svc',
    sni: 'trojan.example.com',
    alpn: 'h2',
  });
  return `trojan://s3cr3t-pass@trojan.example.com:443?${params.toString()}#Trojan%20gRPC`;
}

function shadowsocksSip002Uri(): string {
  return `ss://${b64('aes-256-gcm:ss-password')}@ss.example.com:8388#SS%20SIP002`;
}

function shadowsocksLegacyUri(): string {
  return `ss://${b64('aes-128-gcm:legacy-password@legacy.example.com:8389')}#SS%20Legacy`;
}

function hysteria2Uri(): string {
  const params = new URLSearchParams({
    sni: 'hy2.example.com',
    obfs: 'salamander',
    'obfs-password': 'obfs-pass',
    insecure: '1',
  });
  return `hysteria2://hy2-password@hy2.example.com:8443?${params.toString()}#Hysteria2%20Node`;
}

function uriSample(): string {
  return [
    vmessUri(),
    vlessRealityUri(),
    trojanGrpcUri(),
    shadowsocksSip002Uri(),
    'socks5://userA:passA@socks.example.com:1080#SOCKS%20Node',
    'http://userB:passB@http.example.com:8080#HTTP%20Node',
    hysteria2Uri(),
  ].join('\n');
}

/** Parse and require a clean result. */
function parseClean(input: string, existingPorts?: Set<number>): ProxyNode[] {
  const result = parseProxyInput(input, existingPorts);
  assert.deepEqual(result.errors, [], `unexpected parser errors: ${result.errors.join(' | ')}`);
  assert.ok(result.nodes.length > 0, 'expected at least one parsed node');
  return result.nodes;
}

/** Assert the outbound carries the fields sing-box actually needs. */
function assertValidOutbound(node: ProxyNode, expectedType: string): void {
  const outbound = node.singboxOutbound;
  assert.equal(outbound.type, expectedType, `unexpected outbound type for ${node.name}`);
  assert.equal(typeof outbound.server, 'string');
  assert.ok((outbound.server as string).length > 0, 'outbound.server must be non-empty');
  assert.ok(
    typeof outbound.server_port === 'number' && Number.isFinite(outbound.server_port),
    'outbound.server_port must be a finite number'
  );
  assert.equal(outbound.server_port, node.port);
  assert.equal(outbound.server, node.server);
  assert.equal(node.localPort, Math.trunc(node.localPort));
  assert.ok(node.localPort >= 21001 && node.localPort <= 39999, `localPort ${node.localPort} out of range`);
}

const CLASH_YAML = [
  'port: 7890',
  'socks-port: 7891',
  'mode: rule',
  'proxies:',
  '  - name: "clash-vmess"',
  '    type: vmess',
  '    server: clash-vmess.example.com',
  '    port: 443',
  `    uuid: ${VMESS_UUID}`,
  '    alterId: 0',
  '    cipher: auto',
  '    tls: true',
  '    network: ws',
  '    ws-opts:',
  '      path: /clash-ws',
  '      headers:',
  '        Host: clash-vmess.example.com',
  '  - name: "clash-ss"',
  '    type: ss',
  '    server: clash-ss.example.com',
  '    port: 8388',
  '    cipher: aes-256-gcm',
  '    password: clash-password',
  'proxy-groups:',
  '  - name: "PROXY"',
  '    type: select',
  '    proxies:',
  '      - clash-vmess',
  '      - clash-ss',
].join('\n');


// ===========================================================================
// Suite 1 — Universal proxy parser
// ===========================================================================

describe('Universal proxy parser', () => {
  test('parses vmess:// with WebSocket transport and TLS', () => {
    const [node] = parseClean(vmessUri());
    assert.equal(node.protocol, 'vmess');
    assert.equal(node.server, 'vmess.example.com');
    assert.equal(node.port, 443);
    assert.equal(node.name, 'VMess WS TLS');
    assert.match(node.id, /^node_/);

    assertValidOutbound(node, 'vmess');
    const outbound = node.singboxOutbound;
    assert.equal(outbound.uuid, VMESS_UUID);
    assert.equal(outbound.alter_id, 0);
    assert.equal(outbound.security, 'auto');

    const tls = outbound.tls as Record<string, unknown>;
    assert.equal(tls.enabled, true);
    assert.equal(tls.server_name, 'vmess.example.com');
    assert.deepEqual(tls.alpn, ['h2', 'http/1.1']);
    assert.deepEqual(tls.utls, { enabled: true, fingerprint: 'chrome' });

    const transport = outbound.transport as Record<string, unknown>;
    assert.equal(transport.type, 'ws');
    assert.equal(transport.path, '/ws-path');
    assert.deepEqual(transport.headers, { Host: 'cdn.example.com' });
  });

  test('parses vless:// with Reality security and xtls-rprx-vision flow', () => {
    const [node] = parseClean(vlessRealityUri());
    assert.equal(node.protocol, 'vless');
    assert.equal(node.server, 'vless.example.com');
    assert.equal(node.port, 443);
    assert.equal(node.name, 'VLESS Reality Vision');

    assertValidOutbound(node, 'vless');
    const outbound = node.singboxOutbound;
    assert.equal(outbound.uuid, VLESS_UUID);
    assert.equal(outbound.flow, 'xtls-rprx-vision');

    const tls = outbound.tls as Record<string, unknown>;
    assert.equal(tls.enabled, true);
    assert.equal(tls.server_name, 'www.microsoft.com');
    assert.deepEqual(tls.reality, {
      enabled: true,
      public_key: REALITY_PUBLIC_KEY,
      short_id: 'ab12',
    });
    assert.deepEqual(tls.utls, { enabled: true, fingerprint: 'chrome' });
    // A plain tcp transport must not emit a transport object at all.
    assert.equal('transport' in outbound, false);
  });

  test('parses trojan:// with gRPC transport and TLS', () => {
    const [node] = parseClean(trojanGrpcUri());
    assert.equal(node.protocol, 'trojan');
    assert.equal(node.server, 'trojan.example.com');
    assert.equal(node.port, 443);
    assert.equal(node.name, 'Trojan gRPC');

    assertValidOutbound(node, 'trojan');
    const outbound = node.singboxOutbound;
    assert.equal(outbound.password, 's3cr3t-pass');

    const tls = outbound.tls as Record<string, unknown>;
    assert.equal(tls.enabled, true);
    assert.equal(tls.server_name, 'trojan.example.com');
    assert.deepEqual(tls.alpn, ['h2']);

    const transport = outbound.transport as Record<string, unknown>;
    assert.equal(transport.type, 'grpc');
    assert.equal(transport.service_name, 'trojan-svc');
  });

  test('parses ss:// in SIP002 form', () => {
    const [node] = parseClean(shadowsocksSip002Uri());
    assert.equal(node.protocol, 'shadowsocks');
    assert.equal(node.server, 'ss.example.com');
    assert.equal(node.port, 8388);
    assert.equal(node.name, 'SS SIP002');

    assertValidOutbound(node, 'shadowsocks');
    assert.equal(node.singboxOutbound.method, 'aes-256-gcm');
    assert.equal(node.singboxOutbound.password, 'ss-password');
  });

  test('parses ss:// in legacy fully-base64 form', () => {
    const [node] = parseClean(shadowsocksLegacyUri());
    assert.equal(node.protocol, 'shadowsocks');
    assert.equal(node.server, 'legacy.example.com');
    assert.equal(node.port, 8389);
    assert.equal(node.name, 'SS Legacy');

    assertValidOutbound(node, 'shadowsocks');
    assert.equal(node.singboxOutbound.method, 'aes-128-gcm');
    assert.equal(node.singboxOutbound.password, 'legacy-password');
  });

  test('parses socks5:// with credentials', () => {
    const [node] = parseClean('socks5://userA:passA@socks.example.com:1080#SOCKS%20Node');
    assert.equal(node.protocol, 'socks');
    assert.equal(node.server, 'socks.example.com');
    assert.equal(node.port, 1080);
    assert.equal(node.name, 'SOCKS Node');

    assertValidOutbound(node, 'socks');
    assert.equal(node.singboxOutbound.version, '5');
    assert.equal(node.singboxOutbound.username, 'userA');
    assert.equal(node.singboxOutbound.password, 'passA');
  });

  test('parses http:// and https:// proxy URIs', () => {
    const [plain] = parseClean('http://userB:passB@http.example.com:8080#HTTP%20Node');
    assert.equal(plain.protocol, 'http');
    assert.equal(plain.port, 8080);
    assert.equal(plain.name, 'HTTP Node');
    assertValidOutbound(plain, 'http');
    assert.equal(plain.singboxOutbound.username, 'userB');
    assert.equal(plain.singboxOutbound.password, 'passB');
    assert.equal('tls' in plain.singboxOutbound, false);

    const [secure] = parseClean('https://secure.example.com:443#HTTPS%20Node');
    assert.equal(secure.protocol, 'http');
    assert.equal(secure.port, 443);
    assert.deepEqual(secure.singboxOutbound.tls, {
      enabled: true,
      server_name: 'secure.example.com',
    });
  });

  test('parses hysteria2:// with TLS, SNI and obfuscation', () => {
    const [node] = parseClean(hysteria2Uri());
    assert.equal(node.protocol, 'hysteria2');
    assert.equal(node.server, 'hy2.example.com');
    assert.equal(node.port, 8443);
    assert.equal(node.name, 'Hysteria2 Node');

    assertValidOutbound(node, 'hysteria2');
    const outbound = node.singboxOutbound;
    assert.equal(outbound.password, 'hy2-password');
    assert.deepEqual(outbound.obfs, { type: 'salamander', password: 'obfs-pass' });
    const tls = outbound.tls as Record<string, unknown>;
    assert.equal(tls.enabled, true);
    assert.equal(tls.server_name, 'hy2.example.com');
    assert.equal(tls.insecure, true);
  });

  test('parses a Base64-encoded multi-line subscription', () => {
    const subscription = [vmessUri(), vlessRealityUri(), trojanGrpcUri(), shadowsocksSip002Uri()].join('\n');
    const encoded = Buffer.from(subscription, 'utf8').toString('base64');
    const nodes = parseClean(encoded);
    assert.equal(nodes.length, 4);
    assert.deepEqual(
      nodes.map((node) => node.protocol),
      ['vmess', 'vless', 'trojan', 'shadowsocks']
    );
  });

  test('parses a V2Ray JSON config (outbounds with vnext)', () => {
    const v2rayConfig = {
      outbounds: [
        {
          tag: 'v2ray-vmess',
          protocol: 'vmess',
          settings: {
            vnext: [
              {
                address: 'v2.example.com',
                port: 443,
                users: [{ id: VMESS_UUID, alterId: 0, security: 'auto' }],
              },
            ],
          },
          streamSettings: {
            network: 'ws',
            security: 'tls',
            tlsSettings: { serverName: 'v2.example.com', allowInsecure: true, alpn: ['h2'] },
            wsSettings: { path: '/v2ray-ws', headers: { Host: 'v2.example.com' } },
          },
        },
        {
          tag: 'v2ray-trojan',
          protocol: 'trojan',
          settings: {
            servers: [{ address: 'trojan2.example.com', port: 443, password: 'trojan-pass' }],
          },
          streamSettings: { network: 'tcp', security: 'tls', tlsSettings: { serverName: 'trojan2.example.com' } },
        },
        {
          tag: 'v2ray-socks',
          protocol: 'socks',
          settings: {
            servers: [
              {
                address: 'socks2.example.com',
                port: 1080,
                users: [{ user: 'jsonUser', pass: 'jsonPass' }],
              },
            ],
          },
        },
        { tag: 'direct-out', protocol: 'freedom', settings: {} },
      ],
    };

    const nodes = parseClean(JSON.stringify(v2rayConfig));
    assert.deepEqual(
      nodes.map((node) => node.protocol),
      ['vmess', 'trojan', 'socks']
    );
    assert.deepEqual(
      nodes.map((node) => node.name),
      ['v2ray-vmess', 'v2ray-trojan', 'v2ray-socks']
    );

    const [vmess, trojan, socks] = nodes;
    assertValidOutbound(vmess, 'vmess');
    assert.equal(vmess.server, 'v2.example.com');
    assert.equal(vmess.port, 443);
    assert.equal(vmess.singboxOutbound.uuid, VMESS_UUID);
    assert.equal((vmess.singboxOutbound.tls as Record<string, unknown>).insecure, true);
    assert.deepEqual(
      (vmess.singboxOutbound.transport as Record<string, unknown>).path,
      '/v2ray-ws'
    );

    assertValidOutbound(trojan, 'trojan');
    assert.equal(trojan.singboxOutbound.password, 'trojan-pass');

    assertValidOutbound(socks, 'socks');
    assert.equal(socks.singboxOutbound.username, 'jsonUser');
    assert.equal(socks.singboxOutbound.password, 'jsonPass');
    // The freedom outbound must be ignored, not turned into a proxy node.
    assert.equal(nodes.some((node) => node.server === 'direct-out'), false);
    // JSON outbounds must not leak their Clash/V2Ray tag into sing-box config.
    for (const node of nodes) assert.equal('tag' in node.singboxOutbound, false);
  });

  test('parses a sing-box JSON config array', () => {
    const singboxOutbounds = [
      {
        type: 'shadowsocks',
        tag: 'singbox-ss',
        server: 'singbox-ss.example.com',
        server_port: 8388,
        method: 'chacha20-ietf-poly1305',
        password: 'singbox-pass',
      },
      {
        type: 'hysteria2',
        tag: 'singbox-hy2',
        server: 'singbox-hy2.example.com',
        server_port: 8443,
        password: 'hy2-pass',
        tls: { enabled: true, server_name: 'singbox-hy2.example.com' },
      },
      { type: 'direct', tag: 'direct' },
    ];

    const nodes = parseClean(JSON.stringify({ outbounds: singboxOutbounds }));
    assert.deepEqual(
      nodes.map((node) => node.protocol),
      ['shadowsocks', 'hysteria2']
    );
    assert.equal(nodes[0].name, 'singbox-ss');
    assertValidOutbound(nodes[0], 'shadowsocks');
    assert.equal(nodes[0].singboxOutbound.method, 'chacha20-ietf-poly1305');
    assertValidOutbound(nodes[1], 'hysteria2');
    assert.deepEqual(nodes[1].singboxOutbound.tls, {
      enabled: true,
      server_name: 'singbox-hy2.example.com',
    });
  });

  test('parses a basic Clash YAML proxies block', () => {
    const nodes = parseClean(CLASH_YAML);
    assert.equal(nodes.length, 2, 'proxy-groups must not be parsed as nodes');
    assert.deepEqual(
      nodes.map((node) => node.protocol).sort(),
      ['shadowsocks', 'vmess']
    );
    assert.deepEqual(
      nodes.map((node) => node.name).sort(),
      ['clash-ss', 'clash-vmess']
    );
    const vmess = nodes.find((node) => node.protocol === 'vmess');
    const ss = nodes.find((node) => node.protocol === 'shadowsocks');
    assert.ok(vmess && ss);
    assert.equal(vmess.server, 'clash-vmess.example.com');
    assert.equal(vmess.port, 443);
    assert.equal(ss.server, 'clash-ss.example.com');
    assert.equal(ss.port, 8388);
    assert.equal(ss.singboxOutbound.password, 'clash-password');
  });

  test('parses bare host:port with defaultBareProtocol = "socks"', () => {
    const parsed = parseProxyInput('1.2.3.4:1080', undefined, undefined, 'socks');
    assert.deepEqual(parsed.errors, []);
    assert.equal(parsed.nodes.length, 1);
    const [node] = parsed.nodes;
    assert.equal(node.protocol, 'socks');
    assert.equal(node.server, '1.2.3.4');
    assert.equal(node.port, 1080);
    assertValidOutbound(node, 'socks');
    assert.equal(node.singboxOutbound.version, '5');

    // The default (no 4th argument) must also be socks.
    const [defaulted] = parseClean('7.8.9.10:1081');
    assert.equal(defaulted.protocol, 'socks');
  });

  test('parses bare host:port:user:pass with defaultBareProtocol = "http"', () => {
    const parsed = parseProxyInput('5.6.7.8:8080:userA:pass:word', undefined, undefined, 'http');
    assert.deepEqual(parsed.errors, []);
    assert.equal(parsed.nodes.length, 1);
    const [node] = parsed.nodes;
    assert.equal(node.protocol, 'http');
    assert.equal(node.server, '5.6.7.8');
    assert.equal(node.port, 8080);
    assertValidOutbound(node, 'http');
    assert.equal(node.singboxOutbound.username, 'userA');
    // A password may legitimately contain ':'.
    assert.equal(node.singboxOutbound.password, 'pass:word');
  });

  test('allocates unique local ports starting at 21001', () => {
    const nodes = parseClean(uriSample());
    assert.equal(nodes.length, 7);
    const ports = nodes.map((node) => node.localPort);
    assert.equal(new Set(ports).size, ports.length, 'local ports must be unique');
    assert.deepEqual(ports, [21001, 21002, 21003, 21004, 21005, 21006, 21007]);
    for (const port of ports) assert.ok(port >= 21001 && port <= 39999);

    // Existing ports must be skipped (the caller's set is not mutated).
    const used = new Set<number>([21001, 21002]);
    const [first] = parseClean(vmessUri(), used);
    assert.equal(first.localPort, 21003);
    assert.equal(used.has(21003), false);

    // Direct allocator contract.
    const allocatorPorts = new Set<number>();
    assert.equal(allocateLocalPort(allocatorPorts), 21001);
    assert.equal(allocateLocalPort(allocatorPorts), 21002);
    assert.equal(allocateLocalPort(new Set([21001, 21002, 21003])), 21004);

    // Every node's singboxOutbound must be check-ready and unique.
    for (const node of nodes) {
      const expected: Record<ProxyProtocol, string> = {
        vmess: 'vmess',
        vless: 'vless',
        trojan: 'trojan',
        shadowsocks: 'shadowsocks',
        socks: 'socks',
        http: 'http',
        hysteria2: 'hysteria2',
        wireguard: 'wireguard',
      };
      assertValidOutbound(node, expected[node.protocol]);
    }
  });

  test('reports unparsable lines without dropping valid nodes', () => {
    const mixed = [
      vmessUri(),
      'wireguard://unsupported-node',
      'this line is not a proxy at all',
      'trojan://pw@trojan2.example.com:443#Trojan%20Two',
    ].join('\n');

    const result = parseProxyInput(mixed);
    assert.equal(result.nodes.length, 2);
    assert.equal(result.nodes[0].protocol, 'vmess');
    assert.equal(result.nodes[1].protocol, 'trojan');
    assert.equal(result.errors.length, 2);
    assert.ok(result.errors.some((message) => message.includes('wireguard')));
  });

  test('decodeBase64Flexible accepts URL-safe, unpadded and padded input', () => {
    const payload = JSON.stringify({ hello: '世界', n: 42 });
    const standard = Buffer.from(payload, 'utf8').toString('base64');
    const urlSafe = standard.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    assert.equal(decodeBase64Flexible(standard), payload);
    assert.equal(decodeBase64Flexible(urlSafe), payload);
    assert.equal(decodeBase64Flexible(`  ${standard}  `), payload);
  });
});

// ===========================================================================
// Suite 2 — Real `bin/sing-box.exe check` validation
// ===========================================================================

describe(
  'sing-box config validation (real binary)',
  { skip: SINGBOX_AVAILABLE ? false : `sing-box binary not found at ${SINGBOX_BIN}` },
  () => {
    test('builds a browser config for mixed protocols that passes sing-box check', () => {
      const nodes = parseClean(uriSample());
      assert.equal(nodes.length, 7);

      const config = buildBrowserConfig(nodes);

      // Structure the app relies on for per-tab routing.
      assert.equal(config.inbounds.length, nodes.length);
      assert.equal(config.outbounds.length, nodes.length + 1);
      assert.equal(config.outbounds[0].type, 'direct');
      assert.equal(config.outbounds[0].tag, 'direct');
      for (const node of nodes) {
        const inbound = config.inbounds.find((entry) => entry.tag === `in-${node.id}`);
        assert.ok(inbound, `missing inbound for ${node.name}`);
        assert.equal(inbound.type, 'mixed');
        assert.equal(inbound.listen, '127.0.0.1');
        assert.equal(inbound.listen_port, node.localPort);
        assert.ok(
          config.outbounds.some((entry) => entry.tag === `out-${node.id}`),
          `missing outbound for ${node.name}`
        );
        assert.ok(
          config.route.rules.some(
            (rule) =>
              Array.isArray(rule.inbound) &&
              (rule.inbound as string[]).includes(`in-${node.id}`) &&
              rule.outbound === `out-${node.id}`
          ),
          `missing inbound->outbound rule for ${node.name}`
        );
      }
      assert.equal(config.route.rules[0].action, 'sniff');

      assertCheckOk(runSingboxCheck(config, 'browser-multi-protocol'), 'browser config');
    });

    test('builds a TUN config with per-app rules that passes sing-box check', () => {
      const nodes = parseClean(
        [vmessUri(), vlessRealityUri(), trojanGrpcUri(), shadowsocksSip002Uri()].join('\n')
      );
      assert.equal(nodes.length, 4);

      const [vmess, vless, trojan, unused] = nodes;
      const rules: AppRouteRule[] = [
        {
          id: 'rule-process-name-chrome',
          enabled: true,
          label: 'Chrome via VMess',
          matchType: 'process_name',
          matchValue: 'chrome.exe',
          targetNodeId: vmess.id,
        },
        {
          id: 'rule-process-path-app',
          enabled: true,
          label: 'App via VLESS',
          matchType: 'process_path',
          matchValue: 'C:\\Program Files\\Example\\example.exe',
          targetNodeId: vless.id,
        },
        {
          id: 'rule-direct',
          enabled: true,
          label: 'Steam direct',
          matchType: 'process_name',
          matchValue: 'steam.exe',
          targetNodeId: 'direct',
        },
        {
          id: 'rule-block',
          enabled: true,
          label: 'Block telemetry',
          matchType: 'process_name',
          matchValue: 'telemetry.exe',
          targetNodeId: 'block',
        },
        {
          id: 'rule-disabled',
          enabled: false,
          label: 'Disabled rule',
          matchType: 'process_name',
          matchValue: 'ignored.exe',
          targetNodeId: trojan.id,
        },
        {
          id: 'rule-extra-node',
          enabled: true,
          label: 'Extra node referenced by an enabled rule',
          matchType: 'process_name',
          matchValue: 'extra.exe',
          targetNodeId: unused.id,
        },
      ];
      const tunSettings: TunSettings = {
        enabled: true,
        defaultOutbound: vmess.id,
        strictRoute: true,
      };

      const config = buildTunConfig(nodes, rules, tunSettings);

      const tunInbound = config.inbounds.find((entry) => entry.tag === TUN_INBOUND_TAG);
      assert.ok(tunInbound);
      assert.equal(tunInbound.type, 'tun');
      const expectedInterfaceName =
        process.platform === 'win32'
          ? TUN_INTERFACE_NAME
          : process.platform === 'linux'
            ? LINUX_TUN_INTERFACE_NAME
            : undefined;
      assert.equal(tunInbound.interface_name, expectedInterfaceName);
      assert.deepEqual(tunInbound.address, [TUN_GATEWAY_ADDRESS, TUN_GATEWAY_ADDRESS_V6]);
      assert.equal(tunInbound.mtu, TUN_MTU);
      assert.equal(TUN_MTU, 9000);
      assert.equal(tunInbound.auto_route, true);
      assert.equal(tunInbound.strict_route, true);
      // No stack configured -> platform default (gVisor on Windows, kernel stack elsewhere).
      assert.equal(tunInbound.stack, defaultTunStackFor(process.platform));

      const mixedConfig = buildTunConfig(nodes, rules, { ...tunSettings, stack: 'mixed' });
      const mixedInbound = mixedConfig.inbounds.find((entry) => entry.tag === TUN_INBOUND_TAG);
      assert.equal(mixedInbound?.stack, 'mixed');

      // Referenced nodes only: vmess (default + rule), vless (rule) and the extra
      // node (enabled rule). Trojan is referenced solely by the *disabled* rule,
      // so it must not be emitted.
      const outboundTags = config.outbounds.map((entry) => entry.tag);
      assert.ok(outboundTags.includes('direct'));
      assert.ok(outboundTags.includes(`out-${vmess.id}`));
      assert.ok(outboundTags.includes(`out-${vless.id}`));
      assert.ok(outboundTags.includes(`out-${unused.id}`));
      assert.equal(outboundTags.includes(`out-${trojan.id}`), false);
      assert.equal(config.route.final, `out-${vmess.id}`);

      // Detoured DNS: one DoH (`https`) server per referenced node + FakeIP for system resolvers.
      const dnsTags = config.dns.servers.map((entry) => entry.tag);
      assert.ok(dnsTags.includes(`dns-${vmess.id}`));
      assert.ok(dnsTags.includes(`dns-${vless.id}`));
      assert.ok(dnsTags.includes(`dns-${unused.id}`));
      assert.ok(dnsTags.includes(FAKEIP_DNS_TAG));
      assert.equal(dnsTags.includes(`dns-${trojan.id}`), false);
      const detoured = config.dns.servers.find((entry) => entry.tag === `dns-${vmess.id}`);
      assert.ok(detoured);
      assert.equal(detoured.type, 'https');
      assert.equal(detoured.server, '1.1.1.1');
      assert.equal(detoured.detour, `out-${vmess.id}`);
      const fakeipServer = config.dns.servers.find((entry) => entry.tag === FAKEIP_DNS_TAG);
      assert.ok(fakeipServer);
      assert.equal(fakeipServer.type, 'fakeip');
      assert.equal(fakeipServer.inet4_range, FAKEIP_INET4_RANGE);
      assert.equal(fakeipServer.inet6_range, FAKEIP_INET6_RANGE);
      assert.ok(config.dns.rules);
      assert.equal(config.dns.independent_cache, true);
      // DNS rules prioritize local/LAN suffixes first, then assign instant <1ms FakeIP for
      // proxied app A/AAAA lookups (keeping per-node DoH for non-A/AAAA queries), direct
      // local-dns, domestic CN local-dns (when `localDnsForCn` is enabled), and catch-all FakeIP.
      assert.deepEqual(
        config.dns.rules.map((rule) => rule.server),
        [
          LOCAL_DNS_TAG,
          undefined,
          LOCAL_DNS_TAG,
          FAKEIP_DNS_TAG,
          `dns-${vless.id}`,
          FAKEIP_DNS_TAG,
          `dns-${vless.id}`,
          FAKEIP_DNS_TAG,
          `dns-${vmess.id}`,
          LOCAL_DNS_TAG,
          FAKEIP_DNS_TAG,
          `dns-${unused.id}`,
          LOCAL_DNS_TAG,
          FAKEIP_DNS_TAG,
        ]
      );
      const httpsSvcbRule = config.dns.rules.find(
        (rule) => Array.isArray(rule['query_type']) && (rule['query_type'] as string[]).includes('HTTPS')
      );
      assert.ok(httpsSvcbRule);
      assert.deepEqual(httpsSvcbRule['query_type'], ['HTTPS', 'SVCB']);
      assert.equal(httpsSvcbRule.action, 'predefined');
      assert.equal(httpsSvcbRule['rcode'], 'NOERROR');
      assert.ok(
        config.route.rules.some(
          (rule) =>
            Array.isArray(rule.process_name) &&
            (rule.process_name as string[]).includes('steam.exe') &&
            (rule.process_name as string[]).includes('steamwebhelper.exe') &&
            rule.outbound === 'direct'
        )
      );
      assert.ok(
        config.route.rules.some(
          (rule) =>
            Array.isArray((rule as Record<string, unknown>).process_path_regex) &&
            rule.outbound === `out-${vless.id}`
        )
      );
      assert.ok(
        Array.isArray(config.dns.rules[0]?.process_name) &&
          (config.dns.rules[0].process_name as string[]).includes('sing-box.exe')
      );
      assert.equal(config.dns.final, `dns-${vmess.id}`);

      // Loop prevention: browser-core sing-box.exe must stay direct
      assert.ok(
        config.route.rules.some(
          (rule) =>
            Array.isArray(rule.process_name) &&
            (rule.process_name as string[]).includes('sing-box.exe') &&
            rule.outbound === 'direct'
        )
      );

      // Route rules: direct rule, reject rule, and per-app proxy rules.
      assert.ok(
        config.route.rules.some(
          (rule) =>
            Array.isArray(rule.process_name) &&
            (rule.process_name as string[]).includes('steam.exe') &&
            rule.outbound === 'direct'
        )
      );
      assert.ok(
        config.route.rules.some(
          (rule) =>
            Array.isArray(rule.process_name) &&
            (rule.process_name as string[]).includes('telemetry.exe') &&
            rule.action === 'reject'
        )
      );
      assert.ok(
        config.route.rules.some(
          (rule) =>
            Array.isArray(rule.process_name) &&
            (rule.process_name as string[]).includes('extra.exe') &&
            rule.outbound === `out-${unused.id}`
        )
      );
      assert.ok(
        config.route.rules.some(
          (rule) =>
            Array.isArray(rule.process_path) &&
            (rule.process_path as string[]).includes('C:\\Program Files\\Example\\example.exe') &&
            rule.outbound === `out-${vless.id}`
        )
      );
      // Sniffing must time out at 100ms instead of the 300ms default, otherwise
      // WeChat MMTLS and other binary protocols stall on every new connection.
      const sniffRule = config.route.rules.find((rule) => rule.action === 'sniff');
      assert.ok(sniffRule, 'expected a sniff route rule');
      assert.equal(sniffRule.timeout, '100ms');

      // hijack-dns must be scoped to port 53 so binary UDP from WeChat/QQ/games on
      // other ports is not mistaken for DNS and dropped by the DNS stack.
      const hijackDnsRule = config.route.rules.find(
        (rule) => rule.protocol === 'dns' && rule.action === 'hijack-dns'
      );
      assert.ok(hijackDnsRule, 'expected a hijack-dns route rule');
      assert.ok(
        Array.isArray(hijackDnsRule.port) && (hijackDnsRule.port as number[]).includes(53),
        'hijack-dns must carry port: [53]'
      );

      // `WeChatAppEx.exe` reports to `report-online.sh.wxgateway.com`; the suffix must
      // stay out of FakeIP by resolving through the local CN resolver.
      assert.ok(CN_BYPASS_DOMAIN_SUFFIXES.includes('wxgateway.com'));

      assert.ok(
        config.route.rules.some((rule) =>
          isPrivateDirectRule(rule as Record<string, unknown>, [FAKEIP_INET4_RANGE, FAKEIP_INET6_RANGE])
        )
      );

      assertCheckOk(runSingboxCheck(config, 'tun-per-app'), 'TUN config');
    });

    test('rejects doomed IPv6 only for direct-routed traffic when the host has no global IPv6', () => {
      const nodes = parseClean([vmessUri(), vlessRealityUri()].join('\n'));
      const [unusedNode, vless] = nodes;
      void unusedNode;

      const rules: AppRouteRule[] = [
        {
          id: 'r-wechat',
          enabled: true,
          label: 'WeChat direct',
          matchType: 'process_name',
          matchValue: 'Weixin.exe',
          targetNodeId: 'direct',
        },
        {
          id: 'r-chrome',
          enabled: true,
          label: 'Chrome via node',
          matchType: 'process_name',
          matchValue: 'chrome.exe',
          targetNodeId: vless.id,
        },
      ];
      const tunSettings: TunSettings = {
        enabled: true,
        defaultOutbound: 'direct',
        strictRoute: true,
      };

      const namesOf = (rule: Record<string, unknown>): string[] => {
        const raw = rule['process_name'];
        if (Array.isArray(raw)) return raw.filter((v): v is string => typeof v === 'string');
        return typeof raw === 'string' ? [raw] : [];
      };

      // No global IPv6 on this host: a direct-routed IPv6 dial can only fail, so
      // it is rejected up front instead of being dialed and logged thousands of
      // times (WeChat's hardcoded addresses are the real-world case).
      const noV6 = buildTunConfig(nodes, rules, tunSettings, process.platform, {
        hostIpv6Available: false,
      });
      const rejects = noV6.route.rules.filter(
        (rule) => rule['ip_version'] === 6 && rule['action'] === 'reject'
      );
      // One sibling for the direct-targeted rule, plus the catch-all for the
      // `final: direct` fallthrough.
      assert.ok(rejects.length >= 2, `expected IPv6 rejects, got ${rejects.length}`);
      assert.ok(
        rejects.some((rule) => namesOf(rule as Record<string, unknown>).includes('Weixin.exe')),
        'the direct-targeted rule needs an IPv6 sibling'
      );
      // Traffic routed to a proxy must keep IPv6: the node terminates that
      // connection, so this host having no IPv6 is irrelevant.
      assert.ok(
        !rejects.some((rule) => namesOf(rule as Record<string, unknown>).includes('chrome.exe')),
        'proxy-routed IPv6 must not be rejected'
      );
      assertCheckOk(runSingboxCheck(noV6, 'tun-ipv6-reject'), 'TUN config with IPv6 reject');

      // A host that does have IPv6 must be left alone.
      const withV6 = buildTunConfig(nodes, rules, tunSettings, process.platform, {
        hostIpv6Available: true,
      });
      assert.equal(
        withV6.route.rules.filter((rule) => rule['ip_version'] === 6).length,
        0,
        'no IPv6 reject may be emitted when the host has global IPv6'
      );
    });

    test('orders process_path rules before process_name rules so two installs of one exe stay independent', () => {
      const nodes = parseClean([vmessUri(), vlessRealityUri()].join('\n'));
      assert.equal(nodes.length, 2);
      const [first, second] = nodes;

      const rules: AppRouteRule[] = [
        // Listed first on purpose: this is the broad rule that used to shadow every
        // per-install rule and pin both Antigravity instances to a single exit.
        {
          id: 'rule-shared-name',
          enabled: true,
          label: 'Shared exe name',
          matchType: 'process_name',
          matchValue: 'Antigravity.exe',
          targetNodeId: first.id,
        },
        {
          id: 'rule-install-a',
          enabled: true,
          label: 'Install A',
          matchType: 'process_path',
          matchValue: 'C:\\Users\\alpha\\AppData\\Local\\Programs\\antigravity\\Antigravity.exe',
          targetNodeId: second.id,
        },
        {
          id: 'rule-install-b',
          enabled: true,
          label: 'Install B',
          matchType: 'process_path',
          matchValue: 'C:\\Users\\beta\\AppData\\Local\\Programs\\antigravity\\Antigravity.exe',
          targetNodeId: first.id,
        },
      ];

      const config = buildTunConfig(nodes, rules, {
        enabled: true,
        defaultOutbound: 'direct',
        strictRoute: false,
      });

      const pathIndexes = config.route.rules
        .map((rule, index) => (Array.isArray(rule.process_path) ? index : -1))
        .filter((index) => index >= 0);
      const nameIndex = config.route.rules.findIndex(
        (rule) =>
          Array.isArray(rule.process_name) &&
          (rule.process_name as string[]).includes('Antigravity.exe'),
      );
      assert.equal(pathIndexes.length, 2);
      assert.ok(nameIndex > Math.max(...pathIndexes), 'process_name rule must come after process_path rules');

      const ruleFor = (userDir: string) =>
        config.route.rules.find(
          (rule) =>
            Array.isArray(rule.process_path) &&
            (rule.process_path as string[]).some((value) => value.includes(`\\${userDir}\\`)),
        );
      assert.equal(ruleFor('alpha')?.outbound, `out-${second.id}`);
      assert.equal(ruleFor('beta')?.outbound, `out-${first.id}`);

      assertCheckOk(runSingboxCheck(config, 'tun-same-exe-two-installs'), 'TUN config');
    });

    test('supports 6+ distinct apps routed to 6+ distinct proxy nodes simultaneously in TUN config', () => {
      const multiUri = [1, 2, 3, 4, 5, 6]
        .map((i) => `socks5://user${i}:pass${i}@10.0.0.${i}:108${i}#Node-${i}`)
        .join('\n');
      const nodes = parseClean(multiUri);
      assert.equal(nodes.length, 6);

      const rules: AppRouteRule[] = nodes.map((node, idx) => ({
        id: `multi-rule-${idx + 1}`,
        enabled: true,
        label: `App ${idx + 1}`,
        matchType: 'process_name',
        matchValue: `app${idx + 1}.exe`,
        targetNodeId: node.id,
      }));

      const config = buildTunConfig(nodes, rules, {
        enabled: true,
        defaultOutbound: 'direct',
        strictRoute: false,
        stack: 'gvisor',
        ipv4OnlyDns: true,
      });

      for (const [idx, node] of nodes.entries()) {
        assert.ok(config.outbounds.some((o) => o.tag === `out-${node.id}`));
        assert.ok(config.dns.servers.some((s) => s.tag === `dns-${node.id}` && s.type === 'https'));
        assert.ok(
          config.route.rules.some(
            (r) =>
              Array.isArray(r.process_name) &&
              (r.process_name as string[]).includes(`app${idx + 1}.exe`) &&
              r.outbound === `out-${node.id}`
          )
        );
      }
      assert.ok(config.dns.servers.some((s) => s.tag === FAKEIP_DNS_TAG && s.type === 'fakeip'));
      assertCheckOk(runSingboxCheck(config, 'tun-six-plus-apps'), 'TUN 6+ apps config');
    });
  }
);

// ===========================================================================
// Suite 3 — Real end-to-end multi-IP routing through sing-box
// ===========================================================================

interface LocalProxy {
  server: http.Server;
  port: number;
}

interface EchoServer {
  server: http.Server;
  port: number;
}

/**
 * Forward HTTP proxy that brands every request it forwards with `x-via-proxy`.
 *
 * sing-box's `http` outbound first sends `CONNECT <host>:<port>` and then runs
 * plain HTTP inside that tunnel, so the header has to be injected into the
 * tunneled request bytes; the absolute-form handler additionally makes this a
 * normal HTTP forward proxy for direct clients.
 */
async function startHeaderProxy(label: string): Promise<LocalProxy> {
  const inject = (requestHead: string): string => {
    const lines = requestHead.split('\r\n');
    lines.splice(1, 0, `x-via-proxy: ${label}`);
    return lines.join('\r\n');
  };

  const server = http.createServer((req, res) => {
    try {
      const target = new URL(req.url ?? '', 'http://placeholder.invalid');
      const upstream = http.request(
        {
          host: target.hostname,
          port: Number(target.port || 80),
          path: `${target.pathname}${target.search}`,
          method: req.method,
          headers: { ...req.headers, host: target.host, 'x-via-proxy': label },
        },
        (upstreamRes) => {
          res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
          upstreamRes.pipe(res);
        }
      );
      upstream.on('error', () => {
        if (!res.headersSent) res.writeHead(502);
        res.end('upstream-error');
      });
      req.pipe(upstream);
    } catch {
      if (!res.headersSent) res.writeHead(500);
      res.end('proxy-error');
    }
  });

  server.on('connect', (req, clientSocket, head) => {
    const [host, rawPort] = String(req.url ?? '').split(':');
    const port = Number(rawPort || 80);
    clientSocket.on('error', () => clientSocket.destroy());

    const upstream = net.connect(port, host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      let injected = false;
      let buffered = Buffer.alloc(0);

      const pump = (chunk: Buffer): void => {
        if (injected) {
          upstream.write(chunk);
          return;
        }
        buffered = Buffer.concat([buffered, chunk]);
        const headEnd = buffered.indexOf('\r\n\r\n');
        if (headEnd === -1) return;
        const requestHead = buffered.subarray(0, headEnd).toString('latin1');
        const rest = buffered.subarray(headEnd + 4);
        upstream.write(`${inject(requestHead)}\r\n\r\n`);
        if (rest.length > 0) upstream.write(rest);
        injected = true;
      };

      clientSocket.on('data', pump);
      if (head && head.length > 0) pump(head);
      upstream.on('data', (data) => clientSocket.write(data));
      upstream.on('end', () => clientSocket.end());
      upstream.on('error', () => clientSocket.destroy());
    });
    upstream.on('error', () => clientSocket.destroy());
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address() as net.AddressInfo;
  return { server, port: address.port };
}

async function startEchoServer(): Promise<EchoServer> {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(String(req.headers['x-via-proxy'] ?? 'none'));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address() as net.AddressInfo;
  return { server, port: address.port };
}

function waitForPort(port: number, timeoutMs = PORT_READY_TIMEOUT_MS): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  return new Promise<void>((resolve, reject) => {
    const attempt = (): void => {
      const socket = net.connect({ port, host: '127.0.0.1' });
      socket.once('connect', () => {
        socket.destroy();
        resolve();
      });
      socket.once('error', () => {
        socket.destroy();
        if (Date.now() > deadline) {
          reject(new Error(`timed out after ${timeoutMs}ms waiting for 127.0.0.1:${port}`));
        } else {
          setTimeout(attempt, 100);
        }
      });
    };
    attempt();
  });
}

/** Send an HTTP GET through a sing-box mixed inbound to the echo server. */
function getThroughLocalProxy(localPort: number, echoPort: number): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        host: '127.0.0.1',
        port: localPort,
        method: 'GET',
        path: `http://127.0.0.1:${echoPort}/`,
        headers: { host: `127.0.0.1:${echoPort}`, connection: 'close' },
        agent: false,
        timeout: 15_000,
      },
      (response) => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => {
          body += chunk;
        });
        response.on('end', () => resolve({ status: response.statusCode ?? 0, body }));
      }
    );
    request.on('error', reject);
    request.on('timeout', () => request.destroy(new Error(`request through 127.0.0.1:${localPort} timed out`)));
    request.end();
  });
}

async function closeServer(server: http.Server | undefined): Promise<void> {
  if (!server) return;
  // CONNECT tunnels stay open until both sides close; force them shut so the
  // teardown in `finally` cannot hang the test runner.
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

function killChild(child: ChildProcess | undefined): void {
  if (!child || child.killed || child.exitCode !== null) return;
  try {
    child.kill();
  } catch {
    // Already gone.
  }
}

async function findFreeEphemeralPort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as net.AddressInfo;
      srv.close(() => resolve(addr.port));
    });
  });
}

describe(
  'End-to-end multi-IP routing (real sing-box run)',
  { skip: SINGBOX_AVAILABLE ? false : `sing-box binary not found at ${SINGBOX_BIN}` },
  () => {
    test(
      'routes two nodes simultaneously through their own exit identities',
      { timeout: TEST_TIMEOUT_MS },
      async () => {
        const workDir = tempDir('mrb-e2e-');
        const configPath = path.join(workDir, 'browser-config.json');
        let proxyA: LocalProxy | undefined;
        let proxyB: LocalProxy | undefined;
        let echo: EchoServer | undefined;
        let child: ChildProcess | undefined;

        try {
          proxyA = await startHeaderProxy('Node-A');
          proxyB = await startHeaderProxy('Node-B');
          echo = await startEchoServer();

          const imported = parseProxyInput(
            `http://127.0.0.1:${proxyA.port}#Node-A\nhttp://127.0.0.1:${proxyB.port}#Node-B`
          );
          assert.deepEqual(imported.errors, []);
          assert.equal(imported.nodes.length, 2);
          const [nodeA, nodeB] = imported.nodes;
          // Avoid colliding with a live MultiRoute Browser instance listening on 21001+
          nodeA.localPort = await findFreeEphemeralPort();
          nodeB.localPort = await findFreeEphemeralPort();
          assert.equal(nodeA.name, 'Node-A');
          assert.equal(nodeB.name, 'Node-B');
          assert.equal(nodeA.protocol, 'http');
          assert.equal(nodeB.protocol, 'http');
          assert.equal(nodeA.server, '127.0.0.1');
          assert.equal(nodeB.server, '127.0.0.1');
          assert.equal(nodeA.port, proxyA.port);
          assert.equal(nodeB.port, proxyB.port);
          assert.notEqual(nodeA.localPort, nodeB.localPort);

          fs.writeFileSync(
            configPath,
            stringifySingboxConfig(buildBrowserConfig(imported.nodes)),
            'utf8'
          );

          // Reject configs sing-box itself would refuse, with a readable failure.
          const check = runSingboxCheck(buildBrowserConfig(imported.nodes), 'e2e-browser');
          assertCheckOk(check, 'e2e browser config');

          child = spawn(SINGBOX_BIN, ['run', '-c', configPath], {
            stdio: 'ignore',
            windowsHide: true,
          });
          let spawnError: Error | undefined;
          child.once('error', (error) => {
            spawnError = error;
          });

          // Fail fast if the process dies (or cannot start) before both inbounds listen.
          await Promise.race([
            Promise.all([waitForPort(nodeA.localPort), waitForPort(nodeB.localPort)]),
            new Promise<void>((_resolve, reject) => {
              child?.once('error', (error) => reject(error));
              child?.once('exit', (code, signal) => {
                reject(new Error(`sing-box exited before serving (code=${code}, signal=${signal})`));
              });
            }),
          ]);
          assert.equal(spawnError, undefined, `failed to spawn sing-box: ${spawnError?.message}`);

          // Both exits are exercised at the same time: one request per node.
          const [resultA, resultB] = await Promise.all([
            getThroughLocalProxy(nodeA.localPort, echo.port),
            getThroughLocalProxy(nodeB.localPort, echo.port),
          ]);

          assert.equal(resultA.status, 200, `Node-A request failed with HTTP ${resultA.status}`);
          assert.equal(resultB.status, 200, `Node-B request failed with HTTP ${resultB.status}`);
          assert.equal(resultA.body, 'Node-A', 'request via Node-A did not reach Proxy-A');
          assert.equal(resultB.body, 'Node-B', 'request via Node-B did not reach Proxy-B');
          assert.notEqual(resultA.body, resultB.body, 'both inbounds shared one exit node');

          // Repeat sequentially to prove routing is stable, not a one-shot race.
          assert.equal((await getThroughLocalProxy(nodeA.localPort, echo.port)).body, 'Node-A');
          assert.equal((await getThroughLocalProxy(nodeB.localPort, echo.port)).body, 'Node-B');
        } finally {
          killChild(child);
          await Promise.all([closeServer(proxyA?.server), closeServer(proxyB?.server), closeServer(echo?.server)]);
          if (child && child.exitCode === null) {
            await Promise.race([
              once(child, 'exit').then(() => undefined),
              new Promise<void>((resolve) => setTimeout(resolve, 5_000)),
            ]);
          }
          safeRemove(workDir);
        }
      }
    );
  }
);

describe('Country auto-fastest grouping', () => {
  test('groups nodes by country, ignores errored nodes, and resolves country:<CODE> to fastest', async () => {
    const {
      detectNodeCountry,
      groupNodesByCountry,
      resolveTargetNode,
    } = await import('../src/shared/countryGroups');

    const parsed = parseProxyInput(
      [
        'socks5://1.1.1.1:1080#ASIA-Japan-01-HY',
        'socks5://1.1.1.2:1080#🇯🇵 日本东京-02',
        'socks5://1.1.1.3:1080#NA-UnitedStates-01',
        'socks5://1.1.1.4:1080#美国洛杉矶-02',
      ].join('\n')
    ).nodes;

    parsed[0].latencyMs = null;
    parsed[0].testError = 'timeout';
    parsed[1].latencyMs = 45;
    parsed[2].latencyMs = 190;
    parsed[3].latencyMs = 78;

    assert.equal(detectNodeCountry(parsed[0]).code, 'JP');
    assert.equal(detectNodeCountry(parsed[2]).code, 'US');

    const groups = groupNodesByCountry(parsed);
    assert.equal(groups.length, 2);
    assert.equal(groups[0].code, 'JP');
    assert.equal(groups[0].fastestNode?.id, parsed[1].id);
    assert.equal(groups[0].bestLatencyMs, 45);
    assert.equal(groups[1].code, 'US');
    assert.equal(groups[1].fastestNode?.id, parsed[3].id);

    assert.equal(resolveTargetNode(parsed, 'country:JP')?.id, parsed[1].id);
    assert.equal(resolveTargetNode(parsed, 'country:US')?.id, parsed[3].id);

    const tunCfg = buildTunConfig(
      parsed,
      [
        {
          id: 'r_jp',
          enabled: true,
          label: 'Telegram',
          matchType: 'process_name',
          matchValue: 'Telegram.exe',
          targetNodeId: 'country:JP',
        },
      ],
      { enabled: true, defaultOutbound: 'country:US', strictRoute: false }
    );
    // JP has only 1 healthy node -> direct single outbound; US has 2 healthy nodes -> kernel urltest group.
    assert.ok(
      tunCfg.route.rules.some(
        (r) =>
          Array.isArray(r.process_name) &&
          (r.process_name as string[]).includes('Telegram.exe') &&
          r.outbound === `out-${parsed[1].id}`
      )
    );
    assert.equal(tunCfg.route.final, 'auto-US');
    const autoUs = tunCfg.outbounds.find((o) => o.tag === 'auto-US');
    const autoUsUrltest = tunCfg.outbounds.find((o) => o.tag === `auto-US${AUTO_URLTEST_SUFFIX}`);
    assert.ok(autoUs && autoUs.type === 'selector');
    assert.equal(autoUs.default, `auto-US${AUTO_URLTEST_SUFFIX}`);
    assert.ok(autoUsUrltest && autoUsUrltest.type === 'urltest');
    assert.deepEqual(autoUsUrltest.outbounds, [`out-${parsed[3].id}`, `out-${parsed[2].id}`].sort());
    // A dead member must be noticed within a minute, not three: with `3m` a tab
    // whose selected Japan node died sat on it for minutes.
    assert.equal(autoUsUrltest.interval, '1m');
    // TUN keeps connections: dropping every connection on the machine on a group
    // switch would interrupt apps that are retrying on their own.
    assert.equal(autoUsUrltest.interrupt_exist_connections, false);

    // The browser group is where a hung page is felt, so it gets the faster
    // interval -- but it must NOT drop existing connections on a group switch:
    // a jittery node then looks like "the browser is laggy" (pages reload every
    // minute). A page that really landed on a dead member is covered by the
    // tab's own retry instead.
    const browserCfg = buildBrowserConfig(parsed, { enableCountryUrltest: true });
    const autoUsBrowser = browserCfg.outbounds.find((o) => o.tag === 'auto-US');
    assert.ok(autoUsBrowser && autoUsBrowser.type === 'urltest');
    assert.equal(autoUsBrowser.interval, '1m');
    assert.equal(autoUsBrowser.interrupt_exist_connections, false);
    // JP has a single healthy node, so it must not get a kernel group at all.
    assert.equal(browserCfg.outbounds.some((o) => o.tag === 'auto-JP'), false);

    if (SINGBOX_AVAILABLE) {
      const check = runSingboxCheck(tunCfg, 'tun-country');
      assertCheckOk(check, 'tun country config');
    }
  });
});

function createZipFromDirectory(sourceDir: string, zipPath: string): void {
  if (process.platform === 'win32') {
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        'Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::CreateFromDirectory($env:MR_TEST_SRC, $env:MR_TEST_ZIP)',
      ],
      {
        env: { ...process.env, MR_TEST_SRC: sourceDir, MR_TEST_ZIP: zipPath },
        windowsHide: true,
      }
    );
    return;
  }

  execFileSync(
    'python3',
    [
      '-c',
      [
        'import os, zipfile',
        'src, dst = os.environ["MR_TEST_SRC"], os.environ["MR_TEST_ZIP"]',
        'with zipfile.ZipFile(dst, "w", zipfile.ZIP_DEFLATED) as zf:',
        '  for root, _dirs, files in os.walk(src):',
        '    for name in files:',
        '      full = os.path.join(root, name)',
        '      zf.write(full, os.path.relpath(full, src).replace(os.sep, "/"))',
      ].join('\n'),
    ],
    {
      env: { ...process.env, MR_TEST_SRC: sourceDir, MR_TEST_ZIP: zipPath },
    }
  );
}

function createZipSlipTestArchive(zipPath: string): void {
  if (process.platform === 'win32') {
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        'Add-Type -AssemblyName System.IO.Compression.FileSystem; $z = [System.IO.Compression.ZipFile]::Open($env:MR_EVIL_ZIP, "Create"); $e = $z.CreateEntry("../../outside.txt"); $w = New-Object System.IO.StreamWriter($e.Open()); $w.Write("pwn"); $w.Dispose(); $z.Dispose()',
      ],
      {
        env: { ...process.env, MR_EVIL_ZIP: zipPath },
        windowsHide: true,
      }
    );
    return;
  }

  execFileSync(
    'python3',
    [
      '-c',
      'import os, zipfile\nwith zipfile.ZipFile(os.environ["MR_EVIL_ZIP"], "w") as z:\n  z.writestr("../../outside.txt", b"pwn")\n',
    ],
    {
      env: { ...process.env, MR_EVIL_ZIP: zipPath },
    }
  );
}

describe('ExtensionManager (.zip extension import & cleanup)', () => {
  test('installs an extension from a nested-folder .zip, resolves i18n/metadata, and cleans up', async () => {
    const { ExtensionManager } = await import('../src/main/browser/extensionManager');

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mrb-ext-test-'));
    try {
      const srcDir = path.join(root, 'src-pkg', 'nested-ext');
      const localesDir = path.join(srcDir, '_locales', 'zh_CN');
      fs.mkdirSync(localesDir, { recursive: true });
      fs.writeFileSync(
        path.join(localesDir, 'messages.json'),
        JSON.stringify({
          extName: { message: '测试中文扩展' },
          extDesc: { message: '来自 ZIP 压缩包测试描述' },
        }),
        'utf8'
      );
      fs.writeFileSync(
        path.join(srcDir, 'manifest.json'),
        JSON.stringify({
          manifest_version: 3,
          name: '__MSG_extName__',
          version: '2.3.4',
          description: '__MSG_extDesc__',
          action: { default_popup: '/popup.html' },
          options_ui: { page: 'options.html' },
        }),
        'utf8'
      );
      fs.writeFileSync(path.join(srcDir, 'popup.html'), '<html>popup</html>', 'utf8');
      fs.writeFileSync(path.join(srcDir, 'options.html'), '<html>options</html>', 'utf8');

      const zipPath = path.join(root, 'demo-ext.zip');
      createZipFromDirectory(path.join(root, 'src-pkg'), zipPath);

      const userData = path.join(root, 'userData');
      const manager = new ExtensionManager(userData);
      const installed = await manager.installFromZip(zipPath);

      assert.equal(installed.name, '测试中文扩展');
      assert.equal(installed.version, '2.3.4');
      assert.equal(installed.description, '来自 ZIP 压缩包测试描述');
      assert.equal(installed.popupPath, 'popup.html');
      assert.equal(installed.optionsPath, 'options.html');
      assert.equal(installed.enabled, true);
      assert.equal(fs.existsSync(path.join(installed.dirPath, 'manifest.json')), true);

      manager.deleteExtensionFiles(installed);
      assert.equal(fs.existsSync(installed.dirPath), false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('supports CRX3 extraction, rejects zip-slip, and syncs Electron 35 direct session API while skipping incognito', async () => {
    const { ExtensionManager, extractCrxToZip, extractZipToDir } = await import(
      '../src/main/browser/extensionManager'
    );

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mrb-ext-adv-'));
    try {
      // 1. Build a valid minimal zip and wrap it in a CRX3 header
      const srcDir = path.join(root, 'crx-src');
      fs.mkdirSync(srcDir, { recursive: true });
      fs.writeFileSync(
        path.join(srcDir, 'manifest.json'),
        JSON.stringify({
          manifest_version: 3,
          name: 'CRX3 Demo Extension',
          version: '1.4.2',
          permissions: ['storage', 'tabs'],
          action: { default_popup: 'popup.html' },
        }),
        'utf8'
      );
      fs.writeFileSync(path.join(srcDir, 'popup.html'), '<html>crx3</html>', 'utf8');

      const innerZip = path.join(root, 'inner.zip');
      createZipFromDirectory(srcDir, innerZip);

      const zipBytes = fs.readFileSync(innerZip);
      const headerPlaceholder = Buffer.from('mock-crx3-protobuf-header');
      const crxHeader = Buffer.alloc(12 + headerPlaceholder.length);
      crxHeader.write('Cr24', 0, 'ascii');
      crxHeader.writeUInt32LE(3, 4);
      crxHeader.writeUInt32LE(headerPlaceholder.length, 8);
      headerPlaceholder.copy(crxHeader, 12);

      const crxPath = path.join(root, 'demo.crx');
      fs.writeFileSync(crxPath, Buffer.concat([crxHeader, zipBytes]));

      const extractedZip = path.join(root, 'extracted.zip');
      extractCrxToZip(crxPath, extractedZip);
      assert.deepEqual(fs.readFileSync(extractedZip), zipBytes);

      const manager = new ExtensionManager(path.join(root, 'userData'));
      const installed = await manager.installFromZip(crxPath);
      assert.equal(installed.name, 'CRX3 Demo Extension');
      assert.equal(installed.manifestVersion, 3);
      assert.deepEqual(installed.permissions, ['storage', 'tabs']);

      // 2. Verify Zip Slip protection
      const evilZip = path.join(root, 'evil.zip');
      createZipSlipTestArchive(evilZip);
      await assert.rejects(
        () => extractZipToDir(evilZip, path.join(root, 'safe-dest')),
        /Unsafe zip entry/i
      );

      // 3. Verify syncSessionExtensions with Electron 35 direct session API & incognito skip
      const loadedDirect: Array<{ id: string; path: string }> = [];
      const mockElectron35Session = {
        isPersistent: () => true,
        getAllExtensions: () => loadedDirect,
        loadExtension: async (dirPath: string) => {
          const item = { id: 'chrome-id-direct', path: dirPath };
          loadedDirect.push(item);
          return item;
        },
        removeExtension: (id: string) => {
          const idx = loadedDirect.findIndex((x) => x.id === id);
          if (idx >= 0) loadedDirect.splice(idx, 1);
        },
      };
      const changed = await manager.syncSessionExtensions(
        mockElectron35Session as never,
        [installed]
      );
      assert.equal(changed, true);
      assert.equal(installed.chromeId, 'chrome-id-direct');
      assert.equal(installed.lastError, undefined);

      // Non-persistent incognito session must be skipped without mutating lastError
      const mockIncognitoSession = {
        isPersistent: () => false,
        loadExtension: async () => {
          throw new Error('Incognito cannot load extensions');
        },
      };
      const incognitoChanged = await manager.syncSessionExtensions(
        mockIncognitoSession as never,
        [installed]
      );
      assert.equal(incognitoChanged, false);
      assert.equal(installed.lastError, undefined);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('AI Agent HTTP Server & MCP Server', () => {
  test('serves tab/snapshot/route/actions/pause/auth/CSRF security and connects via MCP handler', async () => {
    const { AgentControlServer } = await import('../src/main/agent/agentServer');
    const { formatSnapshotAsMarkdown } = await import('../src/main/agent/pageBridge');
    const { createMcpHandler } = await import('../src/mcp/server');

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mrb-agent-test-'));
    const tabMap = new Map<
      string,
      {
        id: string;
        title: string;
        url: string;
        isLoading: boolean;
        canGoBack: boolean;
        canGoForward: boolean;
        nodeId: string;
        partition: string;
        createdAt: number;
      }
    >();
    const seedTab = {
      id: 'tab_1',
      title: 'Example Domain',
      url: 'https://example.com/',
      isLoading: false,
      canGoBack: false,
      canGoForward: false,
      nodeId: 'direct',
      partition: 'persist:tab-tab_1',
      createdAt: Date.now(),
    };
    tabMap.set(seedTab.id, seedTab);
    let activeId: string | null = seedTab.id;
    const executedActions: string[] = [];

    const makeSnapshot = (tabId: string) => {
      const t = tabMap.get(tabId) ?? seedTab;
      const snap = {
        tabId: t.id,
        url: t.url,
        title: t.title,
        viewport: { width: 1280, height: 800, scrollX: 0, scrollY: 0, scrollHeight: 1600 },
        headings: [{ level: 1, text: 'Example Domain' }],
        elements: [
          {
            ref: 'e1',
            tag: 'a',
            role: 'link',
            text: 'More information...',
            href: 'https://www.iana.org/domains/example',
            inViewport: true,
            rect: { x: 20, y: 120, width: 140, height: 24 },
          },
        ],
        readableText: 'This domain is for use in illustrative examples.',
        markdown: '',
        capturedAt: Date.now(),
      };
      snap.markdown = formatSnapshotAsMarkdown(snap);
      return snap;
    };

    const server = new AgentControlServer({
      userDataDir: root,
      settings: {
        apiEnabled: true,
        apiPort: 0,
        requireAuth: false,
        authToken: 'secret-token-123',
        cdpEnabled: true,
        cdpPort: 9222,
        highlightActions: true,
      },
      adapter: {
        getWindows: () => [{ windowId: 1, focused: true, tabCount: tabMap.size, activeTabId: activeId }],
        listTabs: () =>
          [...tabMap.values()].map((t) => ({ ...t, windowId: 1, active: t.id === activeId })),
        getTab: (tabId) => {
          const found = tabMap.get(tabId);
          return found ? { ...found, windowId: 1, active: found.id === activeId } : undefined;
        },
        getActiveTabId: () => activeId,
        createTab: async (opts) => {
          const id = `tab_${tabMap.size + 1}`;
          const created = {
            id,
            title: opts?.url || '新标签页',
            url: opts?.url || 'about:home',
            isLoading: false,
            canGoBack: false,
            canGoForward: false,
            nodeId: opts?.nodeId || 'direct',
            partition: `persist:tab-${id}`,
            createdAt: Date.now(),
          };
          tabMap.set(id, created);
          activeId = id;
          return created;
        },
        closeTab: async (tabId) => {
          const ok = tabMap.delete(tabId);
          if (activeId === tabId) activeId = [...tabMap.keys()][0] ?? null;
          return ok;
        },
        activateTab: async (tabId) => {
          if (!tabMap.has(tabId)) return false;
          activeId = tabId;
          return true;
        },
        detachTab: async (tabId) => {
          const found = tabMap.get(tabId);
          return found ? { windowId: 2, tab: found } : null;
        },
        setTabNode: async (tabId, nodeId) => {
          const found = tabMap.get(tabId);
          if (!found) return null;
          found.nodeId = nodeId;
          return found;
        },
        clearTabData: async () => true,
        navigateTab: async (tabId, url) => {
          const found = tabMap.get(tabId);
          if (!found) return null;
          found.url = url;
          return found;
        },
        goBack: async () => true,
        goForward: async () => true,
        reloadTab: async () => true,
        stopTab: async () => true,
        getSnapshot: async (tabId) => makeSnapshot(tabId),
        getText: async () => 'This domain is for use in illustrative examples.',
        getScreenshot: async () => ({
          format: 'png',
          mimeType: 'image/png',
          base64: Buffer.from('pngbytes').toString('base64'),
          width: 100,
          height: 80,
        }),
        getConsoleLogs: () => [],
        click: async (_tabId, p) => {
          executedActions.push(`click:${p.ref ?? p.selector ?? ''}`);
          return { ok: true };
        },
        type: async (_tabId, p) => {
          executedActions.push(`type:${p.text}`);
          return { ok: true };
        },
        press: async (_tabId, p) => {
          executedActions.push(`press:${p.key}`);
          return { ok: true };
        },
        select: async () => ({ ok: true }),
        scroll: async () => ({ ok: true, scrollX: 0, scrollY: 300 }),
        wait: async () => ({ ok: true, matched: true }),
        eval: async () => 42,
        listNodes: () => [],
        testNode: async () => null,
        listExtensions: () => [],
        installExtensionZip: async () => {
          throw new Error('not needed');
        },
        listSkills: () => [
          {
            id: 'skill_multi_ip_check',
            name: '多地区出口 IP 巡检',
            description: 'demo',
            steps: [{ type: 'navigate', url: 'https://api.ip.sb/geoip' }, { type: 'snapshot' }],
            createdAt: Date.now(),
            runCount: 0,
          },
        ],
        runSkill: async (skillId, targets) => ({
          skillId,
          skillName: '多地区出口 IP 巡检',
          startedAt: Date.now(),
          durationMs: 12,
          results: targets.map((t, idx) => ({
            targetNodeId: t,
            resolvedNodeName: t,
            exitIp: `198.51.100.${idx + 1}`,
            tabId: `tab_${idx + 1}`,
            url: 'https://api.ip.sb/geoip',
            ok: true,
            summary: 'ok',
            tokensSaved: 400,
            tokensUsed: 80,
          })),
          taskRecord: {
            id: 'task_demo',
            title: '多地区出口 IP 巡检',
            clientName: 'Antigravity Test',
            status: 'done',
            startedAt: Date.now(),
            durationMs: 12,
            tokensSaved: 800,
            tokensUsed: 160,
            steps: [{ type: 'snapshot' }],
          },
        }),
        listTasks: () => [],
        getStats: () => ({
          totalTasks: 1,
          totalActions: 2,
          tokensSaved: 800,
          tokensUsed: 160,
          secondsSaved: 20,
        }),
      },
    });

    try {
      const status = await server.start();
      assert.equal(status.running, true);
      assert.ok(status.port > 0);
      assert.equal(fs.existsSync(path.join(root, 'agent-endpoint.json')), true);

      // 1. Cross-origin CSRF protection
      const csrfRes = await fetch(`${status.url}/api/v1/tabs`, {
        headers: { Origin: 'https://evil.example' },
      });
      assert.equal(csrfRes.status, 403);

      // 2. Health & Capabilities
      const health = (await (await fetch(`${status.url}/api/v1/health`)).json()) as {
        ok: boolean;
        tabCount: number;
      };
      assert.equal(health.ok, true);
      assert.equal(health.tabCount, 1);

      // 3. Batch actions & route
      const routeRes = await fetch(`${status.url}/api/v1/tabs/active/route`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ nodeId: 'country:JP' }),
      });
      assert.equal(routeRes.status, 200);
      assert.equal(tabMap.get('tab_1')?.nodeId, 'country:JP');

      const actRes = await fetch(`${status.url}/api/v1/tabs/active/actions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          actions: [
            { type: 'click', ref: 'e1' },
            { type: 'type', ref: 'e2', text: 'hello' },
            { type: 'press', key: 'Enter' },
          ],
          snapshotAfter: true,
        }),
      });
      assert.equal(actRes.status, 200);
      assert.deepEqual(executedActions, ['click:e1', 'type:hello', 'press:Enter']);

      // 4. Pause / Resume kill-switch
      await fetch(`${status.url}/api/v1/pause`, { method: 'POST' });
      const pausedClick = await fetch(`${status.url}/api/v1/tabs/active/click`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ref: 'e1' }),
      });
      assert.equal(pausedClick.status, 423);
      await fetch(`${status.url}/api/v1/resume`, { method: 'POST' });

      // 5. MCP handler over live AgentControlServer (including client tracking + multi-IP skills)
      const mcp = createMcpHandler(status.url);
      const initResp = (await mcp({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { clientInfo: { name: 'Antigravity Test' } },
      })) as {
        result: { protocolVersion: string };
      };
      assert.equal(initResp.result.protocolVersion, '2024-11-05');

      const toolsResp = (await mcp({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })) as {
        result: { tools: Array<{ name: string }> };
      };
      assert.ok(toolsResp.result.tools.some((t) => t.name === 'browser_snapshot'));
      assert.ok(toolsResp.result.tools.some((t) => t.name === 'browser_set_tab_proxy'));
      assert.ok(toolsResp.result.tools.some((t) => t.name === 'browser_run_skill'));

      const snapResp = (await mcp({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'browser_snapshot', arguments: {} },
      })) as { result: { content: Array<{ type: string; text?: string }> } };
      assert.ok(snapResp.result.content[0].text?.includes('[e1]'));

      const skillRunResp = (await mcp({
        jsonrpc: '2.0',
        id: 31,
        method: 'tools/call',
        params: {
          name: 'browser_run_skill',
          arguments: { skillId: 'skill_multi_ip_check', targets: ['country:JP', 'country:US'] },
        },
      })) as { result: { content: Array<{ type: string; text?: string }> } };
      assert.ok(skillRunResp.result.content[0].text?.includes('198.51.100.2'));

      const agentsRes = (await (await fetch(`${status.url}/api/v1/agents`)).json()) as {
        agents: Array<{ name: string; protocol: string }>;
      };
      assert.ok(
        agentsRes.agents.some((a) => a.name === 'Antigravity Test' && a.protocol === 'mcp')
      );

      const shotResp = (await mcp({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'browser_screenshot', arguments: {} },
      })) as { result: { content: Array<{ type: string; data?: string; mimeType?: string }> } };
      assert.equal(shotResp.result.content[0].type, 'image');
      assert.equal(shotResp.result.content[0].mimeType, 'image/png');

      // 6. Bearer Token auth enforcement
      await server.reconfigure({
        apiEnabled: true,
        apiPort: status.port,
        requireAuth: true,
        authToken: 'secret-token-123',
        cdpEnabled: true,
        cdpPort: 9222,
        highlightActions: true,
      });
      const unauth = await fetch(`${status.url}/api/v1/tabs`);
      assert.equal(unauth.status, 401);
      const authed = await fetch(`${status.url}/api/v1/tabs`, {
        headers: { Authorization: 'Bearer secret-token-123' },
      });
      assert.equal(authed.status, 200);
    } finally {
      await server.stop();
      assert.equal(fs.existsSync(path.join(root, 'agent-endpoint.json')), false);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('CountryHealthMonitor (auto-refresh & failover)', () => {
  const makeNode = (id: string, name: string, latencyMs?: number, testError?: string): ProxyNode => ({
    id,
    name,
    protocol: 'socks',
    server: '127.0.0.1',
    port: 1080,
    singboxOutbound: { type: 'socks', tag: `out-${id}`, server: '127.0.0.1', server_port: 1080 },
    localPort: 21000 + Number(id.replace(/\D/g, '') || 1),
    latencyMs: latencyMs ?? null,
    testError,
    lastTestedAt: latencyMs || testError ? Date.now() - 60_000 : undefined,
    createdAt: Date.now(),
  });

  test('collectActiveTargets extracts deduplicated country codes and pinned nodes from active tabs, enabled rules, and defaultOutbound', () => {
    const rules: AppRouteRule[] = [
      { id: 'r1', enabled: true, label: 'App1', matchType: 'process_name', matchValue: 'a.exe', targetNodeId: 'country:MY' },
      { id: 'r2', enabled: false, label: 'Disabled', matchType: 'process_name', matchValue: 'b.exe', targetNodeId: 'country:US' },
      { id: 'r3', enabled: true, label: 'Blocked', matchType: 'process_name', matchValue: 'c.exe', targetNodeId: 'block' },
      { id: 'r4', enabled: true, label: 'Pinned', matchType: 'process_name', matchValue: 'd.exe', targetNodeId: 'node_sg_1' },
    ];
    const active = collectActiveTargets(['direct', 'country:JP', 'country:MY'], rules, 'node_de_1');
    assert.deepEqual(active.countryCodes.sort(), ['JP', 'MY']);
    assert.deepEqual(active.pinnedNodeIds.sort(), ['node_de_1', 'node_sg_1']);
  });

  test('automatically fails over when cached fastest country node dies and avoids reload when healthy winner stays unchanged', async () => {
    // Case A: TUN was pinned to a single healthy MY node (`out-my-1`, because
    // `my-2` previously failed). When `my-1` dies and `my-2` recovers, TUN MUST
    // reload to fail over to `out-my-2`.
    let nodes: ProxyNode[] = [
      makeNode('my-1', 'Malaysia-01', 100),
      { ...makeNode('my-2', 'Malaysia-02', 250), latencyMs: null, testError: '先前超时' },
    ];
    const rules: AppRouteRule[] = [
      { id: 'r-my', enabled: true, label: 'Bili', matchType: 'process_name', matchValue: 'bili.exe', targetNodeId: 'country:MY' },
    ];

    let reloadSignals = 0;
    const simulateMy1Dead = true;

    const monitor = new CountryHealthMonitor({
      getNodes: () => nodes,
      mergeNodes: (updatedById) => {
        nodes = nodes.map((n) => updatedById.get(n.id) ?? n);
        return nodes;
      },
      getActiveTargets: () => ({
        tabNodeIds: ['country:MY'],
        appRules: rules,
        defaultOutbound: 'direct',
      }),
      isBrowserCoreRunning: () => true,
      isManualTestRunning: () => false,
      probeNode: async (node) => {
        if (node.id === 'my-1' && simulateMy1Dead) {
          return { ...node, latencyMs: null, testError: '请求超时 (4500ms)', lastTestedAt: Date.now() };
        }
        if (node.id === 'my-2') {
          return { ...node, latencyMs: 180, testError: undefined, lastTestedAt: Date.now() };
        }
        return { ...node, latencyMs: 95, testError: undefined, lastTestedAt: Date.now() };
      },
      onNodesUpdated: async ({ tunTargetChanged }) => {
        if (tunTargetChanged) reloadSignals += 1;
      },
    });

    const sigBefore = computeResolvedTunSignature(nodes, rules, 'direct');
    assert.equal(sigBefore, 'default=direct|r-my=out-my-1');

    // Run 1: my-1 is dead and my-2 recovers -> monitor fails over to my-2 and signals TUN reload
    const res1 = await monitor.checkNow('scheduled');
    assert.equal(res1.probed, 2);
    assert.equal(res1.tunTargetChanged, true);
    assert.deepEqual(res1.switchedCountries, ['MY']);
    assert.equal(reloadSignals, 1);
    assert.equal(nodes.find((n) => n.id === 'my-1')?.testError, '请求超时 (4500ms)');
    assert.equal(nodes.find((n) => n.id === 'my-2')?.latencyMs, 180);

    // Run 2: my-2 stays healthy and my-1 stays dead -> winner stays my-2, no TUN reload
    const res2 = await monitor.checkNow('scheduled');
    assert.equal(res2.tunTargetChanged, false);
    assert.deepEqual(res2.switchedCountries, []);
    assert.equal(reloadSignals, 1);

    // Case B: TUN is already running a 2-node kernel urltest group `auto-MY[my-1, my-2]`.
    // When `my-1` dies while `my-2` stays healthy inside `auto-MY`, sing-box's
    // kernel urltest already fails over to `my-2` with zero socket drops, so a
    // scheduled patrol must switch the browser winner without tearing down TUN.
    let poolNodes: ProxyNode[] = [
      makeNode('my-1', 'Malaysia-01', 100),
      makeNode('my-2', 'Malaysia-02', 250),
    ];
    let poolTunReloads = 0;
    const poolMonitor = new CountryHealthMonitor({
      getNodes: () => poolNodes,
      mergeNodes: (updatedById) => {
        poolNodes = poolNodes.map((n) => updatedById.get(n.id) ?? n);
        return poolNodes;
      },
      getActiveTargets: () => ({
        tabNodeIds: ['country:MY'],
        appRules: rules,
        defaultOutbound: 'direct',
      }),
      isBrowserCoreRunning: () => true,
      isManualTestRunning: () => false,
      probeNode: async (node) => {
        if (node.id === 'my-1') {
          return { ...node, latencyMs: null, testError: '请求超时 (4500ms)', lastTestedAt: Date.now() };
        }
        return { ...node, latencyMs: 180, testError: undefined, lastTestedAt: Date.now() };
      },
      onNodesUpdated: async ({ tunTargetChanged }) => {
        if (tunTargetChanged) poolTunReloads += 1;
      },
    });
    poolMonitor.syncTunState(poolNodes, rules, 'direct');
    assert.equal(
      computeResolvedTunSignature(poolNodes, rules, 'direct'),
      'default=direct|r-my=auto-MY[my-1,my-2]',
    );
    const poolRes = await poolMonitor.checkNow('scheduled');
    assert.deepEqual(poolRes.switchedCountries, ['MY']);
    assert.equal(
      poolRes.tunTargetChanged,
      false,
      '2-node auto-MY collapsing to healthy member my-2 already inside running auto-MY must not restart TUN',
    );
    assert.equal(poolTunReloads, 0);
  });

  test('keeps the TUN signature stable when the fastest node inside a country changes', () => {
    // Regression guard for the "WeChat loses network every few minutes" bug:
    // the health monitor used to hash the *node id* of the current fastest node,
    // so a country target that is actually served by a kernel `urltest` group
    // looked like a route change every time speeds shuffled. That forced a full
    // sing-box TUN restart (~5s of blackholed traffic) on a timer.
    const nodes: ProxyNode[] = [
      makeNode('my-1', 'Malaysia-01', 100),
      makeNode('my-2', 'Malaysia-02', 250),
    ];
    const rules: AppRouteRule[] = [
      {
        id: 'r-my',
        enabled: true,
        label: 'Bili',
        matchType: 'process_name',
        matchValue: 'bili.exe',
        targetNodeId: 'country:MY',
      },
    ];

    const before = computeResolvedTunSignature(nodes, rules, 'direct');
    assert.equal(before, 'default=direct|r-my=auto-MY[my-1,my-2]');

    // my-2 becomes the fastest; both stay healthy.
    const reordered: ProxyNode[] = [
      { ...nodes[0], latencyMs: 400 },
      { ...nodes[1], latencyMs: 60 },
    ];
    const after = computeResolvedTunSignature(reordered, rules, 'direct');
    assert.equal(after, before, 'a best-node flip must not look like a route change');

    // Losing one of the two healthy nodes is a real change: the group collapses
    // to a single outbound, so a reload is (correctly) requested.
    const degraded: ProxyNode[] = [
      { ...nodes[0], testError: '请求超时 (4500ms)' },
      nodes[1],
    ];
    assert.notEqual(computeResolvedTunSignature(degraded, rules, 'direct'), before);
  });

  test('preserves previously healthy node cache when startup check fails completely offline and retries', async () => {
    let nodes: ProxyNode[] = [
      makeNode('us-1', 'US-01', 120),
      makeNode('jp-1', 'JP-01', 90),
    ];
    const rules: AppRouteRule[] = [
      { id: 'r-us', enabled: true, label: 'AppUS', matchType: 'process_name', matchValue: 'a.exe', targetNodeId: 'country:US' },
      { id: 'r-jp', enabled: true, label: 'AppJP', matchType: 'process_name', matchValue: 'b.exe', targetNodeId: 'country:JP' },
    ];

    let offline = true;
    let mergeCalls = 0;
    const monitor = new CountryHealthMonitor({
      getNodes: () => nodes,
      mergeNodes: (updatedById) => {
        mergeCalls += 1;
        nodes = nodes.map((n) => updatedById.get(n.id) ?? n);
        return nodes;
      },
      getActiveTargets: () => ({
        tabNodeIds: [],
        appRules: rules,
        defaultOutbound: 'direct',
      }),
      isBrowserCoreRunning: () => true,
      isManualTestRunning: () => false,
      startupRetryDelayMs: 60,
      probeNode: async (node) => {
        if (offline) {
          return { ...node, latencyMs: null, testError: '请求超时 (4500ms)', lastTestedAt: Date.now() };
        }
        return { ...node, latencyMs: node.id === 'us-1' ? 110 : 85, testError: undefined, lastTestedAt: Date.now() };
      },
      onNodesUpdated: async () => {},
    });

    try {
      const res1 = await monitor.checkNow('startup');
      assert.equal(res1.probed, 0);
      assert.equal(mergeCalls, 0);
      assert.equal(nodes[0]?.testError, undefined);
      assert.equal(nodes[0]?.latencyMs, 120);

      // Network recovers before the scheduled startup retry fires.
      offline = false;
      await new Promise((resolve) => setTimeout(resolve, 160));
      assert.equal(mergeCalls, 1);
      assert.equal(nodes.find((n) => n.id === 'us-1')?.latencyMs, 110);
      assert.equal(nodes.find((n) => n.id === 'jp-1')?.latencyMs, 85);
    } finally {
      monitor.stop();
    }
  });
});

describe('StateStore AI defaults, task session aggregation & debounced flush', () => {
  test('enables Bearer auth with generated token by default and aggregates sequential tasks', async () => {
    const { StateStore, createDefaultAiSettings } = await import('../src/main/storage/store');

    const defaults = createDefaultAiSettings();
    assert.equal(defaults.requireAuth, true);
    assert.match(defaults.authToken, /^[0-9a-f]{32}$/);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mrb-store-ai-'));
    try {
      const store = new StateStore(dir);
      store.load();

      const t0 = 1_700_000_000_000;
      const first = store.upsertAiTaskSession(
        {
          title: '导航到示例页',
          clientName: 'MCP-Test',
          tabId: 'tab_a',
          url: 'https://example.com',
          nodeId: 'direct',
          targets: ['direct'],
          status: 'done',
          startedAt: t0,
          durationMs: 100,
          tokensSaved: 0,
          tokensUsed: 40,
          steps: [{ type: 'navigate', url: 'https://example.com' }],
          summary: '打开页面',
        },
        60_000,
        'none'
      );
      assert.equal(first.merged, false);

      const second = store.upsertAiTaskSession(
        {
          title: '点击按钮',
          clientName: 'MCP-Test',
          tabId: 'tab_a',
          url: 'https://example.com',
          nodeId: 'direct',
          targets: ['direct'],
          status: 'done',
          startedAt: t0 + 5_000,
          durationMs: 50,
          tokensSaved: 300,
          tokensUsed: 60,
          steps: [{ type: 'click', ref: 'e1' }],
          summary: '点击登录',
        },
        60_000,
        'none'
      );
      assert.equal(second.merged, true);
      assert.equal(second.task.id, first.task.id);
      assert.equal(second.task.steps.length, 2);
      assert.equal(second.task.tokensSaved, 300);
      assert.equal(second.task.tokensUsed, 100);
      assert.equal(second.task.durationMs, 5_050);

      // Different tab starts a separate task record
      const third = store.upsertAiTaskSession(
        {
          title: '另一标签操作',
          clientName: 'MCP-Test',
          tabId: 'tab_b',
          url: 'https://example.org',
          nodeId: 'direct',
          targets: ['direct'],
          status: 'done',
          startedAt: t0 + 6_000,
          durationMs: 40,
          tokensSaved: 0,
          tokensUsed: 30,
          steps: [{ type: 'snapshot' }],
          summary: '读取页面',
        },
        60_000,
        'debounced'
      );
      assert.equal(third.merged, false);
      assert.equal(store.getAiTasks().length, 2);

      // schedulePersist + flush writes cleanly to disk
      assert.equal(fs.existsSync(store.getStatePath()), false);
      store.flush();
      assert.equal(fs.existsSync(store.getStatePath()), true);

      const reloaded = new StateStore(dir);
      reloaded.load();
      assert.equal(reloaded.getAiTasks().length, 2);
      assert.equal(reloaded.getAiTasks()[1].steps.length, 2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

async function getFreeTcpPort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as net.AddressInfo;
      const port = addr.port;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function runExeAsync(exePath: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(exePath, args, { windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (d) => {
      stdout += String(d);
    });
    child.stderr?.on('data', (d) => {
      stderr += String(d);
    });
    child.once('error', reject);
    child.once('exit', (code) => {
      resolve({ code: code ?? -1, stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });
}

describe('BrowserSettings & Search Engine presets', () => {
  test('builds search URLs for Bing, Google (Chrome), DuckDuckGo, Baidu, custom templates and persists in StateStore', async () => {
    assert.equal(buildSearchUrl('prismx proxy'), 'https://www.bing.com/search?q=prismx%20proxy');
    assert.equal(
      buildSearchUrl('prismx proxy', { searchEngine: 'google' }),
      'https://www.google.com/search?q=prismx%20proxy'
    );
    assert.equal(
      buildSearchUrl('prismx', { searchEngine: 'duckduckgo' }),
      'https://duckduckgo.com/?q=prismx'
    );
    assert.equal(
      buildSearchUrl('prismx', { searchEngine: 'baidu' }),
      'https://www.baidu.com/s?wd=prismx'
    );
    assert.equal(
      buildSearchUrl('hello world', {
        searchEngine: 'custom',
        customSearchUrl: 'https://kagi.com/search?q=%s',
      }),
      'https://kagi.com/search?q=hello%20world'
    );
    // Unsafe / non-HTTP custom templates safely fall back to Bing
    assert.equal(
      buildSearchUrl('test', { searchEngine: 'custom', customSearchUrl: 'javascript:alert(1)' }),
      'https://www.bing.com/search?q=test'
    );
    assert.equal(getSearchEngineDisplay({ searchEngine: 'google' }).name, 'Google');
    // Custom search engine without a valid URL falls back consistently to Bing
    assert.equal(getSearchEngineDisplay({ searchEngine: 'custom' }).name, 'Bing');
    assert.equal(getSearchEngineDisplay({ searchEngine: 'custom' }).homeUrl, 'https://www.bing.com/');
    assert.equal(
      getSearchEngineDisplay({ searchEngine: 'custom', customSearchUrl: 'javascript:alert(1)' }).homeUrl,
      'https://www.bing.com/'
    );

    const { StateStore } = await import('../src/main/storage/store');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mrb-store-search-'));
    try {
      const store = new StateStore(dir);
      store.load();
      assert.equal(store.getBrowserSettings().searchEngine, 'bing');
      assert.equal(store.getBrowserSettings().alignLocaleWithExit, false);
      assert.equal(store.getTunSettings().ipv4OnlyDns, true);
      assert.equal(store.getTunSettings().stack, defaultTunStackFor(process.platform));
      assert.equal(store.getTunSettings().stackMigrated, true);

      store.setBrowserSettings({ searchEngine: 'google', alignLocaleWithExit: true });
      store.setTunSettings({ ipv4OnlyDns: false });
      const reloaded = new StateStore(dir);
      reloaded.load();
      assert.equal(reloaded.getBrowserSettings().searchEngine, 'google');
      assert.equal(reloaded.getBrowserSettings().alignLocaleWithExit, true);
      assert.equal(reloaded.getTunSettings().ipv4OnlyDns, false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe(
  'Per-application process routing & isolation (real sing-box run)',
  {
    skip:
      SINGBOX_AVAILABLE && process.platform === 'win32'
        ? false
        : 'Requires Windows and sing-box.exe',
  },
  () => {
    test(
      'routes matched apps to distinct exits while keeping unmatched & other-path apps direct',
      { timeout: TEST_TIMEOUT_MS },
      async () => {
        const workDir = tempDir('mrb-perapp-');
        let proxyA: LocalProxy | undefined;
        let proxyB: LocalProxy | undefined;
        let echo: EchoServer | undefined;
        let child: ChildProcess | undefined;

        try {
          proxyA = await startHeaderProxy('Exit-A');
          proxyB = await startHeaderProxy('Exit-B');
          echo = await startEchoServer();

          const imported = parseProxyInput(
            `http://127.0.0.1:${proxyA.port}#Node-A\nhttp://127.0.0.1:${proxyB.port}#Node-B`
          );
          assert.equal(imported.nodes.length, 2);
          const [nodeA, nodeB] = imported.nodes;

          const dirA = path.join(workDir, 'dir-a');
          const dirB = path.join(workDir, 'dir-b');
          const dirC = path.join(workDir, 'dir-c');
          const dirD = path.join(workDir, 'dir-d');
          for (const d of [dirA, dirB, dirC, dirD]) fs.mkdirSync(d, { recursive: true });

          const exeA = path.join(dirA, 'prismx-app-a.exe');
          const exeB = path.join(dirB, 'prismx-app-b.exe');
          const exeOther = path.join(dirC, 'prismx-other.exe');
          const exeAOtherFolder = path.join(dirD, 'prismx-app-a.exe');
          const helperDirA = path.join(dirA, 'resources', 'bin');
          const helperDirD = path.join(dirD, 'resources', 'bin');
          fs.mkdirSync(helperDirA, { recursive: true });
          fs.mkdirSync(helperDirD, { recursive: true });
          const helperA = path.join(helperDirA, 'language_server.exe');
          const helperD = path.join(helperDirD, 'language_server.exe');

          const sysCurl = path.join(process.env['SystemRoot'] || 'C:\\Windows', 'System32', 'curl.exe');
          const useCurl = fs.existsSync(sysCurl);
          const sourceExe = useCurl ? sysCurl : process.execPath;
          for (const target of [exeA, exeB, exeOther, exeAOtherFolder, helperA, helperD]) {
            fs.copyFileSync(sourceExe, target);
          }

          const rules: AppRouteRule[] = [
            {
              id: 'rule-b-name',
              enabled: true,
              label: 'App-B by name',
              matchType: 'process_name',
              matchValue: 'prismx-app-b.exe',
              targetNodeId: nodeB.id,
            },
            {
              id: 'rule-a-path',
              enabled: true,
              label: 'App-A by exact path',
              matchType: 'process_path',
              matchValue: exeA,
              targetNodeId: nodeA.id,
            },
          ];

          const tunCfg = buildTunConfig(imported.nodes, rules, {
            enabled: true,
            defaultOutbound: 'direct',
            strictRoute: false,
            stack: 'gvisor',
          });

          // 1. Validate unmodified TUN config with real sing-box check
          assertCheckOk(runSingboxCheck(tunCfg, 'per-app-tun'), 'per-app TUN config');
          assert.equal(tunCfg.inbounds[0].type, 'tun');
          assert.equal(tunCfg.inbounds[0].interface_name, 'PrismXTUN');
          assert.equal(tunCfg.inbounds[0].stack, 'gvisor');
          assert.equal(tunCfg.inbounds[0].mtu, TUN_MTU);
          assert.equal(tunCfg.route.final, 'direct');
          assert.equal(tunCfg.dns.final, 'local-dns');
          assert.ok(tunCfg.dns.rules?.some((r) => Array.isArray((r as Record<string, unknown>)['process_name']) && ((r as Record<string, unknown>)['process_name'] as string[]).includes('sing-box.exe') && r.server === 'local-dns'));
          assert.ok(
            tunCfg.route.rules.some((r) =>
              isPrivateDirectRule(r as Record<string, unknown>, [FAKEIP_INET4_RANGE, FAKEIP_INET6_RANGE])
            )
          );
          assert.ok(tunCfg.route.rules.some((r) => Array.isArray((r as Record<string, unknown>)['process_name']) && ((r as Record<string, unknown>)['process_name'] as string[]).includes('sing-box.exe') && r.outbound === 'direct'));

          const pathRuleIdx = tunCfg.route.rules.findIndex((r) => Array.isArray((r as Record<string, unknown>)['process_path']));
          const nameRuleIdx = tunCfg.route.rules.findIndex(
            (r) =>
              Array.isArray((r as Record<string, unknown>)['process_name']) &&
              ((r as Record<string, unknown>)['process_name'] as string[]).includes('prismx-app-b.exe')
          );
          assert.ok(pathRuleIdx >= 0 && nameRuleIdx > pathRuleIdx, 'process_path rule must precede process_name rule');

          // 2. Run real sing-box.exe with the exact route.rules + outbounds from buildTunConfig
          //    via a shared local mixed inbound (replacing only TUN inbound and ip_is_private so localhost echo works without UAC).
          const sharedPort = await getFreeTcpPort();
          const simCfg = {
            ...tunCfg,
            inbounds: [
              {
                type: 'mixed',
                tag: 'shared-app-sim',
                listen: '127.0.0.1',
                listen_port: sharedPort,
              },
            ],
            route: {
              ...tunCfg.route,
              rules: tunCfg.route.rules.filter(
                (r) => !isPrivateDirectRule(r as Record<string, unknown>) && r.protocol !== 'dns'
              ),
            },
          };

          const simConfigPath = path.join(workDir, 'perapp-sim.json');
          fs.writeFileSync(simConfigPath, stringifySingboxConfig(simCfg), 'utf8');
          assertCheckOk(runSingboxCheck(simCfg, 'per-app-sim'), 'per-app shared simulation config');

          child = spawn(SINGBOX_BIN, ['run', '-c', simConfigPath], {
            stdio: 'ignore',
            windowsHide: true,
          });
          await Promise.race([
            waitForPort(sharedPort),
            new Promise<void>((_resolve, reject) => {
              child?.once('error', reject);
              child?.once('exit', (code, signal) => {
                reject(new Error(`sing-box exited early (code=${code}, signal=${signal})`));
              });
            }),
          ]);

          const runArgs = useCurl
            ? ['-s', '--noproxy', '', '-x', `http://127.0.0.1:${sharedPort}`, `http://127.0.0.1:${echo.port}/`]
            : [
                '-e',
                `const http=require('http');http.get({host:'127.0.0.1',port:${sharedPort},path:'http://127.0.0.1:${echo.port}/',headers:{host:'127.0.0.1:${echo.port}',connection:'close'},agent:false},r=>{let b='';r.on('data',c=>b+=c);r.on('end',()=>{process.stdout.write(b);})}).on('error',e=>{console.error(e);process.exit(1);});`,
              ];

          const [resA, resB, resOther, resAOtherFolder, resHelperA, resHelperD] = await Promise.all([
            runExeAsync(exeA, runArgs),
            runExeAsync(exeB, runArgs),
            runExeAsync(exeOther, runArgs),
            runExeAsync(exeAOtherFolder, runArgs),
            runExeAsync(helperA, runArgs),
            runExeAsync(helperD, runArgs),
          ]);

          assert.equal(resA.code, 0, `exeA failed: ${resA.stderr}`);
          assert.equal(resB.code, 0, `exeB failed: ${resB.stderr}`);
          assert.equal(resOther.code, 0, `exeOther failed: ${resOther.stderr}`);
          assert.equal(resAOtherFolder.code, 0, `exeAOtherFolder failed: ${resAOtherFolder.stderr}`);
          assert.equal(resHelperA.code, 0, `helperA failed: ${resHelperA.stderr}`);
          assert.equal(resHelperD.code, 0, `helperD failed: ${resHelperD.stderr}`);

          assert.equal(resA.stdout, 'Exit-A', 'App-A (matched by process_path) must exit via Node-A');
          assert.equal(resB.stdout, 'Exit-B', 'App-B (matched by process_name) must exit via Node-B');
          assert.equal(resOther.stdout, 'none', 'Unmatched app must stay direct without proxy header');
          assert.equal(
            resAOtherFolder.stdout,
            'none',
            'Same exe filename in another folder must NOT be hijacked by process_path rule'
          );
          assert.equal(
            resHelperA.stdout,
            'Exit-A',
            'Helper subprocess inside App-A install directory must follow App-A exit via process_path_regex'
          );
          assert.equal(
            resHelperD.stdout,
            'none',
            'Helper subprocess inside other install directory must stay direct'
          );
        } finally {
          killChild(child);
          await Promise.all([closeServer(proxyA?.server), closeServer(proxyB?.server), closeServer(echo?.server)]);
          if (child && child.exitCode === null) {
            await Promise.race([
              once(child, 'exit').then(() => undefined),
              new Promise<void>((resolve) => setTimeout(resolve, 5_000)),
            ]);
          }
          safeRemove(workDir);
        }
      }
    );
  }
);

describe('Cross-platform TUN rule ordering, macOS/Linux builders & process parsers', () => {
  test('orders all exact process_path rules before longest-first process_path_regex before process_name', () => {
    const [nodeA, nodeB] = parseProxyInput('socks5://1.1.1.1:1080#NodeA\nsocks5://1.1.1.2:1080#NodeB').nodes;
    const rules: AppRouteRule[] = [
      {
        id: 'parent-suite',
        enabled: true,
        label: 'Parent Suite',
        matchType: 'process_path',
        matchValue: 'C:\\Apps\\Suite\\main.exe',
        targetNodeId: nodeA.id,
      },
      {
        id: 'nested-worker',
        enabled: true,
        label: 'Nested Worker',
        matchType: 'process_path',
        matchValue: 'C:\\Apps\\Suite\\tools\\worker.exe',
        targetNodeId: nodeB.id,
      },
      {
        id: 'by-name',
        enabled: true,
        label: 'Browser',
        matchType: 'process_name',
        matchValue: 'firefox.exe',
        targetNodeId: 'direct',
      },
    ];

    const cfg = buildTunConfig([nodeA, nodeB], rules, { enabled: true, defaultOutbound: 'direct', strictRoute: false });
    const appRouteRules = cfg.route.rules.filter(
      (r) =>
        Array.isArray((r as Record<string, unknown>).process_path) ||
        Array.isArray((r as Record<string, unknown>).process_path_regex) ||
        (Array.isArray(r.process_name) && !(r.process_name as string[]).includes('sing-box.exe'))
    );

    assert.equal(appRouteRules.length, 5);
    // Tier 0: both exact process_path rules first
    assert.ok(Array.isArray((appRouteRules[0] as Record<string, unknown>).process_path));
    assert.ok(Array.isArray((appRouteRules[1] as Record<string, unknown>).process_path));
    // Tier 1: longer nested subfolder regex precedes shorter parent folder regex
    const firstRegex = ((appRouteRules[2] as Record<string, unknown>).process_path_regex as string[])[0];
    const secondRegex = ((appRouteRules[3] as Record<string, unknown>).process_path_regex as string[])[0];
    assert.ok(firstRegex.includes('tools'));
    assert.equal(appRouteRules[2].outbound, `out-${nodeB.id}`);
    assert.equal(appRouteRules[3].outbound, `out-${nodeA.id}`);
    assert.ok(firstRegex.length > secondRegex.length);
    // Tier 2: broad process_name last
    assert.ok(Array.isArray(appRouteRules[4].process_name));
  });

  test('builds valid TUN configs for darwin (utun auto + .app regex) and linux (prismx0 + opt regex)', () => {
    const [nodeA] = parseProxyInput('socks5://1.1.1.1:1080#NodeA').nodes;
    const macCfg = buildTunConfig(
      [nodeA],
      [
        {
          id: 'mac-app',
          enabled: true,
          label: 'Telegram',
          matchType: 'process_path',
          matchValue: '/Applications/Telegram.app/Contents/MacOS/Telegram',
          targetNodeId: nodeA.id,
        },
      ],
      { enabled: true, defaultOutbound: 'direct', strictRoute: false },
      'darwin'
    );
    assert.equal(macCfg.inbounds[0].interface_name, undefined);
    assert.deepEqual(macCfg.dns.servers[0], {
      tag: LOCAL_DNS_TAG,
      type: 'udp',
      server: MAC_DEFAULT_DIRECT_DNS,
    });
    assert.ok(
      macCfg.route.rules.some(
        (r) =>
          Array.isArray((r as Record<string, unknown>).process_path_regex) &&
          ((r as Record<string, unknown>).process_path_regex as string[])[0] === '^/Applications/Telegram\\.app/' &&
          ((r as Record<string, unknown>).process_path_regex as string[])[1] === '^/System/Volumes/Data/Applications/Telegram\\.app/'
      )
    );
    if (SINGBOX_AVAILABLE) {
      assertCheckOk(runSingboxCheck(macCfg, 'darwin-tun'), 'macOS TUN config');
    }

    const macCustomDnsCfg = buildTunConfig(
      [nodeA],
      [],
      { enabled: true, defaultOutbound: 'direct', strictRoute: false },
      'darwin',
      { directDnsServer: '192.168.1.1' }
    );
    assert.deepEqual(macCustomDnsCfg.dns.servers[0], {
      tag: LOCAL_DNS_TAG,
      type: 'udp',
      server: '192.168.1.1',
    });
    if (SINGBOX_AVAILABLE) {
      assertCheckOk(runSingboxCheck(macCustomDnsCfg, 'darwin-tun-custom-dns'), 'macOS TUN config with physical DNS');
    }

    const linuxCfg = buildTunConfig(
      [nodeA],
      [
        {
          id: 'linux-opt',
          enabled: true,
          label: 'CustomApp',
          matchType: 'process_path',
          matchValue: '/opt/my-app/bin/my-app',
          targetNodeId: nodeA.id,
        },
        {
          id: 'linux-sys',
          enabled: true,
          label: 'Curl',
          matchType: 'process_path',
          matchValue: '/usr/bin/curl',
          targetNodeId: 'direct',
        },
      ],
      { enabled: true, defaultOutbound: 'direct', strictRoute: false },
      'linux'
    );
    assert.equal(linuxCfg.inbounds[0].interface_name, 'prismx0');
    const regexRules = linuxCfg.route.rules.filter((r) => Array.isArray((r as Record<string, unknown>).process_path_regex));
    assert.equal(regexRules.length, 1);
    assert.equal(((regexRules[0] as Record<string, unknown>).process_path_regex as string[])[0], '^/opt/my-app/bin/');
    if (SINGBOX_AVAILABLE) {
      assertCheckOk(runSingboxCheck(linuxCfg, 'linux-tun'), 'Linux TUN config');
    }
  });

  test('parseMacPsOutput and parseLinuxDesktopEntry parse macOS/Linux app entries accurately', async () => {
    const { parseMacPsOutput, parseLinuxDesktopEntry } = await import('../src/main/system/processScanner');

    const macProcs = parseMacPsOutput(
      [
        '  101 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '  102 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '  205 /usr/libexec/nsurlsessiond',
      ].join('\n')
    );
    assert.equal(macProcs.length, 2);
    assert.equal(macProcs[0].name, 'Google Chrome');
    assert.equal(macProcs[0].path, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');

    const desktop = parseLinuxDesktopEntry(
      [
        '[Desktop Entry]',
        'Type=Application',
        'Name=Mozilla Firefox',
        'Exec="/usr/lib/firefox/firefox" %u',
        'NoDisplay=false',
      ].join('\n')
    );
    assert.ok(desktop);
    assert.equal(desktop.name, 'Mozilla Firefox');
    assert.equal(desktop.execRaw, '/usr/lib/firefox/firefox');
    assert.equal(desktop.noDisplay, false);
  });

  test('resolves exit-country locale profiles and builds valid IPv4-only DNS TUN configs', () => {
    const usLocale = getCountryLocale('us');
    assert.equal(usLocale?.locale, 'en-US');
    assert.equal(usLocale?.timezone, 'America/Los_Angeles');
    assert.equal(getCountryLocale('uk')?.code, 'GB');

    const parsed = parseProxyInput('socks5://1.1.1.1:1080#新加坡 01\nsocks5://1.1.1.2:1080#东京 BGP');
    assert.equal(resolveLocaleForTarget(parsed.nodes, 'direct'), null);
    assert.equal(resolveLocaleForTarget(parsed.nodes, 'country:JP')?.timezone, 'Asia/Tokyo');
    assert.equal(resolveLocaleForTarget(parsed.nodes, 'country:CH')?.acceptLanguage, 'de-CH,de;q=0.9,en;q=0.8');
    assert.equal(resolveLocaleForTarget(parsed.nodes, parsed.nodes[0].id)?.locale, 'en-SG');

    const v4Tun = buildTunConfig(
      parsed.nodes,
      [],
      { enabled: true, defaultOutbound: parsed.nodes[0].id, strictRoute: false, ipv4OnlyDns: true }
    );
    // IPv6 stays bound even in IPv4-only-DNS mode: `auto_route` derives routes from these
    // prefixes, so dropping the v6 gateway would leave IPv6 traffic leaking around the TUN.
    assert.deepEqual(v4Tun.inbounds[0].address, [TUN_GATEWAY_ADDRESS, TUN_GATEWAY_ADDRESS_V6]);
    assert.equal(v4Tun.dns.strategy, 'ipv4_only');
    assert.deepEqual(v4Tun.dns.rules?.[1], {
      query_type: ['AAAA'],
      action: 'predefined',
      rcode: 'NOERROR',
    });
    assert.ok(
      v4Tun.route.rules.some((r) =>
        isPrivateDirectRule(r as Record<string, unknown>, [FAKEIP_INET4_RANGE])
      ),
      'ipv4OnlyDns TUN config must exclude FakeIP IPv4 CIDR from ip_is_private direct bypass'
    );
    const fakeip = v4Tun.dns.servers.find((s) => s.tag === FAKEIP_DNS_TAG);
    assert.ok(fakeip);
    assert.equal(fakeip.type, 'fakeip');
    assert.equal(fakeip.inet4_range, FAKEIP_INET4_RANGE);
    assert.equal(fakeip.inet6_range, undefined);
    const catchAllFakeip = v4Tun.dns.rules?.find((r) => r.server === FAKEIP_DNS_TAG);
    assert.ok(catchAllFakeip);
    assert.deepEqual(catchAllFakeip['query_type'], ['A']);
    if (SINGBOX_AVAILABLE) {
      assertCheckOk(runSingboxCheck(v4Tun, 'ipv4-only-dns-tun'), 'IPv4-only DNS TUN config');
    }

    const directOnlyTun = buildTunConfig(parsed.nodes, [], {
      enabled: true,
      defaultOutbound: 'direct',
      strictRoute: false,
      ipv4OnlyDns: true,
    });
    assert.deepEqual(directOnlyTun.inbounds[0].address, [TUN_GATEWAY_ADDRESS, TUN_GATEWAY_ADDRESS_V6]);
    assert.ok(
      directOnlyTun.route.rules.some((r) => r.ip_is_private === true && r.outbound === 'direct'),
      'direct-only TUN config should keep plain ip_is_private direct rule'
    );
    assert.equal(
      directOnlyTun.dns.servers.some((s) => s.tag === FAKEIP_DNS_TAG),
      false,
      'FakeIP must not be emitted when no proxy nodes are referenced'
    );
    assert.equal(
      directOnlyTun.dns.rules?.some(
        (r) => Array.isArray(r['query_type']) && (r['query_type'] as string[]).includes('HTTPS')
      ),
      false,
      'HTTPS/SVCB suppression must not be emitted when no proxy nodes are referenced'
    );
    if (SINGBOX_AVAILABLE) {
      assertCheckOk(runSingboxCheck(directOnlyTun, 'direct-only-tun'), 'direct-only TUN config');
    }
  });

  test('migrates legacy unmigrated stack to the platform default and keeps explicit choices', async () => {
    const { StateStore } = await import('../src/main/storage/store');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mrb-store-stack-'));
    const platformDefault = defaultTunStackFor(process.platform);
    try {
      fs.writeFileSync(
        path.join(dir, 'state.json'),
        JSON.stringify({
          tunSettings: {
            enabled: false,
            defaultOutbound: 'direct',
            strictRoute: false,
            stack: 'system',
          },
        }),
        'utf8'
      );

      const migrated = new StateStore(dir);
      migrated.load();
      // Pre-`stackMigrated` states always forced gVisor for the Win11 fix; they are now
      // re-defaulted per platform instead.
      assert.equal(migrated.getTunSettings().stack, platformDefault);
      assert.equal(migrated.getTunSettings().stackMigrated, true);
      assert.equal(migrated.getTunSettings().stackUserChosen, false);

      // An explicit pick (here: the non-default gVisor) survives reloads on every platform.
      migrated.setTunSettings({ stack: 'gvisor' });
      assert.equal(migrated.getTunSettings().stackUserChosen, true);
      const explicitReloaded = new StateStore(dir);
      explicitReloaded.load();
      assert.equal(explicitReloaded.getTunSettings().stack, 'gvisor');
      assert.equal(explicitReloaded.getTunSettings().stackMigrated, true);
      assert.equal(explicitReloaded.getTunSettings().stackUserChosen, true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('resolveTunStack re-defaults the forced gVisor stack on POSIX only', () => {
    assert.equal(defaultTunStackFor('win32'), 'gvisor');
    assert.equal(defaultTunStackFor('darwin'), 'system');
    assert.equal(defaultTunStackFor('linux'), 'system');

    // Never-migrated legacy state -> platform default, whatever was stored.
    assert.equal(
      resolveTunStack({ savedStack: 'system', migrated: false, platform: 'win32' }),
      'gvisor',
    );
    assert.equal(
      resolveTunStack({ savedStack: 'gvisor', migrated: false, platform: 'linux' }),
      'system',
    );

    // The old forced gVisor default is re-defaulted on POSIX, kept on Windows.
    assert.equal(
      resolveTunStack({ savedStack: 'gvisor', migrated: true, platform: 'linux' }),
      'system',
    );
    assert.equal(
      resolveTunStack({ savedStack: 'gvisor', migrated: true, platform: 'darwin' }),
      'system',
    );
    assert.equal(
      resolveTunStack({ savedStack: 'gvisor', migrated: true, platform: 'win32' }),
      'gvisor',
    );

    // Explicit choices are never overridden.
    assert.equal(
      resolveTunStack({
        savedStack: 'gvisor',
        migrated: true,
        userChosen: true,
        platform: 'linux',
      }),
      'gvisor',
    );
    assert.equal(
      resolveTunStack({
        savedStack: 'mixed',
        migrated: true,
        userChosen: true,
        platform: 'win32',
      }),
      'mixed',
    );
    // A migrated Windows state holding `system` can only be an explicit choice.
    assert.equal(
      resolveTunStack({ savedStack: 'system', migrated: true, platform: 'win32' }),
      'system',
    );
    // Garbage or missing values fall back to the platform default.
    assert.equal(resolveTunStack({ savedStack: 'bogus', migrated: true, platform: 'linux' }), 'system');
    assert.equal(resolveTunStack({ migrated: true, platform: 'win32' }), 'gvisor');
  });
});

describe('Clash API traffic, subscription refresher, rule codec & fingerprint profile', () => {
  test('buildBrowserConfig and buildTunConfig emit the Clash API controller and secret', () => {
    const [nodeA] = parseProxyInput('socks5://1.1.1.1:1080#NodeA').nodes;
    const clashApi = { externalController: '127.0.0.1:19090', secret: 'test-secret' };

    const browserCfg = buildBrowserConfig([nodeA], { clashApi });
    assert.equal(browserCfg.experimental?.clash_api?.external_controller, '127.0.0.1:19090');
    assert.equal(browserCfg.experimental?.clash_api?.secret, 'test-secret');

    const rules: AppRouteRule[] = [
      {
        id: 'clash-api-rule',
        enabled: true,
        label: 'Tool',
        matchType: 'process_name',
        matchValue: 'tool.exe',
        targetNodeId: nodeA.id,
      },
    ];
    const tunCfg = buildTunConfig(
      [nodeA],
      rules,
      { enabled: true, defaultOutbound: nodeA.id, strictRoute: false },
      process.platform,
      { clashApi }
    );
    assert.equal(tunCfg.experimental?.clash_api?.external_controller, '127.0.0.1:19090');
    assert.equal(tunCfg.experimental?.clash_api?.secret, 'test-secret');

    if (SINGBOX_AVAILABLE) {
      assertCheckOk(runSingboxCheck(browserCfg, 'clash-api-browser'), 'browser config with clash_api');
      assertCheckOk(runSingboxCheck(tunCfg, 'clash-api-tun'), 'TUN config with clash_api');
    }
  });

  test('aggregateTrafficSnapshot computes rates, per-outbound/per-rule stats and clamps counter resets', () => {
    const [nodeA, nodeB] = parseProxyInput(
      'socks5://1.1.1.1:1080#NodeA\nsocks5://1.1.1.2:1080#NodeB'
    ).nodes;
    const outA = `out-${nodeA.id}`;
    const outB = `out-${nodeB.id}`;
    const TOOL_PATH = 'C:\\Apps\\Tool\\tool.exe';
    const CURL_PATH = 'C:\\Windows\\System32\\curl.exe';

    const rules: AppRouteRule[] = [
      {
        id: 'rule-path',
        enabled: true,
        label: 'Tool App',
        matchType: 'process_path',
        matchValue: TOOL_PATH,
        targetNodeId: nodeA.id,
      },
      {
        id: 'rule-name',
        enabled: true,
        label: 'Curl App',
        matchType: 'process_name',
        matchValue: 'curl.exe',
        targetNodeId: nodeB.id,
      },
    ];

    // Exact process_path wins over process_name, and disabled rules never match.
    assert.equal(matchConnectionToRule(TOOL_PATH, 'tool.exe', rules)?.id, 'rule-path');
    assert.equal(matchConnectionToRule(CURL_PATH, 'curl.exe', rules)?.id, 'rule-name');
    assert.equal(
      matchConnectionToRule('C:\\Windows\\System32\\notepad.exe', 'notepad.exe', rules),
      null
    );
    assert.equal(
      matchConnectionToRule(TOOL_PATH, 'tool.exe', [{ ...rules[0], enabled: false }]),
      null
    );

    const first = aggregateTrafficSnapshot(
      {
        uploadTotal: 1000,
        downloadTotal: 2000,
        connections: [
          {
            id: 'b1',
            metadata: {
              network: 'tcp',
              host: 'node-a.example',
              destinationIP: '93.184.216.34',
              destinationPort: 443,
              inbound: 'mixed',
            },
            upload: 1000,
            download: 2000,
            start: '2025-01-01T00:00:00Z',
            chains: [outA],
          },
        ],
      },
      {
        uploadTotal: 500,
        downloadTotal: 700,
        connections: [
          {
            id: 't1',
            metadata: {
              network: 'tcp',
              host: 'tool.example',
              process: 'tool.exe',
              processPath: TOOL_PATH,
              destinationIP: '1.2.3.4',
              destinationPort: 443,
              inbound: 'tun-in',
            },
            upload: 500,
            download: 700,
            start: '2025-01-01T00:00:00Z',
            chains: [outA],
          },
        ],
      },
      createInitialTrafficRateState(),
      1000,
      rules,
      [nodeA, nodeB]
    );

    assert.equal(first.snapshot.updatedAt, 1000);
    assert.equal(first.snapshot.browser.available, true);
    assert.equal(first.snapshot.browser.uploadTotal, 1000);
    assert.equal(first.snapshot.browser.downloadTotal, 2000);
    assert.equal(first.snapshot.browser.upSpeedBps, 0);
    assert.equal(first.snapshot.browser.downSpeedBps, 0);
    assert.equal(first.snapshot.tun.activeCount, 1);
    assert.deepEqual(first.snapshot.byRuleId['rule-path'].actualOutbounds, [outA]);
    assert.equal(first.nextState.prevAt, 1000);

    const second = aggregateTrafficSnapshot(
      {
        uploadTotal: 3000,
        downloadTotal: 6000,
        connections: [
          {
            id: 'b1',
            metadata: {
              network: 'tcp',
              host: 'node-a.example',
              destinationIP: '93.184.216.34',
              destinationPort: 443,
              inbound: 'mixed',
            },
            upload: 3000,
            download: 6000,
            start: '2025-01-01T00:00:00Z',
            chains: [outA],
          },
          {
            id: 'b2',
            metadata: {
              network: 'tcp',
              host: 'node-b.example',
              destinationIP: '8.8.8.8',
              destinationPort: 53,
              inbound: 'mixed',
            },
            upload: 200,
            download: 400,
            start: '2025-01-01T00:00:00Z',
            chains: [outB],
          },
        ],
      },
      {
        // Cumulative upload counter went backwards since the previous poll.
        uploadTotal: 400,
        downloadTotal: 2700,
        connections: [
          {
            id: 't1',
            metadata: {
              network: 'tcp',
              host: 'leak.example',
              process: 'tool.exe',
              processPath: TOOL_PATH,
              destinationIP: '1.2.3.4',
              destinationPort: 443,
              inbound: 'tun-in',
            },
            upload: 300,
            download: 1200,
            start: '2025-01-01T00:00:00Z',
            // Leak scenario: the matched app bypassed its node and went direct.
            chains: ['direct'],
          },
          {
            id: 't2',
            metadata: {
              network: 'tcp',
              host: 'curl.example',
              process: 'curl.exe',
              processPath: CURL_PATH,
              destinationIP: '1.1.1.1',
              destinationPort: 443,
              inbound: 'tun-in',
            },
            upload: 100,
            download: 1500,
            start: '2025-01-01T00:00:00Z',
            chains: [outB],
          },
        ],
      },
      first.nextState,
      3000,
      rules,
      [nodeA, nodeB]
    );

    // 2 second delta across both cores.
    assert.equal(second.snapshot.browser.upSpeedBps, 1000);
    assert.equal(second.snapshot.browser.downSpeedBps, 2000);
    assert.equal(second.snapshot.tun.downSpeedBps, 1000);
    // uploadTotal dropped from 500 to 400: rate must be clamped, never negative.
    assert.equal(second.snapshot.tun.upSpeedBps, 0);
    assert.ok(second.snapshot.tun.upSpeedBps >= 0);

    assert.equal(second.snapshot.byOutbound[outA].upSpeedBps, 1000);
    assert.equal(second.snapshot.byOutbound[outA].downSpeedBps, 2000);
    assert.equal(second.snapshot.byOutbound[outB].upSpeedBps, 150);
    assert.equal(second.snapshot.byOutbound[outB].downSpeedBps, 950);
    assert.equal(second.snapshot.byOutbound['direct'].upSpeedBps, 0);
    assert.equal(second.snapshot.byOutbound['direct'].downSpeedBps, 250);

    assert.deepEqual(second.snapshot.byRuleId['rule-path'].actualOutbounds, ['direct']);
    assert.equal(second.snapshot.byRuleId['rule-path'].upSpeedBps, 0);
    assert.equal(second.snapshot.byRuleId['rule-path'].downSpeedBps, 250);
    assert.deepEqual(second.snapshot.byRuleId['rule-name'].actualOutbounds, [outB]);
    assert.equal(second.snapshot.byRuleId['rule-name'].upSpeedBps, 50);
    assert.equal(second.snapshot.byRuleId['rule-name'].downSpeedBps, 750);

    const toolConnection = second.snapshot.connections.find((conn) => conn.id === 't1');
    assert.ok(toolConnection);
    assert.equal(toolConnection.outbound, 'direct');
    assert.equal(toolConnection.matchedRuleId, 'rule-path');
    assert.equal(toolConnection.upSpeedBps, 0);
    assert.equal(toolConnection.downSpeedBps, 250);
  });

  test('computeSubscriptionNodeDiff counts duplicate names as a multiset and refreshes only due subscriptions', async () => {
    const makeNode = (id: string, name: string, server: string): ProxyNode => ({
      id,
      name,
      protocol: 'socks',
      server,
      port: 1080,
      singboxOutbound: { type: 'socks', tag: `out-${id}`, server, server_port: 1080 },
      localPort: 21001,
      createdAt: 0,
    });
    const nodeA = makeNode('a1', 'A', '1.1.1.1');
    const nodeB = makeNode('b1', 'B', '1.1.1.2');
    const nodeC = makeNode('c1', 'C', '1.1.1.3');

    // Multiset diff: A lost one duplicate, B disappeared, C appeared twice.
    assert.deepEqual(computeSubscriptionNodeDiff([nodeA, nodeA, nodeB], [nodeA, nodeC, nodeC]), {
      added: 2,
      removed: 2,
      unchanged: 1,
    });
    assert.deepEqual(computeSubscriptionNodeDiff([], []), { added: 0, removed: 0, unchanged: 0 });
    assert.deepEqual(computeSubscriptionNodeDiff([nodeA, nodeB], [nodeA, nodeB, nodeC]), {
      added: 1,
      removed: 0,
      unchanged: 2,
    });

    const staleSub = {
      id: 'sub-stale',
      name: 'Stale',
      url: 'https://example.com/stale',
      updatedAt: 0,
      nodeCount: 1,
    };
    const freshSub = {
      id: 'sub-fresh',
      name: 'Fresh',
      url: 'https://example.com/fresh',
      updatedAt: Date.now(),
      nodeCount: 1,
    };
    const calls: Array<{ id: string; auto: boolean }> = [];
    const errors: unknown[] = [];
    const refresher = new SubscriptionAutoRefresher({
      getIntervalMinutes: () => 60,
      getSubscriptions: () => [staleSub, freshSub],
      refreshOne: async (id, auto) => {
        calls.push({ id, auto });
      },
      onError: (error) => errors.push(error),
    });
    refresher.updateInterval(60);

    // Normal tick: the fresh subscription is inside its interval and must be skipped.
    await refresher.runDueRefreshes(false);
    assert.deepEqual(
      calls.map((call) => `${call.id}:${call.auto}`),
      ['sub-stale:true']
    );

    // Forced refresh (manual "refresh all"): every subscription, flagged as manual.
    calls.length = 0;
    await refresher.runDueRefreshes(true);
    assert.deepEqual(
      calls.map((call) => `${call.id}:${call.auto}`),
      ['sub-stale:false', 'sub-fresh:false']
    );
    assert.deepEqual(errors, []);

    // Interval 0 disables scheduled refreshes but never blocks a forced refresh.
    refresher.updateInterval(0);
    calls.length = 0;
    await refresher.runDueRefreshes(false);
    assert.equal(calls.length, 0);
    await refresher.runDueRefreshes(true);
    assert.deepEqual(
      calls.map((call) => `${call.id}:${call.auto}`),
      ['sub-stale:false', 'sub-fresh:false']
    );

    // A failing refresh is reported and does not abort the remaining subscriptions.
    const failureCalls: string[] = [];
    const failureErrors: unknown[] = [];
    const failing = new SubscriptionAutoRefresher({
      getIntervalMinutes: () => 60,
      getSubscriptions: () => [staleSub, freshSub],
      refreshOne: async (id) => {
        if (id === 'sub-stale') throw new Error('refresh failed');
        failureCalls.push(id);
      },
      onError: (error) => failureErrors.push(error),
    });
    failing.updateInterval(60);
    await failing.runDueRefreshes(true);
    assert.deepEqual(failureCalls, ['sub-fresh']);
    assert.equal(failureErrors.length, 1);
    assert.match(String(failureErrors[0]), /refresh failed/);
    refresher.stop();
  });

  test('serializeAppRules exports prismx-app-rules/v1 and parseAndMergeAppRules merges, replaces and resolves node names', () => {
    const [nodeA, nodeB] = parseProxyInput(
      'socks5://1.1.1.1:1080#NodeA\nsocks5://1.1.1.2:1080#NodeB'
    ).nodes;
    const TOOL_PATH = 'C:\\Apps\\Tool\\tool.exe';

    const sourceRules: AppRouteRule[] = [
      {
        id: 'serialize-path',
        enabled: true,
        label: 'Tool',
        matchType: 'process_path',
        matchValue: TOOL_PATH,
        targetNodeId: nodeA.id,
      },
      {
        id: 'serialize-direct',
        enabled: false,
        label: 'Curl',
        matchType: 'process_name',
        matchValue: 'curl.exe',
        targetNodeId: 'direct',
      },
      {
        id: 'serialize-country',
        enabled: true,
        label: 'Japan',
        matchType: 'process_name',
        matchValue: 'jp.exe',
        targetNodeId: 'country:JP',
      },
    ];

    const serialized = JSON.parse(serializeAppRules(sourceRules, [nodeA, nodeB])) as {
      schema: string;
      exportedAt: string;
      rules: Array<{
        label: string;
        matchType: string;
        matchValue: string;
        enabled: boolean;
        targetNodeId: string;
        targetNodeName?: string;
      }>;
    };
    assert.equal(serialized.schema, 'prismx-app-rules/v1');
    assert.equal(typeof serialized.exportedAt, 'string');
    assert.equal(serialized.rules.length, 3);
    assert.equal(serialized.rules[0].targetNodeId, nodeA.id);
    assert.equal(serialized.rules[0].targetNodeName, nodeA.name);
    // Sentinels and country groups deliberately carry no node name.
    assert.equal('targetNodeName' in serialized.rules[1], false);
    assert.equal('targetNodeName' in serialized.rules[2], false);
    assert.equal(serialized.rules[1].enabled, false);

    const existingRules: AppRouteRule[] = [
      {
        id: 'existing-tool',
        enabled: true,
        label: 'Old Tool',
        matchType: 'process_path',
        matchValue: TOOL_PATH,
        targetNodeId: nodeB.id,
      },
      {
        id: 'existing-keep',
        enabled: true,
        label: 'Keep',
        matchType: 'process_name',
        matchValue: 'keep.exe',
        targetNodeId: 'direct',
      },
    ];

    const importJson = JSON.stringify({
      schema: 'prismx-app-rules/v1',
      rules: [
        {
          label: 'Tool App',
          matchType: 'process_path',
          matchValue: TOOL_PATH,
          enabled: true,
          targetNodeId: nodeA.id,
          targetNodeName: nodeA.name,
        },
        {
          label: 'Curl App',
          matchType: 'process_name',
          matchValue: 'curl.exe',
          enabled: true,
          targetNodeId: nodeB.id,
        },
        // Same key as the previous item: must be skipped, not added twice.
        {
          label: 'Curl App',
          matchType: 'process_name',
          matchValue: 'curl.exe',
          enabled: true,
          targetNodeId: nodeB.id,
        },
        // Stale node id from another machine, resolved through targetNodeName.
        {
          label: 'Portable',
          matchType: 'process_name',
          matchValue: 'portable.exe',
          enabled: true,
          targetNodeId: 'node_from_old_machine',
          targetNodeName: nodeB.name,
        },
        // Node no longer exists and the name does not resolve: fall back to direct.
        {
          label: 'Ghost',
          matchType: 'process_name',
          matchValue: 'ghost.exe',
          enabled: true,
          targetNodeId: 'node_missing',
          targetNodeName: 'Ghost Node',
        },
      ],
    });

    const merged = parseAndMergeAppRules(importJson, existingRules, [nodeA, nodeB], 'merge');
    assert.equal(merged.added, 3);
    assert.equal(merged.updated, 1);
    assert.equal(merged.skipped, 1);
    assert.equal(merged.rules.length, 5);
    assert.equal(merged.warnings.length, 1);
    assert.match(merged.warnings[0], /node_missing/);
    assert.match(merged.warnings[0], /直连/);

    const updatedTool = merged.rules.find((rule) => rule.id === 'existing-tool');
    assert.ok(updatedTool);
    assert.equal(updatedTool.label, 'Tool App');
    assert.equal(updatedTool.targetNodeId, nodeA.id);
    // Untouched existing rules survive merge mode.
    assert.ok(merged.rules.some((rule) => rule.id === 'existing-keep'));
    assert.equal(merged.rules.filter((rule) => rule.matchValue === 'curl.exe').length, 1);
    assert.equal(
      merged.rules.find((rule) => rule.matchValue === 'portable.exe')?.targetNodeId,
      nodeB.id
    );
    assert.equal(
      merged.rules.find((rule) => rule.matchValue === 'ghost.exe')?.targetNodeId,
      'direct'
    );

    const replaced = parseAndMergeAppRules(importJson, existingRules, [nodeA, nodeB], 'replace');
    assert.equal(replaced.added, 4);
    assert.equal(replaced.updated, 0);
    assert.equal(replaced.skipped, 0);
    assert.equal(replaced.rules.length, 4);
    assert.equal(replaced.rules.filter((rule) => rule.matchValue === 'curl.exe').length, 1);
    assert.equal(
      replaced.rules.find((rule) => rule.matchValue === TOOL_PATH)?.targetNodeId,
      nodeA.id
    );
    assert.ok(
      replaced.rules.every((rule) => rule.id !== 'existing-tool' && rule.id !== 'existing-keep')
    );
  });

  test('deriveFingerprintProfile is deterministic, platform-aware and safe to inject', () => {
    const jp = getCountryLocale('JP');
    assert.ok(jp);

    const winProfile = deriveFingerprintProfile('persist:alpha', jp, 'win32');
    const winProfileAgain = deriveFingerprintProfile('persist:alpha', jp, 'win32');
    assert.equal(winProfileAgain.seed, winProfile.seed);
    assert.deepEqual(winProfileAgain, winProfile);

    const betaProfile = deriveFingerprintProfile('persist:beta', jp, 'win32');
    assert.notEqual(betaProfile.seed, winProfile.seed);

    assert.equal(winProfile.platform, 'Win32');
    assert.equal(deriveFingerprintProfile('persist:alpha', jp, 'darwin').platform, 'MacIntel');
    assert.equal(deriveFingerprintProfile('persist:alpha', jp, 'linux').platform, 'Linux x86_64');

    assert.equal(/Electron/i.test(winProfile.userAgent), false);
    assert.equal(/PrismX/i.test(winProfile.userAgent), false);
    assert.equal(winProfile.locale, 'ja-JP');
    assert.equal(winProfile.timezone, 'Asia/Tokyo');
    assert.equal(winProfile.acceptLanguage, jp.acceptLanguage);

    const noLocaleProfile = deriveFingerprintProfile('persist:alpha', null, 'win32');
    assert.equal(noLocaleProfile.locale, 'en-US');
    assert.equal(noLocaleProfile.timezone, undefined);

    const script = buildFingerprintInjectionScript(winProfile);
    assert.equal(typeof script, 'string');
    assert.ok(script.includes('__prismxFpApplied'));
    assert.doesNotThrow(() => {
      new Function(script);
    });
  });

  test('Ultimate Stealth profile derives Client Hints, Linux OS override, geolocation jitter, and valid script', () => {
    for (const [code, profile] of Object.entries(COUNTRY_LOCALES)) {
      assert.ok(
        Number.isFinite(profile.latitude) && profile.latitude >= -90 && profile.latitude <= 90,
        `${code} missing valid latitude`,
      );
      assert.ok(
        Number.isFinite(profile.longitude) && profile.longitude >= -180 && profile.longitude <= 180,
        `${code} missing valid longitude`,
      );
    }

    const jp = getCountryLocale('JP');
    assert.ok(jp);
    const linuxStealthA = deriveFingerprintProfile('persist:stealth-a', jp, 'win32', {
      osOverride: 'linux',
      ultimateStealth: true,
    });
    const linuxStealthB = deriveFingerprintProfile('persist:stealth-b', jp, 'win32', {
      osOverride: 'linux',
      ultimateStealth: true,
    });

    assert.equal(linuxStealthA.ultimateStealth, true);
    assert.equal(linuxStealthA.osFamily, 'linux');
    assert.equal(linuxStealthA.platform, 'Linux x86_64');
    assert.ok(linuxStealthA.userAgent.includes('X11; Linux x86_64'));
    assert.equal(linuxStealthA.userAgentMetadata.platform, 'Linux');
    assert.equal(linuxStealthA.secChUaPlatform, '"Linux"');
    assert.equal(linuxStealthA.secChUaMobile, '?0');
    assert.ok(typeof linuxStealthA.latitude === 'number' && Math.abs(linuxStealthA.latitude - jp.latitude) <= 0.025);
    assert.ok(typeof linuxStealthA.longitude === 'number' && Math.abs(linuxStealthA.longitude - jp.longitude) <= 0.025);
    assert.notEqual(linuxStealthA.seed, linuxStealthB.seed);

    const script = buildFingerprintInjectionScript(linuxStealthA);
    assert.ok(script.includes('userAgentData'));
    assert.ok(script.includes('AudioBuffer'));
    assert.ok(script.includes('enumerateDevices'));
    assert.ok(script.includes('__prismx_font_mask'));
    assert.ok(script.includes('Segoe UI'));
    assert.ok(script.includes('Times New Roman'));
    assert.ok(script.includes('Microsoft YaHei'));
    assert.ok(script.includes('Cascadia Code'));
    assert.ok(script.includes('DejaVu Sans'));
    assert.ok(script.includes('Liberation Sans'));
    assert.ok(script.includes('CanvasRenderingContext2D'));
    assert.ok(script.includes('FontFaceSet'));
    assert.ok(script.includes('MutationObserver'));
    assert.ok(script.includes('contentDocument'));
    assert.ok(script.includes('maskAsNative'));
    // Regression guards for the surfaces deliberately moved out of JS (see the
    // CreepJS measurements in tests/e2e/creepjs.spec.ts): each of these used to
    // be a JS wrapper that detected as a tampered API. They must stay out.
    assert.ok(!script.includes('getBoundingClientRect'));
    assert.ok(!script.includes('getBattery'));
    assert.ok(!script.includes('doNotTrack'));
    assert.ok(!script.includes('maxTouchPoints'));
    assert.ok(!script.includes("defineNavigatorGetter('userAgent'"));
    assert.ok(!script.includes("defineNavigatorGetter('platform'"));
    assert.ok(!script.includes("defineNavigatorGetter('hardwareConcurrency'"));
    assert.ok(!script.includes("defineNavigatorGetter('vendor'"));
    assert.doesNotThrow(() => {
      new Function(script);
    });
  });

  test('StateStore persists and sanitizes ultimateStealthMode and stealthOsProfile', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mrb-store-stealth-settings-'));
    try {
      const { StateStore } = await import('../src/main/storage/store');
      const store = new StateStore(dir);
      store.load();
      assert.equal(store.getBrowserSettings().ultimateStealthMode, false);
      assert.equal(store.getBrowserSettings().stealthOsProfile, 'auto');

      store.setBrowserSettings({
        ultimateStealthMode: true,
        stealthOsProfile: 'linux',
      });
      assert.equal(store.getBrowserSettings().ultimateStealthMode, true);
      assert.equal(store.getBrowserSettings().stealthOsProfile, 'linux');

      const reloaded = new StateStore(dir);
      const loaded = reloaded.load();
      assert.equal(loaded.browserSettings.ultimateStealthMode, true);
      assert.equal(loaded.browserSettings.stealthOsProfile, 'linux');

      // Invalid OS profile value on disk falls back safely to 'auto'.
      const raw = JSON.parse(fs.readFileSync(reloaded.getStatePath(), 'utf8')) as Record<string, unknown>;
      (raw['browserSettings'] as Record<string, unknown>)['stealthOsProfile'] = 'bogus-os';
      fs.writeFileSync(reloaded.getStatePath(), JSON.stringify(raw, null, 2));
      const sanitized = new StateStore(dir).load();
      assert.equal(sanitized.browserSettings.stealthOsProfile, 'auto');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('StateStore memoizes encrypted secrets across repeated persists and resolveLocaleForTarget honors node exitTimezone/coords', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mrb-store-secret-cache-'));
    try {
      const { StateStore } = await import('../src/main/storage/store');
      let encryptCalls = 0;
      const secretCodec = {
        encrypt: (plaintext: string) => {
          encryptCalls += 1;
          return Buffer.from(plaintext, 'utf8').toString('base64');
        },
        decrypt: (cipher: string) => Buffer.from(cipher, 'base64').toString('utf8'),
      };

      const store = new StateStore(dir, { secretCodec });
      store.load();
      const parsed = parseProxyInput('vless://11111111-1111-1111-1111-111111111111@1.2.3.4:443#US-NY');
      store.setNodes(parsed.nodes);
      const callsAfterFirstSave = encryptCalls;
      assert.ok(callsAfterFirstSave >= 1);

      // Toggling browser settings multiple times should reuse cached ciphertexts (0 extra DPAPI calls).
      store.setBrowserSettings({ ultimateStealthMode: true });
      store.setBrowserSettings({ ultimateStealthMode: false });
      store.setBrowserSettings({ ultimateStealthMode: true });
      assert.equal(encryptCalls, callsAfterFirstSave);

      // Per-node exitTimezone/coords override country defaults without mutating COUNTRY_LOCALES.
      const defaultUs = COUNTRY_LOCALES['US'];
      assert.equal(defaultUs.timezone, 'America/Los_Angeles');
      const nyNode: ProxyNode = {
        ...parsed.nodes[0],
        exitTimezone: 'America/New_York',
        exitLat: 40.7128,
        exitLon: -74.006,
      };
      const resolved = resolveLocaleForTarget([nyNode], nyNode.id);
      assert.ok(resolved);
      assert.equal(resolved.timezone, 'America/New_York');
      assert.equal(resolved.latitude, 40.7128);
      assert.equal(resolved.longitude, -74.006);
      assert.equal(COUNTRY_LOCALES['US'].timezone, 'America/Los_Angeles');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('sanitizeDownloadFilename & allocateUniqueFilePath bound filename length, preserve extensions, and skip .crdownload collisions', () => {
    const longPdf =
      'Western Civilization_ Volume II_ Since 1500 (MindTap Course - Jackson J_ Spielvogel - 11, 2020 - Wadsworth; Cengage Learning - 9780357362990 - 9a5828754bd6ccd73e348ae7a0bdc84d - Anna’s Archive-500-1080.pdf';
    const sanitized = sanitizeDownloadFilename(longPdf, 120);
    assert.ok(sanitized.length <= 120, `expected <=120 chars, got ${sanitized.length}`);
    assert.ok(sanitized.endsWith('.pdf'));

    assert.equal(sanitizeDownloadFilename('report<2026>:v1|2?.pdf'), 'report_2026__v1_2_.pdf');
    assert.equal(sanitizeDownloadFilename('folder/sub\\file*name".pdf'), 'file_name_.pdf');
    assert.equal(sanitizeDownloadFilename(`${'x'.repeat(200)}.tar.gz`, 80).endsWith('.tar.gz'), true);
    assert.ok(sanitizeDownloadFilename(`${'x'.repeat(200)}.tar.gz`, 80).length <= 80);

    const dlDir = path.join('C:', 'dl');
    const existing = new Set<string>([
      path.join(dlDir, 'book.pdf'),
      path.join(dlDir, 'book (1).pdf.crdownload'),
    ]);
    const nextPath = allocateUniqueFilePath(dlDir, 'book.pdf', (p) => existing.has(p));
    assert.equal(nextPath, path.join(dlDir, 'book (2).pdf'));
  });

  test('StateStore persists and clamps subscriptionAutoRefreshMinutes and fingerprintProtectionByDefault', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mrb-store-browser-settings-'));
    try {
      const { StateStore } = await import('../src/main/storage/store');
      const store = new StateStore(dir);
      store.load();
      assert.equal(store.getBrowserSettings().subscriptionAutoRefreshMinutes, 0);
      assert.equal(store.getBrowserSettings().fingerprintProtectionByDefault, false);
      assert.equal(store.getBrowserSettings().uiLanguage, 'zh-CN');

      store.setBrowserSettings({
        subscriptionAutoRefreshMinutes: 360,
        fingerprintProtectionByDefault: true,
        uiLanguage: 'en-US',
      });
      assert.equal(store.getBrowserSettings().subscriptionAutoRefreshMinutes, 360);
      assert.equal(store.getBrowserSettings().fingerprintProtectionByDefault, true);
      assert.equal(store.getBrowserSettings().uiLanguage, 'en-US');

      const reloaded = new StateStore(dir);
      const loaded = reloaded.load();
      assert.equal(loaded.browserSettings.subscriptionAutoRefreshMinutes, 360);
      assert.equal(loaded.browserSettings.fingerprintProtectionByDefault, true);
      assert.equal(loaded.browserSettings.uiLanguage, 'en-US');
      assert.equal(reloaded.getBrowserSettings().subscriptionAutoRefreshMinutes, 360);
      assert.equal(reloaded.getBrowserSettings().fingerprintProtectionByDefault, true);
      assert.equal(reloaded.getBrowserSettings().uiLanguage, 'en-US');

      const clampedLow = reloaded.setBrowserSettings({ subscriptionAutoRefreshMinutes: 5 });
      assert.equal(clampedLow.subscriptionAutoRefreshMinutes, 15);
      const clampedOff = reloaded.setBrowserSettings({ subscriptionAutoRefreshMinutes: -1 });
      assert.equal(clampedOff.subscriptionAutoRefreshMinutes, 0);
      const clampedHigh = reloaded.setBrowserSettings({
        subscriptionAutoRefreshMinutes: 100_000,
      });
      assert.equal(clampedHigh.subscriptionAutoRefreshMinutes, 7 * 24 * 60);

      reloaded.setBrowserSettings({
        subscriptionAutoRefreshMinutes: 120,
        fingerprintProtectionByDefault: false,
      });
      const onDisk = JSON.parse(fs.readFileSync(reloaded.getStatePath(), 'utf8')) as {
        browserSettings: {
          subscriptionAutoRefreshMinutes: number;
          fingerprintProtectionByDefault: boolean;
        };
      };
      assert.equal(onDisk.browserSettings.subscriptionAutoRefreshMinutes, 120);
      assert.equal(onDisk.browserSettings.fingerprintProtectionByDefault, false);

      const again = new StateStore(dir);
      again.load();
      assert.equal(again.getBrowserSettings().subscriptionAutoRefreshMinutes, 120);
      assert.equal(again.getBrowserSettings().fingerprintProtectionByDefault, false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('AutoLaunch resolves per-OS commands, builds/writes XDG desktop entry, and persists in StateStore', async () => {
    const winCmd = resolveAutoLaunchExec({
      platform: 'win32',
      isPackaged: true,
      execPath: 'C:\\Program Files\\PrismX\\PrismX.exe',
      appPath: 'C:\\Program Files\\PrismX\\resources\\app',
      minimized: true,
    });
    assert.deepEqual(winCmd, {
      path: 'C:\\Program Files\\PrismX\\PrismX.exe',
      args: [AUTOSTART_MINIMIZED_FLAG],
    });

    const devCmd = resolveAutoLaunchExec({
      platform: 'win32',
      isPackaged: false,
      execPath: 'C:\\repo\\node_modules\\electron\\dist\\electron.exe',
      appPath: 'C:\\repo',
      minimized: false,
    });
    assert.deepEqual(devCmd, {
      path: 'C:\\repo\\node_modules\\electron\\dist\\electron.exe',
      args: ['C:\\repo'],
    });

    const linuxLauncherCmd = resolveAutoLaunchExec({
      platform: 'linux',
      isPackaged: true,
      execPath: '/opt/prismx/prismx',
      appPath: '/opt/prismx/resources/app',
      minimized: true,
      existsSync: (p) => p.replace(/\\/g, '/') === '/opt/prismx/prismx-launch.sh',
    });
    assert.deepEqual(linuxLauncherCmd, {
      path: '/opt/prismx/prismx-launch.sh',
      args: [AUTOSTART_MINIMIZED_FLAG],
    });

    const entry = buildLinuxAutostartDesktopEntry({
      path: '/opt/PrismX App/prismx-launch.sh',
      args: [AUTOSTART_MINIMIZED_FLAG],
    });
    assert.ok(entry.includes('[Desktop Entry]'));
    assert.ok(entry.includes('Exec="/opt/PrismX App/prismx-launch.sh" --autostart-minimized'));
    assert.ok(entry.includes('X-GNOME-Autostart-enabled=true'));

    assert.equal(isLaunchedMinimized(['PrismX.exe', AUTOSTART_MINIMIZED_FLAG]), true);
    assert.equal(isLaunchedMinimized(['PrismX.exe']), false);
    assert.equal(
      isLaunchedMinimized(['PrismX'], { getLoginItemSettings: () => ({ wasOpenedAsHidden: true }) }, 'darwin'),
      true
    );
    assert.equal(
      isLaunchedMinimized(['PrismX.exe'], { getLoginItemSettings: () => ({ wasOpenedAsHidden: true }) }, 'win32'),
      false
    );

    const xdgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prismx-xdg-autostart-'));
    const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prismx-store-autostart-'));
    try {
      const desktopPath = applyLinuxAutostart({
        enabled: true,
        execPath: '/opt/prismx/prismx-launch.sh',
        args: [AUTOSTART_MINIMIZED_FLAG],
        xdgConfigHome: xdgDir,
      });
      assert.equal(fs.existsSync(desktopPath), true);
      assert.ok(fs.readFileSync(desktopPath, 'utf8').includes('--autostart-minimized'));

      applyLinuxAutostart({
        enabled: false,
        execPath: '/opt/prismx/prismx-launch.sh',
        args: [],
        xdgConfigHome: xdgDir,
      });
      assert.equal(fs.existsSync(desktopPath), false);

      const { StateStore } = await import('../src/main/storage/store');
      const store = new StateStore(storeDir);
      store.load();
      assert.equal(store.getBrowserSettings().autoLaunch, false);
      assert.equal(store.getBrowserSettings().autoLaunchMinimized, false);

      store.setBrowserSettings({ autoLaunch: true, autoLaunchMinimized: true });
      const reloaded = new StateStore(storeDir);
      reloaded.load();
      assert.equal(reloaded.getBrowserSettings().autoLaunch, true);
      assert.equal(reloaded.getBrowserSettings().autoLaunchMinimized, true);
    } finally {
      fs.rmSync(xdgDir, { recursive: true, force: true });
      fs.rmSync(storeDir, { recursive: true, force: true });
    }
  });
});

describe('v2rayN-inspired transport & TUN speed optimizations', () => {
  test('extracts WebSocket ?ed=2048 0-RTT early data across URIs, Clash YAML, and saved nodes', () => {
    const vlessWithEd = `vless://${VLESS_UUID}@ws-ed.example.com:443?encryption=none&security=tls&type=ws&host=ws-ed.example.com&path=${encodeURIComponent('/?ed=2048')}#VLESS-ED`;
    const [vlessNode] = parseClean(vlessWithEd);
    const vlessTransport = vlessNode.singboxOutbound.transport as Record<string, unknown>;
    assert.equal(vlessTransport.type, 'ws');
    assert.equal(vlessTransport.path, '/');
    assert.equal(vlessTransport.max_early_data, 2048);
    assert.equal(vlessTransport.early_data_header_name, 'Sec-WebSocket-Protocol');

    const [vmessNode] = parseClean(vmessUri({ path: '/chat?foo=1&ed=4096' }));
    const vmessTransport = vmessNode.singboxOutbound.transport as Record<string, unknown>;
    assert.equal(vmessTransport.path, '/chat?foo=1');
    assert.equal(vmessTransport.max_early_data, 4096);
    assert.equal(vmessTransport.early_data_header_name, 'Sec-WebSocket-Protocol');

    const clashYaml = [
      'proxies:',
      '  - name: "clash-ws-ed"',
      '    type: vless',
      '    server: clash-ws.example.com',
      '    port: 443',
      `    uuid: ${VLESS_UUID}`,
      '    tls: true',
      '    network: ws',
      '    ws-opts:',
      '      path: /tunnel',
      '      max-early-data: 2048',
      '      early-data-header-name: Sec-WebSocket-Protocol',
      '      headers:',
      '        Host: clash-ws.example.com',
    ].join('\n');
    const [clashNode] = parseClean(clashYaml);
    const clashTransport = clashNode.singboxOutbound.transport as Record<string, unknown>;
    assert.equal(clashTransport.path, '/tunnel');
    assert.equal(clashTransport.max_early_data, 2048);
    assert.equal(clashTransport.early_data_header_name, 'Sec-WebSocket-Protocol');

    // Legacy saved node containing raw `?ed=2048` in transport.path must be normalized on config emission.
    const legacySavedNode: ProxyNode = {
      id: 'node_legacy_ed',
      name: 'Legacy WS ED',
      protocol: 'vless',
      server: 'legacy-ws.example.com',
      port: 443,
      localPort: 21099,
      createdAt: Date.now(),
      singboxOutbound: {
        type: 'vless',
        server: 'legacy-ws.example.com',
        server_port: 443,
        uuid: VLESS_UUID,
        tls: { enabled: true, server_name: 'legacy-ws.example.com' },
        transport: { type: 'ws', path: '/?ed=2048', headers: { Host: 'legacy-ws.example.com' } },
      },
    };
    const browserCfg = buildBrowserConfig([legacySavedNode]);
    const emittedOutbound = browserCfg.outbounds.find((o) => o.tag === 'out-node_legacy_ed') as Record<string, unknown>;
    const emittedTransport = emittedOutbound.transport as Record<string, unknown>;
    assert.equal(emittedTransport.path, '/');
    assert.equal(emittedTransport.max_early_data, 2048);
    assert.equal(emittedTransport.early_data_header_name, 'Sec-WebSocket-Protocol');
    assert.equal((legacySavedNode.singboxOutbound.transport as Record<string, unknown>).path, '/?ed=2048');
  });

  test('parses Hysteria2 up_mbps and down_mbps from URIs and Clash YAML', () => {
    const params = new URLSearchParams({
      sni: 'hy2-bw.example.com',
      upmbps: '100',
      downmbps: '500',
    });
    const [uriNode] = parseClean(`hy2://pw123@hy2-bw.example.com:443?${params.toString()}#HY2-BW`);
    assert.equal(uriNode.singboxOutbound.up_mbps, 100);
    assert.equal(uriNode.singboxOutbound.down_mbps, 500);

    const clashHy2 = [
      'proxies:',
      '  - name: "clash-hy2-bw"',
      '    type: hysteria2',
      '    server: clash-hy2.example.com',
      '    port: 8443',
      '    password: pw456',
      '    up: 80 Mbps',
      '    down: 300 mbps',
    ].join('\n');
    const [yamlNode] = parseClean(clashHy2);
    assert.equal(yamlNode.singboxOutbound.up_mbps, 80);
    assert.equal(yamlNode.singboxOutbound.down_mbps, 300);
  });

  test('emits independent_cache, cache_file (store_fakeip), MTU 9000, and passes sing-box check', () => {
    const nodes = parseClean([
      `vless://${VLESS_UUID}@ws-ed.example.com:443?encryption=none&security=tls&type=ws&host=ws-ed.example.com&path=${encodeURIComponent('/?ed=2048')}#VLESS-ED`,
      'hysteria2://pw123@hy2-bw.example.com:443?sni=hy2-bw.example.com&upmbps=50&downmbps=200#HY2-BW',
    ].join('\n'));
    const [vlessNode, hy2Node] = nodes;
    const browserCfg = buildBrowserConfig(nodes);
    assert.equal(browserCfg.dns.independent_cache, true);

    const tunCfg = buildTunConfig(
      nodes,
      [
        {
          id: 'r-vless',
          enabled: true,
          label: 'Browser',
          matchType: 'process_name',
          matchValue: 'chrome.exe',
          targetNodeId: vlessNode.id,
        },
        {
          id: 'r-hy2',
          enabled: true,
          label: 'Terminal',
          matchType: 'process_name',
          matchValue: 'pwsh.exe',
          targetNodeId: hy2Node.id,
        },
      ],
      { enabled: true, defaultOutbound: vlessNode.id, strictRoute: false, ipv4OnlyDns: true },
      process.platform,
      {
        clashApi: { externalController: '127.0.0.1:19091', secret: 'abc' },
        cacheFilePath: path.join(os.tmpdir(), 'prismx-test-cache.db'),
      }
    );

    assert.equal(tunCfg.inbounds[0].mtu, 9000);
    assert.equal(tunCfg.dns.independent_cache, true);
    assert.equal(tunCfg.experimental?.clash_api?.external_controller, '127.0.0.1:19091');
    assert.equal(tunCfg.experimental?.cache_file?.enabled, true);
    assert.equal(tunCfg.experimental?.cache_file?.store_fakeip, true);
    assert.ok(tunCfg.experimental?.cache_file?.path?.endsWith('prismx-test-cache.db'));

    if (SINGBOX_AVAILABLE) {
      assertCheckOk(runSingboxCheck(browserCfg, 'speed-opt-browser'), 'speed-optimized browser config');
      assertCheckOk(runSingboxCheck(tunCfg, 'speed-opt-tun'), 'speed-optimized TUN config');
    }
  });
});

describe('Universal algorithmic speed optimizations (v1.2.0)', () => {
  test('computeNodeQualityScore penalizes packet loss/failures and pickBestNodeWithHysteresis prevents jitter flapping', () => {
    const flakyFast = parseClean('socks5://1.1.1.1:1080#SG-Flaky')[0];
    flakyFast.latencyMs = 300;
    flakyFast.ewmaLatencyMs = 300;
    flakyFast.probeTotalCount = 10;
    flakyFast.probeSuccessCount = 6; // 40% failures

    const reliableFast = parseClean('socks5://1.1.1.2:1080#SG-Reliable')[0];
    reliableFast.latencyMs = 330;
    reliableFast.ewmaLatencyMs = 330;
    reliableFast.probeTotalCount = 10;
    reliableFast.probeSuccessCount = 10; // 100% healthy

    assert.ok(computeNodeQualityScore(reliableFast) < computeNodeQualityScore(flakyFast));
    assert.equal(pickFastestNode([flakyFast, reliableFast])?.id, reliableFast.id);

    // Minor jitter (~10% / ~33ms): keep healthy incumbent
    const slightlyFaster = parseClean('socks5://1.1.1.3:1080#SG-Slight')[0];
    slightlyFaster.latencyMs = 297;
    slightlyFaster.ewmaLatencyMs = 297;
    slightlyFaster.probeTotalCount = 10;
    slightlyFaster.probeSuccessCount = 10;
    assert.equal(
      pickBestNodeWithHysteresis([flakyFast, reliableFast, slightlyFaster], reliableFast.id)?.id,
      reliableFast.id
    );

    // Clear win (>=20% AND >=50ms better): switch smoothly to challenger
    const muchFaster = parseClean('socks5://1.1.1.4:1080#SG-Fast')[0];
    muchFaster.latencyMs = 180;
    muchFaster.ewmaLatencyMs = 180;
    muchFaster.probeTotalCount = 10;
    muchFaster.probeSuccessCount = 10;
    assert.equal(
      pickBestNodeWithHysteresis([reliableFast, muchFaster], reliableFast.id)?.id,
      muchFaster.id
    );
  });

  test('buildTunConfig emits urltest auto groups, smart UDP/443 QUIC fallback, and dial tuning (passes sing-box check)', () => {
    const vless1 = parseClean(`vless://${VLESS_UUID}@sg1.example.com:443?security=tls&type=ws&path=/#SG-01`)[0];
    vless1.latencyMs = 280;
    const vless2 = parseClean(`vless://${VLESS_UUID}@sg2.example.com:443?security=tls&type=ws&path=/#SG-02`)[0];
    vless2.latencyMs = 310;
    const hy2 = parseClean('hysteria2://pw@hy2.example.com:443?sni=hy2.example.com#JP-HY2')[0];
    hy2.latencyMs = 160;
    const wgNodes = parseClean(
      [
        '[Interface]',
        'PrivateKey = AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
        'Address = 10.7.0.2/32',
        '[Peer]',
        'PublicKey = BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=',
        'Endpoint = wg.example.com:51820',
      ].join('\n')
    );

    const allNodes = [vless1, vless2, hy2, ...wgNodes];
    const tunCfg = buildTunConfig(
      allNodes,
      [
        {
          id: 'rule-chrome',
          enabled: true,
          label: 'Chrome SG Auto',
          matchType: 'process_name',
          matchValue: 'chrome.exe',
          targetNodeId: 'country:SG',
        },
        {
          id: 'rule-hy2',
          enabled: true,
          label: 'Terminal HY2',
          matchType: 'process_name',
          matchValue: 'pwsh.exe',
          targetNodeId: hy2.id,
        },
        {
          id: 'rule-direct',
          enabled: true,
          label: 'Local App',
          matchType: 'process_name',
          matchValue: 'local.exe',
          targetNodeId: 'direct',
        },
      ],
      {
        enabled: true,
        defaultOutbound: 'country:SG',
        strictRoute: false,
        ipv4OnlyDns: true,
        blockQuicOnProxy: true,
      }
    );

    const autoSg = tunCfg.outbounds.find((o) => o.tag === 'auto-SG');
    const autoSgUrltest = tunCfg.outbounds.find((o) => o.tag === `auto-SG${AUTO_URLTEST_SUFFIX}`);
    assert.ok(autoSg);
    assert.equal(autoSg.type, 'selector');
    assert.equal(autoSg.default, `auto-SG${AUTO_URLTEST_SUFFIX}`);
    assert.equal(autoSg.interrupt_exist_connections, false);
    assert.ok(autoSgUrltest);
    assert.equal(autoSgUrltest.type, 'urltest');
    assert.deepEqual(autoSgUrltest.outbounds, [`out-${vless1.id}`, `out-${vless2.id}`].sort());
    assert.equal(autoSgUrltest.tolerance, 50);
    assert.equal(autoSgUrltest.interrupt_exist_connections, false);
    assert.equal(tunCfg.route.final, 'auto-SG');
    assert.equal(tunCfg.dns.final, 'dns-auto-SG');

    const out1 = tunCfg.outbounds.find((o) => o.tag === `out-${vless1.id}`);
    assert.equal(out1?.connect_timeout, '5s');
    assert.equal(out1?.tcp_keep_alive, '60s');
    assert.equal(out1?.udp_fragment, true);

    const browserCfg = buildBrowserConfig(allNodes);
    const wgEndpoint = browserCfg.endpoints?.[0];
    assert.equal(wgEndpoint?.connect_timeout, undefined);

    // Chrome (VLESS/WS) must have UDP/443 QUIC reject before outbound rule
    const chromeQuicIdx = tunCfg.route.rules.findIndex(
      (r) => Array.isArray(r.process_name) && (r.process_name as string[]).includes('chrome.exe') && r.network === 'udp' && r.action === 'reject'
    );
    const chromeProxyIdx = tunCfg.route.rules.findIndex(
      (r) => Array.isArray(r.process_name) && (r.process_name as string[]).includes('chrome.exe') && r.outbound === 'auto-SG'
    );
    assert.ok(chromeQuicIdx >= 0 && chromeQuicIdx < chromeProxyIdx);

    // Hysteria2 & Direct rules must NOT get UDP/443 rejected
    assert.equal(
      tunCfg.route.rules.some(
        (r) => Array.isArray(r.process_name) && (r.process_name as string[]).includes('pwsh.exe') && r.action === 'reject'
      ),
      false
    );
    assert.equal(
      tunCfg.route.rules.some(
        (r) => Array.isArray(r.process_name) && (r.process_name as string[]).includes('local.exe') && r.network === 'udp' && r.action === 'reject'
      ),
      false
    );

    if (SINGBOX_AVAILABLE) {
      assertCheckOk(runSingboxCheck(browserCfg, 'v12-browser-dial'), 'v1.2.0 browser dial config');
      assertCheckOk(runSingboxCheck(tunCfg, 'v12-tun-urltest-quic'), 'v1.2.0 TUN urltest + QUIC config');
    }
  });

  test('StateStore defaults blockQuicOnProxy to true and persists explicit disable', async () => {
    const { StateStore } = await import('../src/main/storage/store');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prismx-quic-store-'));
    try {
      const store = new StateStore(dir);
      store.load();
      assert.equal(store.getTunSettings().blockQuicOnProxy, true);

      store.setTunSettings({ blockQuicOnProxy: false });
      const reloaded = new StateStore(dir);
      reloaded.load();
      assert.equal(reloaded.getTunSettings().blockQuicOnProxy, false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Security warnings, secret encryption, browser urltest, Bypass CN & speed scoring (v1.3.0)', () => {
  test('getNodeSecurityWarnings flags insecure TLS and non-loopback plaintext while sparing local & TLS-verified nodes', () => {
    const insecureTls = parseClean(
      `vless://${VLESS_UUID}@edge.example.com:443?security=tls&allowInsecure=1&type=ws#Insecure-TLS`
    )[0];
    assert.deepEqual(getNodeSecurityWarnings(insecureTls), ['skip-tls-verify']);

    const remotePlainHttp = parseClean('http://user:pass@proxy.example.com:8080#Remote-HTTP')[0];
    assert.deepEqual(getNodeSecurityWarnings(remotePlainHttp), ['unencrypted-transport']);

    const localPlainSocks = parseClean('socks5://127.0.0.1:10808#Local-Mixed')[0];
    assert.deepEqual(getNodeSecurityWarnings(localPlainSocks), []);

    const safeReality = parseClean(vlessRealityUri())[0];
    assert.deepEqual(getNodeSecurityWarnings(safeReality), []);
  });

  test('describeSecretStorage flags the Linux basic_text fallback as insecure', () => {
    assert.deepEqual(
      describeSecretStorage({ platform: 'linux', available: true, backend: 'basic_text' }),
      { available: true, backend: 'basic_text', insecure: true },
    );
    assert.equal(
      describeSecretStorage({ platform: 'linux', available: true, backend: 'gnome_libsecret' }).insecure,
      false,
    );
    assert.equal(
      describeSecretStorage({ platform: 'linux', available: true, backend: 'kwallet6' }).insecure,
      false,
    );
    // An available Linux keyring we could not identify is unknown, not insecure.
    assert.deepEqual(describeSecretStorage({ platform: 'linux', available: true }), {
      available: true,
      backend: 'unknown',
      insecure: false,
    });
    assert.equal(describeSecretStorage({ platform: 'darwin', available: true }).backend, 'keychain');
    assert.equal(describeSecretStorage({ platform: 'win32', available: true }).backend, 'dpapi');
    // No encryption at all is reported as `none` and must not claim to be insecure-but-working.
    assert.deepEqual(describeSecretStorage({ platform: 'linux', available: false }), {
      available: false,
      backend: 'none',
      insecure: false,
    });
  });

  test('StateStore encrypts secrets on disk via secretCodec and migrates legacy plaintext state transparently', async () => {
    const { StateStore } = await import('../src/main/storage/store');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prismx-secret-store-'));
    const codec = {
      encrypt: (text: string) => Buffer.from(text, 'utf8').toString('base64'),
      decrypt: (cipher: string) => Buffer.from(cipher, 'base64').toString('utf8'),
    };
    try {
      const node = parseClean(`vless://${VLESS_UUID}@secret.example.com:443?security=tls&type=ws#Secret`)[0];
      const store = new StateStore(dir, { secretCodec: codec });
      store.load();
      store.setNodes([node], false);
      store.setSubscriptions(
        [{ id: 'sub_1', name: 'Sub', url: 'https://sub.example.com/tok?k=supersecret', nodeCount: 1 }],
        false
      );
      store.save({ aiSettings: { ...store.getAiSettings(), authToken: 'api-secret-token-xyz' } });

      const diskText = fs.readFileSync(path.join(dir, 'state.json'), 'utf8');
      assert.equal(diskText.includes(VLESS_UUID), false, 'UUID must not be written in plaintext');
      assert.equal(diskText.includes('supersecret'), false, 'Subscription secret must not be plaintext');
      assert.equal(diskText.includes('api-secret-token-xyz'), false, 'AI token must not be plaintext');
      assert.ok(diskText.includes('enc:v1:'));

      const reloaded = new StateStore(dir, { secretCodec: codec });
      reloaded.load();
      assert.equal(reloaded.getNodes()[0].singboxOutbound.uuid, VLESS_UUID);
      assert.equal(reloaded.getSubscriptions()[0].url, 'https://sub.example.com/tok?k=supersecret');
      assert.equal(reloaded.getAiSettings().authToken, 'api-secret-token-xyz');

      // Legacy plaintext file migration
      const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prismx-legacy-plain-'));
      try {
        const plainStore = new StateStore(legacyDir);
        plainStore.load();
        plainStore.setNodes([node], false);
        plainStore.save({ aiSettings: { ...plainStore.getAiSettings(), authToken: 'legacy-plain-token' } });

        const migrated = new StateStore(legacyDir, { secretCodec: codec });
        migrated.load();
        assert.equal(migrated.getNodes()[0].singboxOutbound.uuid, VLESS_UUID);
        assert.equal(migrated.getAiSettings().authToken, 'legacy-plain-token');
      } finally {
        fs.rmSync(legacyDir, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('buildBrowserConfig with enableCountryUrltest & buildTunConfig with bypassCn pass sing-box check', () => {
    const jp1 = parseClean(`vless://${VLESS_UUID}@jp1.example.com:443?security=tls&type=ws#JP-01`)[0];
    jp1.latencyMs = 120;
    const jp2 = parseClean(`vless://${VLESS_UUID}@jp2.example.com:443?security=tls&type=ws#JP-02`)[0];
    jp2.latencyMs = 150;
    const nodes = [jp1, jp2];

    const autoPorts = computeCountryAutoPorts(nodes);
    assert.equal(autoPorts.get('JP'), COUNTRY_AUTO_PORT_START);

    const browserCfg = buildBrowserConfig(nodes, { enableCountryUrltest: true });
    assert.equal(browserCfg.dns.strategy, 'ipv4_only');
    assert.ok(
      browserCfg.route.rules.some(
        (r) => Array.isArray(r.ip_cidr) && r.ip_cidr.includes('::/0') && r.action === 'reject'
      )
    );
    assert.ok(browserCfg.inbounds.some((i) => i.tag === 'in-auto-JP' && i.listen_port === COUNTRY_AUTO_PORT_START));
    const autoJp = browserCfg.outbounds.find((o) => o.tag === 'auto-JP');
    assert.ok(autoJp && autoJp.type === 'urltest');
    assert.deepEqual(autoJp.outbounds, [`out-${jp1.id}`, `out-${jp2.id}`]);

    const tunCfg = buildTunConfig(
      nodes,
      [
        {
          id: 'rule-chrome-jp',
          enabled: true,
          label: 'Chrome',
          matchType: 'process_name',
          matchValue: 'chrome.exe',
          targetNodeId: 'country:JP',
        },
      ],
      { enabled: true, defaultOutbound: 'direct', strictRoute: false, bypassCn: true }
    );
    assert.ok(
      tunCfg.dns.rules?.some(
        (r) => Array.isArray(r.domain_suffix) && r.domain_suffix.includes('bilibili.com') && r.server === LOCAL_DNS_TAG
      )
    );
    assert.ok(
      tunCfg.route.rules.some(
        (r) =>
          Array.isArray(r.domain_suffix) &&
          r.domain_suffix.length === CN_BYPASS_DOMAIN_SUFFIXES.length &&
          r.outbound === 'direct'
      )
    );

    if (SINGBOX_AVAILABLE) {
      assertCheckOk(runSingboxCheck(browserCfg, 'v13-browser-urltest'), 'v1.3.0 browser urltest config');
      assertCheckOk(runSingboxCheck(tunCfg, 'v13-tun-bypass-cn'), 'v1.3.0 TUN bypassCn config');
    }
  });

  test('computeNodeQualityScore rewards high throughput & measureNodeDownloadSpeed computes real MB/s', async () => {
    const fastBw = parseClean('socks5://1.1.1.1:1080#Fast-BW')[0];
    fastBw.latencyMs = 200;
    fastBw.speedMbps = 18;
    const slowBw = parseClean('socks5://1.1.1.2:1080#Slow-BW')[0];
    slowBw.latencyMs = 200;
    slowBw.speedMbps = 0.4;
    assert.ok(computeNodeQualityScore(fastBw) < computeNodeQualityScore(slowBw));

    const chunk = Buffer.alloc(256 * 1024, 65);
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(chunk);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    try {
      const port = (server.address() as net.AddressInfo).port;
      const probeNode: ProxyNode = { ...fastBw, localPort: port };
      const measured = await measureNodeDownloadSpeed(probeNode, {
        testUrl: `http://127.0.0.1:${port}/payload`,
        timeoutMs: 3000,
      });
      assert.equal(typeof measured.speedMbps, 'number');
      assert.ok((measured.speedMbps ?? 0) > 0, 'measured speedMbps should be positive');
      assert.equal(measured.latencyMs, 200, 'existing latencyMs must be preserved');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test('measureNodeDownloadSpeed samples several parallel streams instead of one', async () => {
    let active = 0;
    let maxActive = 0;
    const chunk = Buffer.alloc(512 * 1024, 66);
    const server = http.createServer((_req, res) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      // Hold each response briefly so concurrent streams genuinely overlap.
      setTimeout(() => {
        res.end(chunk);
        active -= 1;
      }, 120);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    try {
      const port = (server.address() as net.AddressInfo).port;
      const node = { ...parseClean('socks5://1.1.1.1:1080#Streams')[0], localPort: port };
      const measured = await measureNodeDownloadSpeed(node, {
        testUrl: `http://127.0.0.1:${port}/payload`,
        timeoutMs: 4000,
        streams: 4,
      });
      assert.ok(maxActive >= 2, `expected parallel streams, server saw at most ${maxActive}`);
      assert.ok((measured.speedMbps ?? 0) > 0, 'parallel sampling must report throughput');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test('lookupExitInfo with geoOnly skips fallback IP-only probes on closed proxy port', async () => {    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const closedPort = (server.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => server.close(() => resolve()));

    const started = Date.now();
    const res = await lookupExitInfo(closedPort, 250, undefined, { geoOnly: true });
    assert.equal(res, null);
    assert.ok(Date.now() - started < 1200, 'geoOnly should fail fast without slow IP-only fallbacks');
  });

  test('normal Chrome baseline helpers sanitize Electron UA, normalize Client Hints, compile shim & match same-site URLs', () => {
    const dirtyUa =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) prismx/1.5.0 Chrome/134.0.6998.165 Electron/35.7.5 Safari/537.36';
    const cleanUa = sanitizeChromeUserAgent(dirtyUa, '134.0.6998.165');
    assert.equal(cleanUa.includes('Electron/'), false);
    assert.equal(cleanUa.includes('prismx/'), false);
    assert.ok(cleanUa.includes('Chrome/134.0.6998.165 Safari/537.36'));

    const hints = buildStandardChromeClientHints('134.0.6998.165');
    assert.ok(hints.secChUa.includes('"Google Chrome";v="134"'));
    assert.ok(hints.secChUaFullVersionList.includes('"Google Chrome";v="134.0.6998.165"'));

    const baselineScript = buildChromeBaselineScript('134.0.6998.165');
    assert.ok(baselineScript.includes('window.chrome'));
    assert.ok(baselineScript.includes('userAgentData'));
    assert.doesNotThrow(() => {
      new Function(baselineScript);
    });

    assert.equal(isSameSiteUrl('https://www.reddit.com/r/all', 'https://old.reddit.com/prefs'), true);
    assert.equal(isSameSiteUrl('https://a.example.co.uk/1', 'https://b.example.co.uk/2'), true);
    assert.equal(isSameSiteUrl('https://www.bing.com/search?q=reddit', 'https://www.reddit.com/'), false);
    assert.equal(isSameSiteUrl('about:home', 'https://www.reddit.com/'), false);
  });

  test('StateStore persists history partition/environment metadata and updates live history titles', async () => {
    const { StateStore } = await import('../src/main/storage/store');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prismx-history-session-'));
    try {
      const store = new StateStore(dir);
      store.load();
      const now = Date.now();
      store.addHistoryEntry({
        id: 'h1',
        url: 'https://www.reddit.com/',
        title: 'https://www.reddit.com/',
        nodeId: 'country:US',
        visitedAt: now,
        partition: 'persist:tab-alpha',
        fingerprintProtection: true,
        zoomFactor: 1.25,
      });
      // Different partition for the same URL within 15s stays separate.
      store.addHistoryEntry({
        id: 'h2',
        url: 'https://www.reddit.com/',
        title: 'Reddit Account 2',
        nodeId: 'country:JP',
        visitedAt: now + 1000,
        partition: 'persist:tab-beta',
        fingerprintProtection: false,
        zoomFactor: 1,
      });
      assert.equal(store.getHistory().length, 2);
      assert.equal(store.updateHistoryTitle('https://www.reddit.com/', 'persist:tab-alpha', 'Reddit - Dive into anything'), true);
      store.save();

      const reloaded = new StateStore(dir);
      reloaded.load();
      const alpha = reloaded.getHistory().find((h) => h.id === 'h1');
      assert.ok(alpha);
      assert.equal(alpha.title, 'Reddit - Dive into anything');
      assert.equal(alpha.partition, 'persist:tab-alpha');
      assert.equal(alpha.nodeId, 'country:US');
      assert.equal(alpha.fingerprintProtection, true);
      assert.equal(alpha.zoomFactor, 1.25);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('describeLoadError and buildLoadErrorPageUrl generate safe themed error pages instead of blank views', () => {
    const proxyErr = describeLoadError(-130, 'ERR_PROXY_CONNECTION_FAILED');
    assert.ok(proxyErr.title.includes('代理'));

    const dnsErr = describeLoadError(-105, 'ERR_NAME_NOT_RESOLVED');
    assert.ok(dnsErr.title.includes('DNS'));

    const rawUrl = 'https://www.google.com/search?q=<script>alert(1)</script>';
    const errUrl = buildLoadErrorPageUrl(rawUrl, -7, 'ERR_TIMED_OUT', true);
    assert.equal(isErrorPageUrl(errUrl), true);
    const html = decodeURIComponent(errUrl.slice('data:text/html;charset=utf-8,'.length));
    assert.equal(html.includes('<script>alert(1)</script>'), false);
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
    assert.ok(html.includes('重新加载'));
    assert.ok(html.includes('#181b20'));
  });

  test('extractDroppedLinkUrl extracts valid http(s) URLs and rejects unsafe schemes', () => {
    assert.equal(
      extractDroppedLinkUrl('# comment line\nhttps://www.youtube.com/watch?v=123\n', ''),
      'https://www.youtube.com/watch?v=123',
    );
    assert.equal(
      extractDroppedLinkUrl('', 'http://example.com/path?a=1&b=2'),
      'http://example.com/path?a=1&b=2',
    );
    assert.equal(
      extractDroppedLinkUrl('', '', '<a href="https://example.org/test?x=1&amp;y=2">link</a>'),
      'https://example.org/test?x=1&y=2',
    );
    assert.equal(extractDroppedLinkUrl('javascript:alert(1)', 'javascript:alert(1)'), null);
    assert.equal(extractDroppedLinkUrl('file:///C:/Windows/System32/calc.exe', ''), null);
    assert.equal(extractDroppedLinkUrl('', 'not a url', '<a href="data:text/html,hi">x</a>'), null);

    assert.deepEqual(resolveDroppedTabTarget('', 'https://example.org/a', ''), {
      kind: 'url',
      url: 'https://example.org/a',
    });
    assert.deepEqual(resolveDroppedTabTarget('', 'Tor 洋葱站点', ''), {
      kind: 'search',
      query: 'Tor 洋葱站点',
      url: 'https://www.bing.com/search?q=Tor%20%E6%B4%8B%E8%91%B1%E7%AB%99%E7%82%B9',
    });
    assert.deepEqual(resolveDroppedTabTarget('', '  Tor   洋葱站点 \n ', '', { searchEngine: 'google' }), {
      kind: 'search',
      query: 'Tor 洋葱站点',
      url: 'https://www.google.com/search?q=Tor%20%E6%B4%8B%E8%91%B1%E7%AB%99%E7%82%B9',
    });
    assert.deepEqual(resolveDroppedTabTarget('', 'github.com/zzm1234560621-prog/PrismX', ''), {
      kind: 'url',
      url: 'https://github.com/zzm1234560621-prog/PrismX',
    });
    assert.equal(resolveDroppedTabTarget('', 'javascript:alert(1)', ''), null);
    assert.equal(resolveDroppedTabTarget('', 'file:///C:/test.txt', ''), null);
  });
});

describe('Cross-platform keyboard shortcuts (macOS / Linux / Windows)', () => {
  test('matches standard Windows and Linux browser shortcuts', () => {
    for (const plat of ['win32', 'linux'] as const) {
      assert.equal(matchShortcutInput({ key: 't', code: 'KeyT', control: true }, plat), 'new-tab');
      assert.equal(matchShortcutInput({ key: 'T', code: 'KeyT', control: true, shift: true }, plat), 'reopen-closed-tab');
      assert.equal(matchShortcutInput({ key: 'w', code: 'KeyW', control: true }, plat), 'close-tab');
      assert.equal(matchShortcutInput({ key: 'F4', code: 'F4', control: true }, plat), 'close-tab');
      assert.equal(matchShortcutInput({ key: 'n', code: 'KeyN', control: true }, plat), 'new-window');
      assert.equal(matchShortcutInput({ key: 'N', code: 'KeyN', control: true, shift: true }, plat), 'new-incognito-tab');
      assert.equal(matchShortcutInput({ key: 'M', code: 'KeyM', control: true, shift: true }, plat), 'detach-tab');
      assert.equal(matchShortcutInput({ key: 'l', code: 'KeyL', control: true }, plat), 'focus-address');
      assert.equal(matchShortcutInput({ key: 'd', code: 'KeyD', alt: true }, plat), 'focus-address');
      assert.equal(matchShortcutInput({ key: 'F6', code: 'F6' }, plat), 'focus-address');
      assert.equal(matchShortcutInput({ key: 'r', code: 'KeyR', control: true }, plat), 'reload');
      assert.equal(matchShortcutInput({ key: 'F5', code: 'F5' }, plat), 'reload');
      assert.equal(matchShortcutInput({ key: 'R', code: 'KeyR', control: true, shift: true }, plat), 'hard-reload');
      assert.equal(matchShortcutInput({ key: 'F5', code: 'F5', control: true }, plat), 'hard-reload');
      assert.equal(matchShortcutInput({ key: 'F5', code: 'F5', shift: true }, plat), 'hard-reload');
      assert.equal(matchShortcutInput({ key: 'ArrowLeft', code: 'ArrowLeft', alt: true }, plat), 'go-back');
      assert.equal(matchShortcutInput({ key: 'ArrowRight', code: 'ArrowRight', alt: true }, plat), 'go-forward');
      assert.equal(matchShortcutInput({ key: 'Tab', code: 'Tab', control: true }, plat), 'next-tab');
      assert.equal(matchShortcutInput({ key: 'Tab', code: 'Tab', control: true, shift: true }, plat), 'prev-tab');
      assert.equal(matchShortcutInput({ key: 'PageDown', code: 'PageDown', control: true }, plat), 'next-tab');
      assert.equal(matchShortcutInput({ key: 'PageUp', code: 'PageUp', control: true }, plat), 'prev-tab');
      assert.equal(matchShortcutInput({ key: '1', code: 'Digit1', control: true }, plat), 'select-tab-1');
      assert.equal(matchShortcutInput({ key: '8', code: 'Digit8', control: true }, plat), 'select-tab-8');
      assert.equal(matchShortcutInput({ key: '9', code: 'Digit9', control: true }, plat), 'select-last-tab');
      assert.equal(matchShortcutInput({ key: 'f', code: 'KeyF', control: true }, plat), 'find-in-page');
      assert.equal(matchShortcutInput({ key: '=', code: 'Equal', control: true }, plat), 'zoom-in');
      assert.equal(matchShortcutInput({ key: '+', code: 'Equal', control: true, shift: true }, plat), 'zoom-in');
      assert.equal(matchShortcutInput({ key: '-', code: 'Minus', control: true }, plat), 'zoom-out');
      assert.equal(matchShortcutInput({ key: '0', code: 'Digit0', control: true }, plat), 'zoom-reset');
      assert.equal(matchShortcutInput({ key: 'F11', code: 'F11' }, plat), 'toggle-fullscreen');
      assert.equal(matchShortcutInput({ key: 'F12', code: 'F12' }, plat), 'toggle-devtools');
      assert.equal(matchShortcutInput({ key: 'I', code: 'KeyI', control: true, shift: true }, plat), 'toggle-devtools');
      assert.equal(matchShortcutInput({ key: 'h', code: 'KeyH', control: true }, plat), 'toggle-history');
      assert.equal(matchShortcutInput({ key: 'j', code: 'KeyJ', control: true }, plat), 'toggle-downloads');
      assert.equal(matchShortcutInput({ key: 'O', code: 'KeyO', control: true, shift: true }, plat), 'toggle-bookmarks');
      assert.equal(matchShortcutInput({ key: 'd', code: 'KeyD', control: true }, plat), 'bookmark-page');
      assert.equal(matchShortcutInput({ key: 'S', code: 'KeyS', control: true, shift: true }, plat), 'capture-screenshot');
      assert.equal(matchShortcutInput({ key: 'p', code: 'KeyP', control: true }, plat), 'print-page');
      assert.equal(matchShortcutInput({ key: 'Delete', code: 'Delete', control: true, shift: true }, plat), 'clear-browsing-data');
      assert.equal(matchShortcutInput({ key: ',', code: 'Comma', control: true }, plat), 'open-settings');
    }
  });

  test('matches macOS native Cmd/Option shortcuts while preserving OS Hide App and cursor navigation', () => {
    assert.equal(matchShortcutInput({ key: 't', code: 'KeyT', meta: true }, 'darwin'), 'new-tab');
    assert.equal(matchShortcutInput({ key: 'T', code: 'KeyT', meta: true, shift: true }, 'darwin'), 'reopen-closed-tab');
    assert.equal(matchShortcutInput({ key: 'w', code: 'KeyW', meta: true }, 'darwin'), 'close-tab');
    assert.equal(matchShortcutInput({ key: 'n', code: 'KeyN', meta: true }, 'darwin'), 'new-window');
    assert.equal(matchShortcutInput({ key: 'N', code: 'KeyN', meta: true, shift: true }, 'darwin'), 'new-incognito-tab');
    assert.equal(matchShortcutInput({ key: 'M', code: 'KeyM', meta: true, shift: true }, 'darwin'), 'detach-tab');
    assert.equal(matchShortcutInput({ key: 'l', code: 'KeyL', meta: true }, 'darwin'), 'focus-address');
    assert.equal(matchShortcutInput({ key: 'r', code: 'KeyR', meta: true }, 'darwin'), 'reload');
    assert.equal(matchShortcutInput({ key: 'R', code: 'KeyR', meta: true, shift: true }, 'darwin'), 'hard-reload');
    assert.equal(matchShortcutInput({ key: '[', code: 'BracketLeft', meta: true }, 'darwin'), 'go-back');
    assert.equal(matchShortcutInput({ key: ']', code: 'BracketRight', meta: true }, 'darwin'), 'go-forward');
    assert.equal(matchShortcutInput({ key: 'ArrowRight', code: 'ArrowRight', meta: true, alt: true }, 'darwin'), 'next-tab');
    assert.equal(matchShortcutInput({ key: 'ArrowLeft', code: 'ArrowLeft', meta: true, alt: true }, 'darwin'), 'prev-tab');
    assert.equal(matchShortcutInput({ key: 'Tab', code: 'Tab', control: true }, 'darwin'), 'next-tab');
    assert.equal(matchShortcutInput({ key: 'Tab', code: 'Tab', control: true, shift: true }, 'darwin'), 'prev-tab');
    assert.equal(matchShortcutInput({ key: '1', code: 'Digit1', meta: true }, 'darwin'), 'select-tab-1');
    assert.equal(matchShortcutInput({ key: '9', code: 'Digit9', meta: true }, 'darwin'), 'select-last-tab');
    assert.equal(matchShortcutInput({ key: 'f', code: 'KeyF', meta: true }, 'darwin'), 'find-in-page');
    assert.equal(matchShortcutInput({ key: '=', code: 'Equal', meta: true }, 'darwin'), 'zoom-in');
    assert.equal(matchShortcutInput({ key: '-', code: 'Minus', meta: true }, 'darwin'), 'zoom-out');
    assert.equal(matchShortcutInput({ key: '0', code: 'Digit0', meta: true }, 'darwin'), 'zoom-reset');
    assert.equal(matchShortcutInput({ key: 'f', code: 'KeyF', control: true, meta: true }, 'darwin'), 'toggle-fullscreen');
    // Option+Cmd+I emits dead-key 'ˆ' in Electron on macOS; must still match via code: 'KeyI'
    assert.equal(matchShortcutInput({ key: 'ˆ', code: 'KeyI', meta: true, alt: true }, 'darwin'), 'toggle-devtools');
    assert.equal(matchShortcutInput({ key: 'y', code: 'KeyY', meta: true }, 'darwin'), 'toggle-history');
    assert.equal(matchShortcutInput({ key: 'h', code: 'KeyH', meta: true }, 'darwin'), null);
    assert.equal(matchShortcutInput({ key: 'ArrowLeft', code: 'ArrowLeft', meta: true }, 'darwin'), null);
    assert.equal(matchShortcutInput({ key: 'ArrowRight', code: 'ArrowRight', meta: true }, 'darwin'), null);
    assert.equal(matchShortcutInput({ key: 'j', code: 'KeyJ', meta: true }, 'darwin'), 'toggle-downloads');
    assert.equal(matchShortcutInput({ key: 'J', code: 'KeyJ', meta: true, shift: true }, 'darwin'), 'toggle-downloads');
    assert.equal(matchShortcutInput({ key: '∫', code: 'KeyB', meta: true, alt: true }, 'darwin'), 'toggle-bookmarks');
    assert.equal(matchShortcutInput({ key: '¬', code: 'KeyL', meta: true, alt: true }, 'darwin'), 'toggle-downloads');
    assert.equal(matchShortcutInput({ key: 'O', code: 'KeyO', meta: true, shift: true }, 'darwin'), 'toggle-bookmarks');
    assert.equal(matchShortcutInput({ key: 'S', code: 'KeyS', meta: true, shift: true }, 'darwin'), 'capture-screenshot');
    assert.equal(matchShortcutInput({ key: 'p', code: 'KeyP', meta: true }, 'darwin'), 'print-page');
    assert.equal(matchShortcutInput({ key: 'Backspace', code: 'Backspace', meta: true, shift: true }, 'darwin'), 'clear-browsing-data');
    assert.equal(matchShortcutInput({ key: ',', code: 'Comma', meta: true }, 'darwin'), 'open-settings');
  });

  test('handles IME Process keys, repeat guards, keyUp ignoring, editing exclusions & labels', () => {
    assert.equal(matchShortcutInput({ type: 'keyDown', key: 'Process', code: 'KeyT', control: true }, 'win32'), 'new-tab');
    assert.equal(matchShortcutInput({ type: 'keyUp', key: 't', code: 'KeyT', control: true }, 'win32'), null);

    // Repeat guard: suppress destructive/one-shot actions, allow zoom and tab cycling
    assert.equal(matchShortcutInput({ key: 't', code: 'KeyT', control: true, isAutoRepeat: true }, 'win32'), null);
    assert.equal(matchShortcutInput({ key: 'w', code: 'KeyW', control: true, isAutoRepeat: true }, 'win32'), null);
    assert.equal(matchShortcutInput({ key: '=', code: 'Equal', control: true, isAutoRepeat: true }, 'win32'), 'zoom-in');
    assert.equal(matchShortcutInput({ key: '-', code: 'Minus', meta: true, isAutoRepeat: true }, 'darwin'), 'zoom-out');
    assert.equal(matchShortcutInput({ key: 'Tab', code: 'Tab', control: true, isAutoRepeat: true }, 'linux'), 'next-tab');

    // Never intercept standard text-editing keys or Escape
    for (const key of ['c', 'v', 'x', 'a', 'z']) {
      assert.equal(matchShortcutInput({ key, code: `Key${key.toUpperCase()}`, control: true }, 'win32'), null);
      assert.equal(matchShortcutInput({ key, code: `Key${key.toUpperCase()}`, meta: true }, 'darwin'), null);
    }
    assert.equal(matchShortcutInput({ key: 'Escape', code: 'Escape' }, 'win32'), null);
    assert.equal(matchShortcutInput({ key: 'Escape', code: 'Escape' }, 'darwin'), null);

    // Display labels
    assert.equal(formatShortcutLabel('new-tab', 'darwin'), '⌘T');
    assert.equal(formatShortcutLabel('reopen-closed-tab', 'darwin'), '⇧⌘T');
    assert.equal(formatShortcutLabel('toggle-history', 'darwin'), '⌘Y');
    assert.equal(formatShortcutLabel('toggle-fullscreen', 'darwin'), '⌃⌘F');
    assert.equal(formatShortcutLabel('toggle-devtools', 'darwin'), '⌥⌘I');
    assert.equal(formatShortcutLabel('clear-browsing-data', 'darwin'), '⇧⌘⌫');
    assert.equal(formatShortcutLabel('new-tab', 'win32'), 'Ctrl+T');
    assert.equal(formatShortcutLabel('reopen-closed-tab', 'linux'), 'Ctrl+Shift+T');
    assert.equal(formatShortcutLabel('toggle-history', 'win32'), 'Ctrl+H');
    assert.equal(formatShortcutLabel('toggle-fullscreen', 'linux'), 'F11');
    assert.equal(formatShortcutLabel('toggle-devtools', 'win32'), 'F12');
    assert.equal(formatShortcutLabel('clear-browsing-data', 'linux'), 'Ctrl+Shift+Del');
  });
});

describe('macOS/POSIX TUN launcher detachment & proxy env conflict detection', () => {
  test('buildPosixShellLauncherScript double-forks via setsid, logs startup, chmods 0644, and gates ELECTRON_RUN_AS_NODE', () => {
    const withoutNode = buildPosixShellLauncherScript({
      nodeExe: null,
      execPath: '/Applications/PrismX.app/Contents/MacOS/PrismX',
      helperPath: '/Applications/PrismX.app/Contents/Resources/scripts/tun-helper.cjs',
      sessionPath: '/Users/alice/Library/Application Support/PrismX/tun-session.json',
      logPath: '/Users/alice/Library/Application Support/PrismX/tun-core.log',
      statusFile: '/Users/alice/Library/Application Support/PrismX/tun-status.json',
      platform: 'darwin',
    });

    assert.ok(withoutNode.startsWith('#!/bin/sh\n'));
    assert.ok(withoutNode.includes('export ELECTRON_RUN_AS_NODE=1'));
    assert.ok(withoutNode.includes('POSIX::setsid()'));
    assert.ok(withoutNode.includes('$SIG{HUP} = "IGNORE"'));
    assert.ok(withoutNode.includes('open(STDIN, "<", "/dev/null")'));
    assert.ok(withoutNode.includes('open(STDOUT, ">>", $log)'));
    assert.ok(withoutNode.includes('open(STDERR, ">>", $log)'));
    assert.ok(withoutNode.includes('setsid "$EXE" "$HELPER" "$SESSION" </dev/null >>"$LOG" 2>&1 &'));
    assert.ok(withoutNode.includes('nohup "$EXE" "$HELPER" "$SESSION" </dev/null >>"$LOG" 2>&1 &'));
    assert.equal(
      withoutNode.split('\n').some((line) => line.includes('"$HELPER"') && line.includes('>/dev/null')),
      false,
      'must not discard helper stderr'
    );
    assert.ok(withoutNode.includes('chmod 0644 "$STATUS"'));
    assert.ok(withoutNode.includes('chmod 0644 "$LOG"'));
    assert.ok(withoutNode.includes('[ -s "$STATUS" ]'));

    const withNode = buildPosixShellLauncherScript({
      nodeExe: '/opt/homebrew/bin/node',
      execPath: '/Applications/PrismX.app/Contents/MacOS/PrismX',
      helperPath: '/Applications/PrismX.app/Contents/Resources/scripts/tun-helper.cjs',
      sessionPath: '/tmp/tun-session.json',
      logPath: '/tmp/tun-core.log',
      statusFile: '/tmp/tun-status.json',
      platform: 'darwin',
    });

    assert.equal(withNode.includes('ELECTRON_RUN_AS_NODE'), false);
    assert.ok(withNode.includes("EXE='/opt/homebrew/bin/node'"));
  });

  test('collectProcessEnvProxies detects, trims, and deduplicates proxy env vars', () => {
    const detected = collectProcessEnvProxies({
      HTTP_PROXY: ' http://127.0.0.1:10808 ',
      http_proxy: 'http://127.0.0.1:10808',
      HTTPS_PROXY: 'http://127.0.0.1:10808',
      https_proxy: 'http://127.0.0.1:7890',
      ALL_PROXY: '   ',
      AGY_PROXY_URL: 'http://127.0.0.1:10808',
    });

    assert.deepEqual(detected, [
      { name: 'HTTP_PROXY', value: 'http://127.0.0.1:10808', scope: 'process' },
      { name: 'HTTPS_PROXY', value: 'http://127.0.0.1:10808', scope: 'process' },
      { name: 'https_proxy', value: 'http://127.0.0.1:7890', scope: 'process' },
      { name: 'AGY_PROXY_URL', value: 'http://127.0.0.1:10808', scope: 'process' },
    ]);
  });
});

describe('Malformed Reality/WireGuard node quarantine & sing-box protection', () => {
  test('rejects broken Reality public_key into errors[] while keeping healthy sibling nodes', () => {
    assert.equal(isValidRealityPublicKey(REALITY_PUBLIC_KEY), true);
    assert.equal(isValidRealityPublicKey('abc%3D'), false);
    assert.equal(isValidRealityPublicKey('bad!key'), false);

    const broken1 = `vless://${VLESS_UUID}@bad1.example.com:443?security=reality&sni=www.microsoft.com&pbk=abc%3D#Broken1`;
    const broken2 = `vless://${VLESS_UUID}@bad2.example.com:443?security=reality&sni=www.microsoft.com&pbk=bad!key#Broken2`;
    const parsed = parseProxyInput([vmessUri(), broken1, broken2, vlessRealityUri()].join('\n'));

    assert.equal(parsed.nodes.length, 2);
    assert.equal(parsed.errors.length, 2);
    assert.match(parsed.errors[0], /public_key/);
  });

  test('filters saved nodes with corrupt Reality public_key from browser & TUN configs so sing-box check succeeds', () => {
    const healthyNodes = parseClean([vmessUri(), vlessRealityUri()].join('\n'));
    const corruptSaved = parseClean(vlessRealityUri())[0];
    corruptSaved.id = 'node_corrupt_reality';
    corruptSaved.name = 'Broken Saved Reality';
    const corruptTls = corruptSaved.singboxOutbound.tls as { reality: { public_key: string } };
    corruptTls.reality.public_key = 'abc=broken!key';

    assert.ok(validateOutboundNodeForSingbox(corruptSaved));
    assert.equal(validateOutboundNodeForSingbox(healthyNodes[0]), null);

    const allNodes = [...healthyNodes, corruptSaved];
    const browserCfg = buildBrowserConfig(allNodes, { enableCountryUrltest: true });
    assert.equal(
      browserCfg.outbounds.some((o) => o.tag === `out-${corruptSaved.id}`),
      false,
      'corrupt saved node must not appear in browser-config outbounds'
    );
    assert.equal(
      browserCfg.inbounds.some((i) => i.tag === `in-${corruptSaved.id}`),
      false,
      'corrupt saved node must not appear in browser-config inbounds'
    );

    const tunCfg = buildTunConfig(allNodes, [
      {
        id: 'rule_corrupt_test',
        enabled: true,
        label: 'App',
        matchType: 'process_name',
        matchValue: 'app.exe',
        targetNodeId: healthyNodes[0].id,
      },
    ], {
      enabled: true,
      defaultOutbound: healthyNodes[0].id,
      strictRoute: false,
      ipv4OnlyDns: true,
    });
    assert.equal(
      tunCfg.outbounds.some((o) => o.tag === `out-${corruptSaved.id}`),
      false,
      'corrupt saved node must not appear in tun-config outbounds'
    );

    if (SINGBOX_AVAILABLE) {
      assertCheckOk(runSingboxCheck(browserCfg, 'quarantined-browser'), 'Browser config after quarantine');
      assertCheckOk(runSingboxCheck(tunCfg, 'quarantined-tun'), 'TUN config after quarantine');
    }
  });

  test('refuses to adopt loopback proxy ports while another proxy client is running', () => {
    // Regression guard for the incident that took a whole morning: PrismX's
    // "adopt dead loopback proxy ports" feature grabbed v2rayN's 10808 because
    // it was not listening at that instant. v2rayN's core then failed to bind,
    // the system proxy kept pointing at a port only we could serve, and every
    // proxy-aware app on the machine lost the network.
    const withV2rayN = [
      '"System Idle Process","0","Services","0","8 K"',
      '"v2rayN.exe","4544","Console","1","30,000 K"',
      '"sing-box.exe","38600","Console","1","120,000 K"',
    ].join('\r\n');
    assert.equal(detectRivalProxyClientFromTasklistCsv(withV2rayN), 'v2rayn.exe');

    // Our own core is always running during a TUN session and must not count.
    assert.equal(
      detectRivalProxyClientFromTasklistCsv('"sing-box.exe","1","Console","1","1 K"'),
      null
    );
    // Unrelated processes must not block adoption either.
    assert.equal(
      detectRivalProxyClientFromTasklistCsv(
        ['"chrome.exe","1","Console","1","1 K"', '"explorer.exe","2","Console","1","1 K"'].join(
          '\r\n'
        )
      ),
      null
    );
    // A Clash-family client counts too (the same failure mode, different product).
    assert.equal(
      detectRivalProxyClientFromTasklistCsv('"mihomo.exe","9","Console","1","1 K"'),
      'mihomo.exe'
    );
  });

  test('extractFailingOutboundFromSingboxError locates exact failing node from sing-box outbound/endpoint index', () => {    const sampleConfig = {
      log: { level: 'info' as const, timestamp: true },
      dns: { servers: [], final: 'local-dns' },
      inbounds: [],
      outbounds: [
        { type: 'direct', tag: 'direct' },
        { type: 'vless', tag: 'out-node_good_1' },
        { type: 'vless', tag: 'out-node_bad_60' },
      ],
      endpoints: [
        { type: 'wireguard', tag: 'out-node_bad_wg' },
      ],
      route: { final: 'direct', rules: [] },
    };

    assert.deepEqual(
      extractFailingOutboundFromSingboxError(
        'FATAL[0000] initialize outbound[2]: decode public_key: illegal base64 data at input byte 3',
        sampleConfig
      ),
      { tag: 'out-node_bad_60', nodeId: 'node_bad_60' }
    );
    assert.deepEqual(
      extractFailingOutboundFromSingboxError(
        'FATAL[0000] initialize endpoint[0]: decode public_key: illegal base64 data at input byte 3',
        sampleConfig
      ),
      { tag: 'out-node_bad_wg', nodeId: 'node_bad_wg' }
    );
    assert.equal(
      extractFailingOutboundFromSingboxError(
        'FATAL[0000] initialize outbound[0]: direct error',
        sampleConfig
      ),
      null
    );
  });

  test('parseMacScutilDirectDns skips TUN/loopback/FakeIP resolvers and extracts physical IPv4 DNS', () => {
    assert.equal(TUN_DNS_ADDRESS, '172.19.0.2');
    const scutilSample = `
DNS configuration

resolver #1
  nameserver[0] : 127.0.0.1
  nameserver[1] : fe80::1%en0
  nameserver[2] : 172.19.0.2
  nameserver[3] : 198.18.0.1
  nameserver[4] : 192.168.1.1
  if_index : 6 (en0)
`;
    assert.equal(parseMacScutilDirectDns(scutilSample), '192.168.1.1');

    const onlyTunAndLoopback = `
resolver #1
  nameserver[0] : 127.0.0.1
  nameserver[1] : 172.19.0.2
  nameserver[2] : 0.0.0.0
`;
    assert.equal(parseMacScutilDirectDns(onlyTunAndLoopback), undefined);
  });

  test('extractLoopbackProxyPorts parses loopback proxies across formats and buildTunConfig adopts them', () => {
    assert.deepEqual(
      extractLoopbackProxyPorts(
        [
          'http://127.0.0.1:10808',
          'socks5://localhost:7890',
          'http=127.0.0.1:10808;https=127.0.0.1:10808;socks=127.0.0.1:10809',
          '[::1]:10810',
          'http://192.168.1.5:8080',
          'proxy.corp.com:3128',
          'http://127.0.0.1:19222',
        ],
        [19222, 9222]
      ),
      [10808, 7890, 10809, 10810]
    );

    const [nodeA] = parseClean(vlessRealityUri());
    const adoptedTunCfg = buildTunConfig(
      [nodeA],
      [
        {
          id: 'rule_agy',
          enabled: true,
          label: 'Antigravity',
          matchType: 'process_name',
          matchValue: 'Antigravity.exe',
          targetNodeId: nodeA.id,
        },
      ],
      { enabled: true, defaultOutbound: 'direct', strictRoute: false, ipv4OnlyDns: true },
      'win32',
      { adoptProxyPorts: [10808] }
    );

    assert.ok(
      adoptedTunCfg.inbounds.some(
        (i) => i.type === 'mixed' && i.tag === 'in-adopt-10808' && i.listen === '127.0.0.1' && i.listen_port === 10808
      )
    );
    if (SINGBOX_AVAILABLE) {
      assertCheckOk(runSingboxCheck(adoptedTunCfg, 'tun-adopt-10808'), 'TUN config with adopted 127.0.0.1:10808 inbound');
    }
  });

  test('routes macOS Safari com.apple.WebKit.Networking XPC process and Cryptexes bundle paths', () => {
    const [nodeA] = parseClean(vlessRealityUri());
    const safariRule: AppRouteRule = {
      id: 'rule_safari',
      enabled: true,
      label: 'Safari',
      matchType: 'process_path',
      matchValue: '/Applications/Safari.app/Contents/MacOS/Safari',
      targetNodeId: nodeA.id,
    };

    assert.deepEqual(
      matchRuleToProcess(
        safariRule,
        '/System/Volumes/Preboot/Cryptexes/App/System/Applications/Safari.app/Contents/XPCServices/com.apple.WebKit.Networking.xpc/Contents/MacOS/com.apple.WebKit.Networking',
        'com.apple.WebKit.Networking'
      ),
      { tier: 2, prefixLen: 0 }
    );

    const safariTunCfg = buildTunConfig(
      [nodeA],
      [safariRule],
      { enabled: true, defaultOutbound: 'direct', strictRoute: false, ipv4OnlyDns: true },
      'darwin'
    );

    const regexRule = safariTunCfg.route.rules.find(
      (r) =>
        Array.isArray((r as Record<string, unknown>).process_path_regex) &&
        r.outbound === `out-${nodeA.id}`
    ) as Record<string, unknown> | undefined;
    assert.ok(regexRule);
    const regexes = regexRule.process_path_regex as string[];
    assert.ok(regexes.includes('^/Applications/Safari\\.app/'));
    assert.ok(regexes.includes('^/System/Volumes/Data/Applications/Safari\\.app/'));
    assert.ok(regexes.includes('^/System/Volumes/Preboot/Cryptexes/App/System/Applications/Safari\\.app/'));

    const hasWebKitRoute = safariTunCfg.route.rules.some(
      (r) =>
        Array.isArray(r.process_name) &&
        (r.process_name as string[]).includes('com.apple.WebKit.Networking') &&
        (r.process_name as string[]).includes('nsurlsessiond') &&
        r.outbound === `out-${nodeA.id}`
    );
    assert.ok(hasWebKitRoute, 'Safari TUN route rules must include com.apple.WebKit.Networking and nsurlsessiond');

    const hasWebKitFakeip = safariTunCfg.dns.rules?.some(
      (r) =>
        Array.isArray(r['process_name']) &&
        (r['process_name'] as string[]).includes('com.apple.WebKit.Networking') &&
        (r['process_name'] as string[]).includes('nsurlsessiond')
    );
    assert.ok(hasWebKitFakeip, 'Safari TUN DNS rules must include com.apple.WebKit.Networking and nsurlsessiond');

    if (SINGBOX_AVAILABLE) {
      assertCheckOk(runSingboxCheck(safariTunCfg, 'darwin-safari-tun'), 'macOS Safari TUN config');
    }
  });

  test('install-dir rules keep matching after an app updates into a new version folder', () => {
    // Gemini/VS Code/Discord (Electron) install into `app-<version>\`, Chrome
    // into `Application\<version>\`. The rule stores the full exe path, and the
    // install-dir prefix derived from it used to keep the version segment --
    // so after the app updated itself the rule silently stopped matching and
    // the app fell back to the default outbound ("Gemini 突然离线").
    const [nodeA] = parseClean(vlessRealityUri());
    const geminiDir = 'C:\\Users\\zzm12\\AppData\\Local\\Google\\Gemini';
    const oldGemini = `${geminiDir}\\app-1.24.1\\Gemini.exe`;
    const newGemini = `${geminiDir}\\app-1.26.0\\Gemini.exe`;

    const prefix = extractDedicatedAppDirPrefix(oldGemini);
    assert.ok(prefix);
    assert.equal(prefix.prefix, `${geminiDir}\\`);
    assert.equal(prefix.prefixLen, geminiDir.length);

    const geminiRule: AppRouteRule = {
      id: 'rule_gemini',
      enabled: true,
      label: 'Gemini',
      matchType: 'process_path',
      matchValue: oldGemini,
      targetNodeId: nodeA.id,
    };
    assert.deepEqual(
      matchRuleToProcess(geminiRule, newGemini, 'Gemini.exe'),
      { tier: 1, prefixLen: prefix.prefixLen },
      'the updated binary must still match the rule saved against the old version folder'
    );

    // Chrome keeps its binary one level deeper: Application\<version>\chrome.exe.
    const chromeAppDir = 'C:\\Program Files\\Google\\Chrome\\Application';
    assert.deepEqual(
      extractDedicatedAppDirPrefix(`${chromeAppDir}\\123.0.6312.86\\chrome.exe`),
      {
        prefix: `${chromeAppDir}\\`,
        prefixLen: chromeAppDir.length,
        caseInsensitive: true,
      }
    );

    // A plain install dir (no version segment) must be left untouched.
    assert.equal(
      extractDedicatedAppDirPrefix('C:\\Users\\zzm12\\AppData\\Local\\Programs\\PrismX\\PrismX.exe')?.prefix,
      'C:\\Users\\zzm12\\AppData\\Local\\Programs\\PrismX\\'
    );

    // Stripping must never collapse the prefix to a shared root: a binary that
    // lives directly under `Program Files\<version>\` has no dedicated dir.
    assert.equal(
      extractDedicatedAppDirPrefix('C:\\Program Files\\1.2.3\\app.exe'),
      null
    );

    // The emitted TUN rule must carry the version-free regex, which is what
    // actually makes an already-saved rule work again after the update.
    const tunCfg = buildTunConfig(
      [nodeA],
      [geminiRule],
      { enabled: true, defaultOutbound: 'direct', strictRoute: false, ipv4OnlyDns: true },
      'win32'
    );
    const regexes = tunCfg.route.rules.flatMap((rule) => {
      const value = (rule as Record<string, unknown>).process_path_regex;
      return Array.isArray(value) ? (value as string[]) : [];
    });
    assert.ok(
      regexes.includes(`(?i)^${geminiDir.replace(/\\/g, '\\\\')}\\\\`),
      `expected a version-free install-dir regex, got: ${JSON.stringify(regexes)}`
    );
    assert.ok(
      !regexes.some((rx) => rx.includes('app-1.24.1')),
      'the generated regex must not be pinned to the version that was installed when the rule was created'
    );
    if (SINGBOX_AVAILABLE) {
      assertCheckOk(runSingboxCheck(tunCfg, 'win-versioned-app'), 'TUN config with a version-free app rule');
    }
  });

  test('routes macOS Apple Mail (+ Gmail OAuth2) XPC daemons and exposes common Apple apps by default', () => {
    const [nodeA] = parseClean(vlessRealityUri());
    const mailRule: AppRouteRule = {
      id: 'rule_mail',
      enabled: true,
      label: 'Mail',
      matchType: 'process_path',
      matchValue: '/System/Applications/Mail.app/Contents/MacOS/Mail',
      targetNodeId: nodeA.id,
    };

    for (const daemon of ['maild', 'accountsd', 'com.apple.WebKit.Networking', 'nsurlsessiond', 'com.apple.internetaccounts']) {
      assert.deepEqual(
        matchRuleToProcess(mailRule, `/System/Library/PrivateFrameworks/${daemon}`, daemon),
        { tier: 2, prefixLen: 0 },
        `Mail rule should match external daemon ${daemon}`
      );
    }

    const mailTunCfg = buildTunConfig(
      [nodeA],
      [mailRule],
      { enabled: true, defaultOutbound: 'direct', strictRoute: false, ipv4OnlyDns: true },
      'darwin'
    );

    const hasMailRegex = mailTunCfg.route.rules.some(
      (r) =>
        Array.isArray((r as Record<string, unknown>).process_path_regex) &&
        ((r as Record<string, unknown>).process_path_regex as string[]).includes('^/System/Applications/Mail\\.app/') &&
        r.outbound === `out-${nodeA.id}`
    );
    assert.ok(hasMailRegex, 'Mail TUN route rules must include /System/Applications/Mail.app/ regex');

    for (const daemon of ['maild', 'accountsd', 'com.apple.WebKit.Networking', 'nsurlsessiond', 'com.apple.internetaccounts']) {
      assert.ok(
        mailTunCfg.route.rules.some(
          (r) => Array.isArray(r.process_name) && (r.process_name as string[]).includes(daemon) && r.outbound === `out-${nodeA.id}`
        ),
        `Mail TUN route rules must include ${daemon}`
      );
      assert.ok(
        mailTunCfg.dns.rules?.some(
          (r) => Array.isArray(r['process_name']) && (r['process_name'] as string[]).includes(daemon)
        ),
        `Mail TUN DNS rules must include ${daemon}`
      );
    }

    assert.equal(isMacSystemAppBundle('/System/Applications/Mail.app'), false);
    assert.equal(isMacSystemAppBundle('/System/Applications/App Store.app'), false);
    assert.equal(isMacSystemAppBundle('/System/Applications/Utilities/Activity Monitor.app'), true);
    assert.equal(isMacSystemAppBundle('/Applications/Google Chrome.app'), false);

    if (SINGBOX_AVAILABLE) {
      assertCheckOk(runSingboxCheck(mailTunCfg, 'darwin-mail-tun'), 'macOS Mail TUN config');
    }
  });
});

describe('Built-in cross-platform auto-updater & download controls (v1.5.12)', () => {
  test('compareSemver, parseSha256Sums, selectReleaseAsset and resolveMacAppBundlePath handle release metadata cleanly', () => {
    assert.equal(compareSemver('v1.5.12', '1.5.11'), 1);
    assert.equal(compareSemver('1.10.0', '1.9.9'), 1);
    assert.equal(compareSemver('v1.5.11', '1.5.11'), 0);
    assert.equal(compareSemver('1.5.12-beta.1', '1.5.12'), -1);

    const sha = 'a'.repeat(64);
    const sums = parseSha256Sums(`# comment\n${sha}  PrismX-Setup-1.5.12-x64.exe\n${'b'.repeat(64)} *PrismX-1.5.12-darwin-arm64.dmg\n`);
    assert.equal(sums.get('prismx-setup-1.5.12-x64.exe'), sha);
    assert.equal(sums.get('prismx-1.5.12-darwin-arm64.dmg'), 'b'.repeat(64));

    const sampleAssets = [
      { name: 'PrismX-Setup-1.5.12-x64.exe', size: 100, browser_download_url: 'https://example.com/setup.exe' },
      { name: 'PrismX-1.5.12-win-x64-portable.zip', size: 110, browser_download_url: 'https://example.com/win.zip' },
      { name: 'PrismX-1.5.12-darwin-arm64.dmg', size: 120, browser_download_url: 'https://example.com/mac.dmg' },
      { name: 'PrismX-1.5.12-linux-x64.tar.gz', size: 130, browser_download_url: 'https://example.com/linux.tar.gz' },
    ];
    assert.equal(
      selectReleaseAsset(sampleAssets, { platform: 'win32', arch: 'x64', isWindowsInstalled: true })?.name,
      'PrismX-Setup-1.5.12-x64.exe',
    );
    assert.equal(
      selectReleaseAsset(sampleAssets, { platform: 'win32', arch: 'x64', isWindowsInstalled: false })?.name,
      'PrismX-1.5.12-win-x64-portable.zip',
    );
    assert.equal(
      selectReleaseAsset(sampleAssets, { platform: 'darwin', arch: 'arm64' })?.name,
      'PrismX-1.5.12-darwin-arm64.dmg',
    );
    assert.equal(
      selectReleaseAsset(
        [{ name: 'PrismX-1.5.12-darwin-arm64.zip', size: 90, browser_download_url: 'https://example.com/mac.zip' }],
        { platform: 'darwin', arch: 'arm64' },
      )?.name,
      'PrismX-1.5.12-darwin-arm64.zip',
    );
    assert.equal(
      selectReleaseAsset(sampleAssets, { platform: 'linux', arch: 'x64' })?.name,
      'PrismX-1.5.12-linux-x64.tar.gz',
    );

    // Architecture must never be substituted: installing a foreign-arch build leaves the
    // user with an app that no longer launches (Intel Mac vs arm64-only release, arm64
    // Linux vs x64-only tarball).
    assert.equal(
      selectReleaseAsset(sampleAssets, { platform: 'darwin', arch: 'x64' }),
      null,
    );
    assert.equal(
      selectReleaseAsset(sampleAssets, { platform: 'linux', arch: 'arm64' }),
      null,
    );
    // Universal macOS bundles legitimately cover both architectures.
    assert.equal(
      selectReleaseAsset(
        [{ name: 'PrismX-1.5.12-darwin-universal.dmg', size: 140, browser_download_url: 'https://example.com/uni.dmg' }],
        { platform: 'darwin', arch: 'x64' },
      )?.name,
      'PrismX-1.5.12-darwin-universal.dmg',
    );
    assert.equal(
      selectReleaseAsset(
        [{ name: 'PrismX-1.5.12-darwin-universal.dmg', size: 140, browser_download_url: 'https://example.com/uni.dmg' }],
        { platform: 'darwin', arch: 'arm64' },
      )?.name,
      'PrismX-1.5.12-darwin-universal.dmg',
    );

    assert.equal(resolveMacAppBundlePath('/Applications/PrismX.app/Contents/MacOS/PrismX'), '/Applications/PrismX.app');
    assert.equal(resolveMacAppBundlePath('/Volumes/PrismX/PrismX.app/Contents/MacOS/PrismX'), '/Applications/PrismX.app');
    assert.equal(
      resolveMacAppBundlePath('/private/var/folders/xx/AppTranslocation/ABC/d/PrismX.app/Contents/MacOS/PrismX'),
      '/Applications/PrismX.app',
    );
  });

  test('buildWindowsUpdateScript, buildMacUpdateScript, and buildLinuxUpdateScript generate valid install commands', () => {
    const winSetupScript = buildWindowsUpdateScript({
      pid: 1234,
      assetPath: 'C:\\Temp\\PrismX-Setup-1.5.12-x64.exe',
      isPortableZip: false,
      installDir: 'C:\\Program Files\\PrismX',
      exePath: 'C:\\Program Files\\PrismX\\PrismX.exe',
      logPath: 'C:\\Temp\\install.log',
    });
    assert.ok(winSetupScript.includes('/SILENT'));
    assert.ok(winSetupScript.includes('/CLOSEAPPLICATIONS'));
    assert.ok(winSetupScript.includes('Start-Process -FilePath $exePath'));

    const winZipScript = buildWindowsUpdateScript({
      pid: 1234,
      assetPath: 'C:\\Temp\\PrismX-1.5.12-win-x64-portable.zip',
      isPortableZip: true,
      installDir: 'D:\\Portable\\PrismX',
      exePath: 'D:\\Portable\\PrismX\\PrismX.exe',
      logPath: 'D:\\Temp\\install.log',
    });
    assert.ok(winZipScript.includes('Expand-Archive'));
    assert.ok(winZipScript.includes('robocopy'));
    // Locked files right after the app exits must be retried, not silently ignored.
    assert.ok(winZipScript.includes('$LASTEXITCODE'), 'portable update must check robocopy exit code');
    assert.ok(winZipScript.includes('robocopy retry'), 'portable update must retry while files are locked');
    assert.ok(winZipScript.includes('$copied'), 'portable update must fail loudly when the copy fails');
    assert.ok(
      winZipScript.includes('did not exit; update aborted'),
      'a still-running app must abort the update instead of copying over locked files',
    );
    // The log has to record the version that actually landed on disk.
    assert.ok(winZipScript.includes('resources\\app\\package.json'));
    assert.ok(winZipScript.includes('Installed version'));
    // The app is restarted whether the copy succeeded or not, so the user is never stranded.
    assert.equal(
      winZipScript.indexOf('Start-Process -FilePath $exePath') > winZipScript.indexOf('} catch {'),
      true,
      'restart must happen after the try/catch, not inside the try',
    );

    // Regression: a detached powershell.exe child never executes its script on Windows, so
    // the updater must be launched through cmd.exe.
    const spawnSpec = buildWindowsUpdaterSpawn('C:\\Users\\me\\AppData\\Local\\Temp\\prismx-update-1.ps1');
    assert.equal(spawnSpec.command, 'cmd.exe');
    assert.ok(spawnSpec.args.includes('powershell.exe'));
    assert.ok(spawnSpec.args.includes('-File'));
    assert.ok(spawnSpec.args.includes('C:\\Users\\me\\AppData\\Local\\Temp\\prismx-update-1.ps1'));
    assert.equal(
      spawnSpec.args[spawnSpec.args.length - 1],
      'C:\\Users\\me\\AppData\\Local\\Temp\\prismx-update-1.ps1',
    );

    const macDmgScript = buildMacUpdateScript({
      pid: 4321,
      assetPath: '/tmp/PrismX-1.5.12-darwin-arm64.dmg',
      targetAppPath: '/Applications/PrismX.app',
      logPath: '/tmp/install.log',
    });
    assert.ok(macDmgScript.includes('hdiutil attach'));
    assert.ok(macDmgScript.includes('ditto'));
    assert.ok(macDmgScript.includes('xattr -cr'));
    assert.ok(macDmgScript.includes('open -n'));

    const linuxScript = buildLinuxUpdateScript({
      pid: 5555,
      assetPath: '/tmp/PrismX-1.5.12-linux-x64.tar.gz',
      installDir: '/opt/PrismX',
      exePath: '/opt/PrismX/prismx',
      logPath: '/tmp/install.log',
    });
    assert.ok(linuxScript.includes('tar -xzf'));
    assert.ok(linuxScript.includes('nohup "$EXE_PATH"'));
  });

  test('AppUpdater verifies SHA-256 checksums, rejects corrupt downloads, and persists auto-update settings', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prismx-updater-test-'));
    try {
      const payloadBytes = Buffer.from('PrismX synthetic installer binary payload v1.5.12');
      const goodSha = cryptoHashSha256(payloadBytes);
      assert.equal(goodSha.length, 64);

      const releaseJson = {
        tag_name: 'v1.5.12',
        html_url: 'https://github.com/zzm1234560621-prog/PrismX/releases/tag/v1.5.12',
        body: 'Release notes for 1.5.12',
        published_at: '2026-12-08T12:00:00Z',
        assets: [
          {
            name: 'PrismX-Setup-1.5.12-x64.exe',
            size: payloadBytes.length,
            browser_download_url: 'https://downloads.example.test/PrismX-Setup-1.5.12-x64.exe',
          },
          {
            name: 'SHA256SUMS.txt',
            size: 120,
            browser_download_url: 'https://downloads.example.test/SHA256SUMS.txt',
          },
        ],
      };

      let serveBadChecksum = false;
      const updater = new AppUpdater({
        currentVersion: '1.5.11',
        userDataDir: tmpDir,
        isPackaged: true,
        execPath: path.join(tmpDir, 'PrismX.exe'),
        platform: 'win32',
        arch: 'x64',
        fetchUrl: async (url) => {
          if (url.includes('releases/latest')) {
            return {
              response: new Response(JSON.stringify(releaseJson), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              }),
              viaProxy: 'Mock Proxy',
            };
          }
          if (url.endsWith('SHA256SUMS.txt')) {
            const digest = serveBadChecksum ? '0'.repeat(64) : goodSha;
            return {
              response: new Response(`${digest}  PrismX-Setup-1.5.12-x64.exe\n`, { status: 200 }),
              viaProxy: 'Mock Proxy',
            };
          }
          return {
            response: new Response(payloadBytes, {
              status: 200,
              headers: { 'content-length': String(payloadBytes.length) },
            }),
            viaProxy: 'Mock Proxy',
          };
        },
      });

      const checked = await updater.checkForUpdates();
      assert.equal(checked.stage, 'available');
      assert.equal(checked.latestVersion, '1.5.12');
      assert.equal(checked.viaProxy, 'Mock Proxy');

      serveBadChecksum = true;
      const badDownload = await updater.downloadUpdate();
      assert.equal(badDownload.stage, 'error');
      assert.ok(badDownload.error?.includes('SHA-256'));

      serveBadChecksum = false;
      const goodDownload = await updater.downloadUpdate();
      assert.equal(goodDownload.stage, 'downloaded');
      assert.ok(goodDownload.downloadedPath && fs.existsSync(goodDownload.downloadedPath));

      // Verify cancelDownload mid-flight returns safely to 'available'.
      const cancellableUpdater = new AppUpdater({
        currentVersion: '1.5.11',
        userDataDir: tmpDir,
        isPackaged: true,
        execPath: path.join(tmpDir, 'PrismX.exe'),
        platform: 'win32',
        arch: 'x64',
        fetchUrl: async (url, init) => {
          if (url.includes('releases/latest')) {
            return {
              response: new Response(JSON.stringify(releaseJson), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              }),
            };
          }
          await new Promise<void>((_, reject) => {
            init.signal?.addEventListener('abort', () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })));
          });
          throw new Error('unreachable');
        },
      });
      await cancellableUpdater.checkForUpdates();
      const pendingDl = cancellableUpdater.downloadUpdate();
      await new Promise((r) => setTimeout(r, 20));
      cancellableUpdater.cancelDownload();
      const afterCancel = await pendingDl;
      assert.equal(afterCancel.stage, 'available');

      const { StateStore } = await import('../src/main/storage/store');
      const storeDir = path.join(tmpDir, 'store');
      fs.mkdirSync(storeDir, { recursive: true });
      const st = new StateStore(storeDir);
      st.load();
      assert.equal(st.getBrowserSettings().autoCheckUpdates, true);
      assert.equal(st.getBrowserSettings().autoDownloadUpdates, false);
      st.setBrowserSettings({ ...st.getBrowserSettings(), autoCheckUpdates: false, autoDownloadUpdates: true });
      st.save();
      const reloaded = new StateStore(storeDir).load();
      assert.equal(reloaded.browserSettings.autoCheckUpdates, false);
      assert.equal(reloaded.browserSettings.autoDownloadUpdates, true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Background TUN tray & window-close shortcuts (v1.5.13)', () => {
  test('matches Shift+Cmd+W, Ctrl+Shift+W and Alt+F4 as close-window across platforms', () => {
    assert.equal(matchShortcutInput({ type: 'keyDown', key: 'w', code: 'KeyW', meta: true, shift: true }, 'darwin'), 'close-window');
    assert.equal(matchShortcutInput({ type: 'keyDown', key: 'w', code: 'KeyW', control: true, shift: true }, 'win32'), 'close-window');
    assert.equal(matchShortcutInput({ type: 'keyDown', key: 'w', code: 'KeyW', control: true, shift: true }, 'linux'), 'close-window');
    assert.equal(matchShortcutInput({ type: 'keyDown', key: 'F4', code: 'F4', alt: true }, 'win32'), 'close-window');
    assert.equal(matchShortcutInput({ type: 'keyDown', key: 'F4', code: 'F4', alt: true }, 'darwin'), null);
    assert.equal(formatShortcutLabel('close-window', 'darwin'), '⇧⌘W');
    assert.equal(formatShortcutLabel('close-window', 'win32'), 'Ctrl+Shift+W');
  });

  test('decideCloseShortcutBehavior and shouldHideLastWindowToBackground handle last-tab, non-browser view & tray hiding', async () => {
    assert.equal(
      decideCloseShortcutBehavior({ action: 'close-window', activeView: 'browser', tabCount: 4 }),
      'close-window',
    );
    assert.equal(
      decideCloseShortcutBehavior({ action: 'close-tab', activeView: 'routing', tabCount: 3 }),
      'close-window',
    );
    assert.equal(
      decideCloseShortcutBehavior({ action: 'close-tab', activeView: 'settings', tabCount: 2 }),
      'close-window',
    );
    assert.equal(
      decideCloseShortcutBehavior({ action: 'close-tab', activeView: 'browser', tabCount: 1 }),
      'close-tab-and-window',
    );
    assert.equal(
      decideCloseShortcutBehavior({ action: 'close-tab', activeView: 'browser', tabCount: 3 }),
      'close-tab',
    );

    assert.equal(
      shouldHideLastWindowToBackground({
        isForceQuitting: false,
        isAutomatedRun: false,
        openWindowCount: 1,
        keepRunningInBackground: true,
        platform: 'win32',
        hasTray: true,
      }),
      true,
    );
    assert.equal(
      shouldHideLastWindowToBackground({
        isForceQuitting: false,
        isAutomatedRun: false,
        openWindowCount: 1,
        keepRunningInBackground: true,
        platform: 'darwin',
        hasTray: false,
      }),
      true,
    );
    assert.equal(
      shouldHideLastWindowToBackground({
        isForceQuitting: true,
        isAutomatedRun: false,
        openWindowCount: 1,
        keepRunningInBackground: true,
        platform: 'win32',
        hasTray: true,
      }),
      false,
    );
    assert.equal(
      shouldHideLastWindowToBackground({
        isForceQuitting: false,
        isAutomatedRun: false,
        openWindowCount: 2,
        keepRunningInBackground: true,
        platform: 'win32',
        hasTray: true,
      }),
      false,
    );
    assert.equal(
      shouldHideLastWindowToBackground({
        isForceQuitting: false,
        isAutomatedRun: false,
        openWindowCount: 1,
        keepRunningInBackground: false,
        platform: 'darwin',
        hasTray: true,
      }),
      false,
    );

    const mono = createTrayIconRgba(32, true);
    const color = createTrayIconRgba(32, false);
    assert.equal(mono.length, 32 * 32 * 4);
    assert.equal(color.length, 32 * 32 * 4);
    let nonZeroAlpha = 0;
    for (let i = 3; i < mono.length; i += 4) {
      if (mono[i] > 0) nonZeroAlpha += 1;
    }
    assert.ok(nonZeroAlpha > 50, 'tray icon glyph must have visible non-zero alpha pixels');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prismx-bg-store-'));
    try {
      const { StateStore } = await import('../src/main/storage/store');
      const st = new StateStore(tmpDir);
      st.load();
      assert.equal(st.getBrowserSettings().keepRunningInBackground, true);
      st.setBrowserSettings({ ...st.getBrowserSettings(), keepRunningInBackground: false });
      st.save();
      assert.equal(new StateStore(tmpDir).load().browserSettings.keepRunningInBackground, false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

function cryptoHashSha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex').toLowerCase();
}

// ---------------------------------------------------------------------------
// Post-review hardening: partition GC, bookmark import/export, session restore,
// encrypted-secret failure handling, Linux Exec= unwrapping, macOS autostart
// ---------------------------------------------------------------------------
describe('Partition GC, bookmarks, session & platform hardening (v1.5.15)', () => {
  test('partitionGc keeps referenced partitions and reclaims stale tab directories', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prismx-gc-'));
    const partitionsRoot = path.join(root, 'Partitions');
    fs.mkdirSync(partitionsRoot, { recursive: true });
    const now = Date.now();
    const day = 86_400_000;

    const make = (name: string, ageDays: number, bytes = 32): string => {
      const dir = path.join(partitionsRoot, name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'Cache'), Buffer.alloc(bytes, 1));
      const stamp = new Date(now - ageDays * day);
      fs.utimesSync(dir, stamp, stamp);
      return dir;
    };

    make('tab-keep-old', 400);
    make('tab-keep-new', 1);
    make('tab-orphan-old', 30);
    make('tab-orphan-new', 1);
    const unrelated = path.join(partitionsRoot, 'not-a-tab');
    fs.mkdirSync(unrelated, { recursive: true });

    const keep = collectKeepPartitions({
      history: [
        {
          id: 'h1',
          title: 'a',
          url: 'https://a.test',
          nodeId: 'direct',
          visitedAt: now,
          partition: 'persist:tab-keep-old',
        },
        {
          id: 'h2',
          title: 'b',
          url: 'https://b.test',
          nodeId: 'direct',
          visitedAt: now,
          partition: 'persist:tab-keep-new',
        },
      ],
      profiles: [],
      sessionPartitions: [],
    });
    assert.equal(partitionDirName('persist:tab-keep-old'), 'tab-keep-old');
    assert.ok(keep.has('tab-keep-old'));

    const plan = planPartitionGc({
      partitionRoot: partitionsRoot,
      keep,
      now,
      graceDays: 7,
      maxAgeDays: 120,
      maxKeep: 20,
    });
    assert.ok(plan.remove.includes('tab-orphan-old'));
    assert.ok(plan.remove.includes('tab-orphan-new') === false, 'fresh orphan keeps its grace period');
    assert.ok(plan.remove.includes('tab-keep-new') === false);
    assert.ok(plan.reclaimBytes > 0);

    const result = applyPartitionGc({
      partitionRoot: partitionsRoot,
      keep,
      now,
      graceDays: 7,
      maxAgeDays: 120,
      maxKeep: 20,
    });
    assert.ok(result.removed >= 1);
    assert.equal(fs.existsSync(path.join(partitionsRoot, 'not-a-tab')), true, 'never touches unrelated dirs');
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('bookmark HTML round-trips through parseBookmarksHtml and skips unsafe schemes', () => {
    const html = serializeBookmarksHtml(
      [
        { title: 'A & B', url: 'https://example.com/a?x=1&y=2' },
        { title: 'Duplicate', url: 'https://example.com/a?x=1&y=2' },
        { title: 'Bad', url: 'javascript:alert(1)' },
      ],
      { folderName: 'Test', now: 1_700_000_000_000 }
    );
    assert.ok(html.includes('NETSCAPE-Bookmark-file-1'));
    const parsed = parseBookmarksHtml(html);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].title, 'A & B');
    assert.equal(parsed[0].url, 'https://example.com/a?x=1&y=2');
    assert.deepEqual(parseBookmarksHtml('javascript:alert(1)'), []);
    assert.equal(parseBookmarksHtml('<a href="https://网.example/路径">中文</a>')[0].title, '中文');
  });

  test('StateStore keeps ciphertext when a stored secret cannot be decrypted', async () => {
    const { StateStore } = await import('../src/main/storage/store');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prismx-secret-'));
    try {
      const codec = {
        encrypt: (value: string) => Buffer.from(value, 'utf8').toString('base64'),
        decrypt: (value: string) => Buffer.from(value, 'base64').toString('utf8'),
      };
      const store = new StateStore(dir, { secretCodec: codec });
      store.load();
      store.setAiSettings({ authToken: 'super-secret-token' });
      assert.ok(fs.readFileSync(path.join(dir, 'state.json'), 'utf8').includes('enc:v1:'));

      // Simulate an OS keychain reset: the same ciphertext can no longer be decrypted.
      const broken: import('../src/main/storage/store').StateSecretCodec = {
        encrypt: codec.encrypt,
        decrypt: () => {
          throw new Error('keychain reset');
        },
      };
      const warnings: string[] = [];
      const reloaded = new StateStore(dir, { secretCodec: broken, onWarn: (m) => warnings.push(m) });
      const state = reloaded.load();
      assert.ok(warnings.some((w) => w.includes('decrypt')));
      assert.ok(
        state.aiSettings.authToken.startsWith('enc:v1:'),
        'undecryptable secret must stay encrypted instead of being wiped'
      );
      // A later persist must not destroy it either.
      reloaded.setBrowserSettings({ uiLanguage: 'en-US' });
      const raw = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
      assert.ok(String(raw.aiSettings.authToken).startsWith('enc:v1:'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('StateStore persists session snapshots, environments and per-site zoom', async () => {
    const { StateStore } = await import('../src/main/storage/store');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prismx-session-'));
    try {
      const store = new StateStore(dir);
      store.load();
      store.setBrowserSettings({
        startupBehavior: 'restore',
        siteZoom: { 'https://github.com': 1.25, 'javascript:alert(1)': 5 },
      });
      const profile = store.setProfiles([
        {
          id: 'prof_abc123',
          name: 'Amazon US 01',
          nodeId: 'country:US',
          partition: 'persist:tab-abc123',
          fingerprintProtection: true,
          fingerprint: { timezone: 'America/Los_Angeles', canvasNoise: false, webrtc: 'proxy-only' },
          createdAt: Date.now(),
        },
      ]);
      assert.equal(profile.length, 1);
      store.setSession(
        {
          tabs: [
            { url: 'https://example.com', title: 'Example', nodeId: 'country:JP', partition: 'persist:tab-abc123' },
            { url: 'javascript:alert(1)', title: 'bad', nodeId: 'direct' },
          ],
          activeIndex: 3,
          savedAt: Date.now(),
        },
        'immediate'
      );

      const reloaded = new StateStore(dir).load();
      assert.equal(reloaded.browserSettings.startupBehavior, 'restore');
      assert.equal(reloaded.browserSettings.siteZoom?.['https://github.com'], 1.25);
      assert.equal(reloaded.browserSettings.siteZoom?.['javascript:alert(1)'], undefined);
      assert.equal(reloaded.profiles[0].fingerprint?.canvasNoise, false);
      assert.equal(reloaded.session?.tabs.length, 1, 'unsafe URLs are dropped');
      assert.equal(reloaded.session?.activeIndex, 0, 'active index is clamped');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Linux desktop entries unwrap env / sh -c launchers', () => {
    const entry = (exec: string) =>
      parseLinuxDesktopEntry(`[Desktop Entry]\nType=Application\nName=App\nExec=${exec}\n`);
    assert.equal(entry('/usr/bin/code %F')?.execRaw, '/usr/bin/code');
    assert.equal(
      entry('env BAMF_DESKTOP_FILE_HINT=/var/lib/x.desktop /usr/bin/code %U')?.execRaw,
      '/usr/bin/code'
    );
    assert.equal(entry('sh -c "/opt/My App/bin/app --flag %U"')?.execRaw, '/opt/My');
  });

  test('macAutoLaunchHiddenSupported flags macOS 13+ login-item limitation', () => {
    assert.equal(macAutoLaunchHiddenSupported('12.7.4', 'darwin'), true);
    assert.equal(macAutoLaunchHiddenSupported('13.6', 'darwin'), false);
    assert.equal(macAutoLaunchHiddenSupported('14.2.1', 'darwin'), false);
    assert.equal(macAutoLaunchHiddenSupported('unparsable', 'darwin'), true);
    assert.equal(macAutoLaunchHiddenSupported('13.6', 'win32'), true);
  });
});

// ---------------------------------------------------------------------------
// Proxy asset layer (v1.5.16): import formats, sticky sessions, materialization
// ---------------------------------------------------------------------------
describe('Proxy asset layer (v1.5.16)', () => {
  const baseAsset = (over: Record<string, unknown> = {}) => ({
    id: 'pa_test01',
    name: 'Test asset',
    protocol: 'socks' as const,
    server: 'gate.example.com',
    port: 8000,
    username: 'user',
    password: 'pass',
    status: 'active' as const,
    createdAt: 1,
    ...over,
  });

  test('parseAssetImport understands the common bulk formats', () => {
    const parsed = parseAssetImport(
      [
        '# comment line',
        '1.2.3.4:1080',
        'gate.example.com:8000:user:pass',
        'user2:pass2@5.6.7.8:3128',
        'socks5://u:p@9.9.9.9:1080#US-LA-01',
        'http://u2:p2@proxy.example.net:8080',
        'ss://YWVzLTEyOC1nY206cGFzcw==@10.0.0.1:8388#SS-Node',
        'not a proxy line',
      ].join('\n'),
      { defaultProtocol: 'socks' },
    );
    assert.equal(parsed.assets.length, 6);
    assert.equal(parsed.errors.length, 1);
    assert.deepEqual(
      { server: parsed.assets[0].server, port: parsed.assets[0].port },
      { server: '1.2.3.4', port: 1080 },
    );
    assert.equal(parsed.assets[1].username, 'user');
    assert.equal(parsed.assets[1].password, 'pass');
    assert.equal(parsed.assets[2].server, '5.6.7.8');
    assert.equal(parsed.assets[2].username, 'user2');
    assert.equal(parsed.assets[3].protocol, 'socks');
    assert.equal(parsed.assets[3].name, 'US-LA-01');
    assert.equal(parsed.assets[4].protocol, 'http');
    assert.equal(parsed.assets[5].protocol, 'shadowsocks');
    assert.ok(parsed.assets[5].rawUri?.startsWith('ss://'));
  });

  test('vendor extract rotation replaces credentials instead of merging them', () => {
    // Credential auth -> IP-whitelist: the old user:pass must disappear, otherwise the
    // materialized outbound keeps authenticating against a proxy that ignores auth.
    const before = baseAsset();
    const afterWhitelist = { ...before, ...buildExtractedAssetPatch({
      name: 'fresh',
      protocol: 'socks' as const,
      server: '2.2.2.2',
      port: 9090,
    }) };
    assert.equal(afterWhitelist.server, '2.2.2.2');
    assert.equal(afterWhitelist.port, 9090);
    assert.equal(afterWhitelist.username, undefined);
    assert.equal(afterWhitelist.password, undefined);
    assert.ok(!JSON.stringify(afterWhitelist).includes('"username"'));
    assert.ok(!JSON.stringify(afterWhitelist).includes('"password"'));

    // Credential auth -> credential auth: the new credentials win.
    const afterCreds = { ...before, ...buildExtractedAssetPatch({
      name: 'fresh',
      protocol: 'socks' as const,
      server: '3.3.3.3',
      port: 1080,
      username: 'new-user',
      password: 'new-pass',
    }) };
    assert.equal(afterCreds.username, 'new-user');
    assert.equal(afterCreds.password, 'new-pass');

    // rawUri assets keep the raw URI and drop the stale socks credentials.
    const afterUri = { ...before, ...buildExtractedAssetPatch({
      name: 'fresh',
      protocol: 'shadowsocks' as const,
      server: '4.4.4.4',
      port: 8388,
      rawUri: 'ss://YWVzLTEyOC1nY206cGFzcw==@4.4.4.4:8388',
    }) };
    assert.equal(afterUri.rawUri, 'ss://YWVzLTEyOC1nY206cGFzcw==@4.4.4.4:8388');
    assert.equal(afterUri.username, undefined);
    assert.equal(materializeAssetNode(afterWhitelist as never, 21002)?.localPort, 21002);
  });

  test('sticky session templates rotate only the {sid} placeholder', () => {    const session = applyAssetSession({
      username: 'user-session-{sid}',
      password: 'pass-{SID}',
      sessionTemplate: 'user-session-{sid}',
      sessionId: 'abcd',
    });
    assert.equal(session.username, 'user-session-abcd');
    assert.equal(session.password, 'pass-abcd');
    assert.equal(makeAssetSessionId(1).length, 4);
    assert.notEqual(makeAssetSessionId(1), makeAssetSessionId(2));
  });

  test('materializeAssetNode builds socks/http outbounds and respects status', () => {
    const socks = materializeAssetNode(baseAsset() as never, 21001);
    assert.ok(socks);
    assert.equal(socks.id, 'asset_pa_test01');
    assert.equal(socks.singboxOutbound.type, 'socks');
    assert.equal(socks.singboxOutbound.server, 'gate.example.com');
    assert.equal(socks.singboxOutbound.username, 'user');

    const http = materializeAssetNode(baseAsset({ protocol: 'http' }) as never, 21002);
    assert.equal(http?.singboxOutbound.type, 'http');

    assert.equal(materializeAssetNode(baseAsset({ status: 'paused' }) as never, 21003), null);
    assert.equal(
      materializeAssetNode(baseAsset({ expiresAt: Date.now() - 1000 }) as never, 21004),
      null,
    );
    assert.equal(isAssetUsable(baseAsset({ status: 'dead' }) as never), false);
  });

  test('buildAssetNodes allocates collision-free loopback ports and strips cleanly', () => {
    const existingNodes = [
      {
        id: 'node_a',
        name: 'A',
        protocol: 'socks' as const,
        server: '127.0.0.1',
        port: 1080,
        singboxOutbound: { type: 'socks' },
        localPort: 21001,
        createdAt: 1,
      },
    ];
    const assets = [
      baseAsset({ id: 'pa_one', localPort: undefined }),
      baseAsset({ id: 'pa_two', server: 'gate2.example.com', localPort: undefined }),
      baseAsset({ id: 'pa_paused', status: 'paused' }),
    ] as never[];
    const built = buildAssetNodes(assets, existingNodes as never[]);
    assert.equal(built.nodes.length, 2);
    assert.equal(built.portAssignments.length, 2);
    const ports = built.nodes.map((node) => node.localPort);
    assert.equal(new Set(ports).size, 2);
    assert.ok(!ports.includes(21001));
    assert.ok(ports.every((port) => port >= 1024 && port <= 65535));

    const merged = [...existingNodes, ...built.nodes] as never[];
    assert.equal(stripAssetNodes(merged).length, 1);
    assert.equal(isAssetNodeId('asset_pa_one'), true);
    assert.equal(isAssetNodeId('node_a'), false);
    assert.equal(assetRuntimeNodeId('pa_one'), 'asset_pa_one');
    assert.equal(assetIdFromRuntimeNodeId('asset_pa_one'), 'pa_one');
    assert.equal(assetIdFromRuntimeNodeId('node_a'), null);
  });

  test('StateStore persists proxy assets and drops malformed entries', async () => {
    const { StateStore } = await import('../src/main/storage/store');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prismx-assets-'));
    try {
      const store = new StateStore(dir);
      store.load();
      store.setProxyAssets([
        baseAsset({
          sessionTemplate: 'user-session-{sid}',
          sessionId: 'a1b2',
          region: 'us',
          maxConcurrency: 8,
          health: { latencyMs: 120, exitIp: '1.2.3.4' },
        }) as never,
        { id: 'bad', name: 'broken', protocol: 'socks', server: '', port: 0, status: 'active', createdAt: 1 } as never,
      ]);
      const reloaded = new StateStore(dir).load();
      assert.equal(reloaded.proxyAssets.length, 1);
      assert.equal(reloaded.proxyAssets[0].region, 'US');
      assert.equal(reloaded.proxyAssets[0].maxConcurrency, 8);
      assert.equal(reloaded.proxyAssets[0].health?.latencyMs, 120);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Proxy asset secrets at rest (v1.5.16)', () => {
  test('asset passwords are encrypted in state.json and decrypted on load', async () => {
    const { StateStore } = await import('../src/main/storage/store');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prismx-asset-secret-'));
    const codec = {
      encrypt: (value: string) => `E:${Buffer.from(value, 'utf8').toString('base64')}`,
      decrypt: (value: string) => Buffer.from(value.slice(2), 'base64').toString('utf8'),
    };
    try {
      const store = new StateStore(dir, { secretCodec: codec });
      store.load();
      store.setProxyAssets([
        {
          id: 'pa_secret',
          name: 'Secret asset',
          protocol: 'socks',
          server: 'gate.example.com',
          port: 8000,
          username: 'user',
          password: 'super-secret',
          status: 'active',
          createdAt: 1,
        } as never,
      ]);
      const raw = fs.readFileSync(path.join(dir, 'state.json'), 'utf8');
      assert.ok(raw.includes('enc:v1:'), 'asset password must be encrypted');
      assert.ok(!raw.includes('super-secret'), 'plaintext password must not be on disk');

      const reloaded = new StateStore(dir, { secretCodec: codec }).load();
      assert.equal(reloaded.proxyAssets[0].password, 'super-secret');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Proxy asset auto-rotation & audit (v1.5.17)', () => {
  test('scheduled and failure-driven rotation decisions', () => {
    const now = Date.now();
    const base = {
      id: 'pa_rot',
      name: 'rot',
      protocol: 'socks' as const,
      server: 'gate.example.com',
      port: 8000,
      status: 'active' as const,
      createdAt: now - 3_600_000,
      sessionTemplate: 'user-session-{sid}',
      sessionId: 'aaaa',
      stickyMinutes: 10,
    };
    assert.equal(isAssetRotationDue(base as never, now), true);
    assert.equal(isAssetRotationDue({ ...base, lastRotatedAt: now - 60_000 } as never, now), false);
    assert.equal(isAssetRotationDue({ ...base, autoRotate: false } as never, now), false);
    assert.equal(
      isAssetRotationDue({ ...base, sessionTemplate: undefined } as never, now),
      false,
      'assets without template/extract URL cannot rotate',
    );
    assert.equal(selectAssetsDueForRotation([base as never], now).length, 1);

    const failing = {
      ...base,
      lastRotatedAt: now - 10 * 60_000,
      health: { consecutiveFailures: 3 },
    };
    assert.equal(shouldRotateAfterFailures(failing as never, now), true);
    assert.equal(
      shouldRotateAfterFailures({ ...failing, rotateOnFailure: false } as never, now),
      false,
    );
    assert.equal(
      shouldRotateAfterFailures(
        { ...failing, health: { consecutiveFailures: 2 } } as never,
        now,
      ),
      false,
    );
    assert.equal(
      shouldRotateAfterFailures({ ...failing, lastRotatedAt: now - 30_000 } as never, now),
      false,
      'cooldown prevents rotation storms',
    );
  });

  test('StateStore keeps a newest-first audit trail and clears it', async () => {
    const { StateStore } = await import('../src/main/storage/store');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prismx-audit-'));
    try {
      const store = new StateStore(dir);
      store.load();
      store.appendAssetAudit({
        at: Date.now() - 2000,
        assetId: 'pa_a',
        assetName: 'A',
        action: 'create',
        ok: true,
      });
      store.appendAssetAudit({
        at: Date.now(),
        assetId: 'pa_a',
        assetName: 'A',
        action: 'rotate',
        ok: false,
        detail: 'vendor 502',
        profileName: 'Amazon-US-01',
      });
      store.flush();
      const reopened = new StateStore(dir);
      const state = reopened.load();
      assert.equal(state.assetAudit.length, 2);
      assert.equal(state.assetAudit[0].action, 'rotate');
      assert.equal(state.assetAudit[0].ok, false);
      assert.equal(state.assetAudit[0].profileName, 'Amazon-US-01');
      assert.equal(state.assetAudit[1].action, 'create');
      reopened.clearAssetAudit();
      assert.equal(new StateStore(dir).load().assetAudit.length, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Wake-from-sleep network readiness
//
// The resume recovery used to treat "the adapter has a non-169.254 IPv4" as
// "the network is back". Modern Standby hands the stale lease back first, so it
// restarted the core against a dead link. These helpers ask the real default
// gateway instead; the parsers are pure so they can be pinned down here.
// ---------------------------------------------------------------------------

describe('wake-from-sleep network readiness', () => {
  test('parses Windows default gateways from the Active Routes table only', () => {
    const sample = [
      '===========================================================================',
      'Interface List',
      '  9...d0 65 78 81 a3 b8 ......Realtek PCIe GbE Family Controller',
      '===========================================================================',
      '',
      'IPv4 Route Table',
      '===========================================================================',
      'Active Routes:',
      'Network Destination        Netmask          Gateway       Interface  Metric',
      '          0.0.0.0          0.0.0.0     192.168.1.1    192.168.1.100     35',
      '          0.0.0.0          0.0.0.0         On-link       127.0.0.1    331',
      '        127.0.0.0        255.0.0.0         On-link       127.0.0.1    331',
      '          0.0.0.0          0.0.0.0     100.101.1.2    100.101.1.3  10034',
      '          0.0.0.0          0.0.0.0     169.254.10.5   169.254.10.6    999',
      '          0.0.0.0          0.0.0.0     192.168.1.1    192.168.1.100     40',
      '===========================================================================',
      'Persistent Routes:',
      '  None',
    ].join('\r\n');
    // On-link rows, the Tailscale CGNAT gateway and the APIPA gateway are not
    // real uplinks; the duplicate 192.168.1.1 row is folded.
    assert.deepEqual(parseWindowsDefaultGateways(sample), ['192.168.1.1']);
  });

  test('parses Windows "Default Gateway" summaries and ignores empty/IPv6 placeholders', () => {
    const sample = [
      '   Physical Address. . . . . . . . . : D0-65-78-81-A3-B8',
      '   Default Gateway . . . . . . . . . : 10.0.0.1',
      '',
      '   Default Gateway . . . . . . . . . :',
      '   Default Gateway . . . . . . . . . : fe80::1%12',
    ].join('\r\n');
    assert.deepEqual(parseWindowsDefaultGateways(sample), ['10.0.0.1']);
  });

  test('parses Linux default routes and skips FakeIP/overlay gateways', () => {
    const sample = [
      'default via 192.168.1.1 dev wlan0 proto dhcp src 192.168.1.100 metric 600',
      'default via 198.18.0.1 dev utun3 metric 50',
      '0.0.0.0/0 via 10.0.0.1 dev eth0 metric 100',
      'default dev ppp0 scope link',
    ].join('\n');
    assert.deepEqual(parseLinuxDefaultGateways(sample), ['192.168.1.1', '10.0.0.1']);
  });

  test('parses the macOS default gateway', () => {
    const sample = [
      '   route to: default',
      'destination: default',
      '       mask: default',
      '    gateway: 172.20.10.1',
      '  interface: en0',
      '      flags: <UP,GATEWAY,DONE,STATIC,PRCLONING>',
    ].join('\n');
    assert.equal(parseMacDefaultGateway(sample), '172.20.10.1');
    assert.equal(parseMacDefaultGateway('gateway: 100.64.0.1'), null);
    assert.equal(parseMacDefaultGateway('no gateway here'), null);
  });

  test('isProbeableGateway rejects addresses that are never a real uplink', () => {
    for (const address of ['192.168.1.1', '10.0.0.1', '172.20.10.1', '8.8.8.8']) {
      assert.equal(isProbeableGateway(address), true, `${address} is a real gateway`);
    }
    for (const address of [
      '0.0.0.0',
      '127.0.0.1',
      '169.254.10.5',
      '100.64.0.1',
      '100.127.255.254',
      '198.18.0.1',
      '198.19.255.1',
      '172.19.0.1',
      '172.19.0.2',
      '172.19.0.3',
      'not-an-ip',
      '999.1.1.1',
    ]) {
      assert.equal(isProbeableGateway(address), false, `${address} must not be probed`);
    }
    // PrismX's own TUN subnet, whose gateway always answers while TUN is up.
    assert.equal(isTunSubnetAddress('172.19.0.2'), true);
    assert.equal(isTunSubnetAddress('172.19.0.9'), false);
  });

  test('selectProbeGateways prefers the gateway on the local L2 segment', () => {
    const addresses = [
      { name: 'Ethernet', address: '192.168.151.128', netmask: '255.255.255.0' },
    ];
    // A corporate SD-WAN hop and the TUN address must not outvote the real LAN
    // gateway: pinging them can succeed while the LAN link is dead.
    assert.deepEqual(
      selectProbeGateways(['192.168.151.1', '25.255.255.254', '172.19.0.2'], addresses),
      ['192.168.151.1']
    );
    // Nothing on-link (VPN-only uplink, odd netmask): keep the list rather than
    // declaring the network down.
    assert.deepEqual(selectProbeGateways(['10.8.0.1', '10.9.0.1'], addresses), [
      '10.8.0.1',
      '10.9.0.1',
    ]);
  });

  test('isVirtualInterfaceName flags tunnels but keeps VMware/VirtualBox uplinks', () => {
    for (const name of [
      'PrismXTUN',
      'prismx0',
      'utun3',
      'Tailscale',
      'wintun0',
      'docker0',
      'lo',
      'Loopback Pseudo-Interface 1',
    ]) {
      assert.equal(isVirtualInterfaceName(name), true, `${name} is virtual`);
    }
    for (const name of [
      'Ethernet',
      'Wi-Fi',
      'en0',
      'eth0',
      'VMware Network Adapter VMnet8',
      'Realtek PCIe GbE Family Controller',
    ]) {
      assert.equal(isVirtualInterfaceName(name), false, `${name} must count as an uplink`);
    }
  });

  test('StateStore remembers the TUN switch and defaults both new toggles on', async () => {
    const { StateStore } = await import('../src/main/storage/store');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prismx-tun-switches-'));
    try {
      const store = new StateStore(dir);
      store.load();
      assert.equal(store.getTunSettings().restoreOnLaunch, true);
      assert.equal(store.getTunSettings().adoptProxyPorts, true);

      store.setTunSettings({ restoreOnLaunch: false, adoptProxyPorts: false, enabled: true });
      const reloaded = new StateStore(dir);
      reloaded.load();
      const tun = reloaded.getTunSettings();
      assert.equal(tun.restoreOnLaunch, false);
      assert.equal(tun.adoptProxyPorts, false);
      assert.equal(tun.enabled, true, 'enabled must be remembered so the next launch restores it');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('StateStore backfills the new toggles for state files written before them', async () => {
    const { StateStore } = await import('../src/main/storage/store');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prismx-tun-legacy-'));
    try {
      fs.writeFileSync(
        path.join(dir, 'state.json'),
        JSON.stringify({ tunSettings: { enabled: true, defaultOutbound: 'direct' } }),
        'utf8',
      );
      const store = new StateStore(dir);
      store.load();
      const tun = store.getTunSettings();
      assert.equal(tun.enabled, true, 'legacy enabled survives');
      assert.equal(tun.restoreOnLaunch, true, 'missing restoreOnLaunch defaults to on');
      assert.equal(tun.adoptProxyPorts, true, 'missing adoptProxyPorts defaults to on');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('TUN restore on launch', () => {
  test('restores only a state the user actually left on', () => {
    const base = { enabled: true, tunRunning: false, nodeCount: 3 };
    assert.equal(decideTunRestoreOnLaunch(base), 'restore');
    assert.equal(
      decideTunRestoreOnLaunch({ ...base, restoreOnLaunch: true }),
      'restore',
      'an untouched switch keeps the feature on'
    );
    assert.equal(
      decideTunRestoreOnLaunch({ ...base, enabled: false }),
      'never-enabled',
      'never invent a tunnel the user did not leave on'
    );
    assert.equal(
      decideTunRestoreOnLaunch({ ...base, restoreOnLaunch: false }),
      'disabled-by-setting',
      'the explicit opt-out wins'
    );
    assert.equal(
      decideTunRestoreOnLaunch({ ...base, tunRunning: true }),
      'already-running',
      'never start a second core on a live tunnel'
    );
    assert.equal(
      decideTunRestoreOnLaunch({ ...base, nodeCount: 0 }),
      'no-nodes',
      'nothing to route without a node'
    );
  });
});
// ---------------------------------------------------------------------------
// TUN reload coalescing (v1.6.2)
// ---------------------------------------------------------------------------

describe('TUN reload coalescing (v1.6.2)', () => {
  type ReloadOptions = { adoptCandidatePorts?: number[]; force?: boolean };
  type ReloadUnlocked = (
    nodes: ProxyNode[],
    rules: AppRouteRule[],
    tunSettings: TunSettings,
    options?: ReloadOptions,
  ) => Promise<CoreStatus>;

  const TUN: TunSettings = { enabled: true, defaultOutbound: 'direct', strictRoute: false };

  /** Lets queued microtasks (the manager's promise chain) run. */
  function settle(): Promise<void> {
    return new Promise<void>((resolve) => setImmediate(resolve));
  }

  /**
   * Replaces the private restart with a gate the test opens by hand, so we can
   * count how many restarts the manager *really* asks for and whether two of
   * them ever overlap.
   */
  function instrument(manager: SingboxManager) {
    const calls: ReloadOptions[] = [];
    let running = 0;
    let peak = 0;
    let openGate: (() => void) | null = null;

    const target = manager as unknown as { reloadTunUnlocked: ReloadUnlocked };
    target.reloadTunUnlocked = async (_nodes, _rules, _tunSettings, options) => {
      calls.push(options ?? {});
      running += 1;
      peak = Math.max(peak, running);
      await new Promise<void>((resolve) => {
        openGate = resolve;
      });
      running -= 1;
      return manager.getStatus();
    };

    return {
      calls,
      get peak(): number {
        return peak;
      },
      /** Release whatever restart is currently gated, if any. */
      open(): void {
        const gate = openGate;
        openGate = null;
        if (gate) gate();
      },
      /**
       * Opens gates until the promise chain is drained. A coalescing manager
       * needs one gate; a manager that queues a restart per caller needs one
       * per queued call, which is exactly the behaviour under test.
       */
      async drain(times = 8): Promise<void> {
        for (let i = 0; i < times; i += 1) {
          this.open();
          await settle();
        }
      },
    };
  }

  test('a burst of reload requests restarts the core exactly once', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prismx-reload-burst-'));
    try {
      const manager = new SingboxManager({
        userDataDir: dir,
        singboxPath: process.execPath,
        scriptsDir: dir,
      });
      const probe = instrument(manager);

      const pending = [
        manager.reloadTun([], [], TUN, { force: true }),
        manager.reloadTun([], [], TUN, { force: true }),
        manager.reloadTun([], [], TUN, { force: true }),
      ];
      await settle();
      assert.equal(probe.peak, 1, 'restarts must never overlap');
      assert.equal(probe.calls.length, 1, 'only one restart has begun so far');

      await probe.drain();
      const results = await Promise.all(pending);

      assert.equal(results.length, 3, 'every caller still gets a status back');
      assert.equal(
        probe.calls.length,
        1,
        'three reloads queued at once must collapse into a single core restart',
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a request that arrives mid-restart queues exactly one trailing restart', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prismx-reload-trailing-'));
    try {
      const manager = new SingboxManager({
        userDataDir: dir,
        singboxPath: process.execPath,
        scriptsDir: dir,
      });
      const probe = instrument(manager);

      const first = manager.reloadTun([], [], TUN, { force: true });
      await settle();
      assert.equal(probe.calls.length, 1);

      // Both of these land while the first restart is still in flight.
      const second = manager.reloadTun([], [], TUN, { force: true });
      const third = manager.reloadTun([], [], TUN, { force: true });
      await settle();
      assert.equal(probe.calls.length, 1, 'the trailing restart has not started yet');

      await probe.drain();
      await Promise.all([first, second, third]);

      assert.equal(
        probe.calls.length,
        2,
        'two mid-flight callers share a single trailing restart',
      );
      assert.equal(probe.peak, 1, 'restarts never overlap');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// State file safety net
// ---------------------------------------------------------------------------

describe('StateStore never silently destroys an unreadable state file', () => {
  test('quarantines a state file that fails to parse instead of overwriting it', async () => {
    const { StateStore } = await import('../src/main/storage/store');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prismx-state-corrupt-'));
    try {
      const statePath = path.join(dir, 'state.json');
      const corrupted = '{"nodes":[{"id":"node_keepme"';
      fs.writeFileSync(statePath, corrupted, 'utf8');

      const store = new StateStore(dir);
      store.load();
      assert.equal(store.getNodes().length, 0, 'unreadable state falls back to defaults');

      const quarantined = fs.readdirSync(dir).filter((name) => name.startsWith('state.json.corrupt-'));
      assert.equal(quarantined.length, 1, 'the unreadable file must be preserved');
      assert.equal(fs.readFileSync(path.join(dir, quarantined[0]), 'utf8'), corrupted);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('loads a UTF-8 BOM-prefixed state file cleanly without quarantining it', async () => {
    const { StateStore } = await import('../src/main/storage/store');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prismx-state-bom-'));
    try {
      const statePath = path.join(dir, 'state.json');
      // Windows PowerShell 5.1 `Set-Content -Encoding UTF8` prepends a UTF-8 BOM.
      const withBom = `\uFEFF${JSON.stringify({ browserSettings: { searchEngine: 'duckduckgo' } })}`;
      fs.writeFileSync(statePath, withBom, 'utf8');

      const store = new StateStore(dir);
      store.load();
      assert.equal(store.getBrowserSettings().searchEngine, 'duckduckgo');
      const quarantined = fs.readdirSync(dir).filter((name) => name.startsWith('state.json.corrupt-'));
      assert.equal(quarantined.length, 0, 'BOM-prefixed valid JSON must not be quarantined');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('keeps one previous generation as state.json.bak on every write', async () => {
    const { StateStore } = await import('../src/main/storage/store');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prismx-state-backup-'));
    try {
      const store = new StateStore(dir);
      store.load();
      store.setBrowserSettings({ searchEngine: 'google' }, true);
      store.setBrowserSettings({ searchEngine: 'baidu' }, true);

      const backupPath = path.join(dir, 'state.json.bak');
      assert.equal(fs.existsSync(backupPath), true);
      const backup = JSON.parse(fs.readFileSync(backupPath, 'utf8')) as {
        browserSettings?: { searchEngine?: string };
      };
      assert.equal(
        backup.browserSettings?.searchEngine,
        'google',
        'the backup holds the state from before the latest write',
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
  test('TUN MTU defaults to the real path MTU and is configurable', async () => {
    const { StateStore } = await import('../src/main/storage/store');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prismx-tun-mtu-'));
    try {
      const store = new StateStore(dir);
      store.load();
      // 9000 is sing-box's textbook value but cost ~5x throughput on Windows +
      // gVisor in the field; the platform default is the real path MTU.
      assert.equal(store.getTunSettings().mtu, process.platform === 'win32' ? 1500 : 9000);

      store.setTunSettings({ mtu: 1420 });
      const reloaded = new StateStore(dir);
      reloaded.load();
      assert.equal(reloaded.getTunSettings().mtu, 1420);

      // Out-of-range values are clamped back to the platform default.
      store.setTunSettings({ mtu: 100 });
      assert.equal(store.getTunSettings().mtu, process.platform === 'win32' ? 1500 : 9000);

      const [node] = parseClean(vlessRealityUri());
      const cfg = buildTunConfig(
        [node],
        [],
        { enabled: true, defaultOutbound: 'direct', strictRoute: false, ipv4OnlyDns: true, mtu: 1420 },
        'win32',
      );
      const tunInbound = cfg.inbounds.find((i) => i.type === 'tun');
      assert.equal(tunInbound?.mtu, 1420, 'the configured MTU must reach the generated config');

      // Changing MTU in the UI while TUN is running must trigger a reload.
      const routerSource = fs.readFileSync(
        path.join(process.cwd(), 'src', 'main', 'ipc', 'router.ts'),
        'utf8',
      );
      const keysMatch = routerSource.match(/const TUN_CONFIG_KEYS = \[([\s\S]*?)\]/);
      assert.ok(keysMatch, 'TUN_CONFIG_KEYS declaration must exist in router.ts');
      assert.match(keysMatch[1], /'mtu'/, 'TUN_CONFIG_KEYS must include mtu so live changes reload TUN');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('ipv4OnlyDns rejects direct IPv6 even when host reports a global IPv6 address', () => {
    const [vless] = parseClean(vlessRealityUri());
    const rules: AppRouteRule[] = [
      {
        id: 'r-wechat',
        enabled: true,
        label: 'WeChat direct',
        matchType: 'process_name',
        matchValue: 'Weixin.exe',
        targetNodeId: 'direct',
      },
      {
        id: 'r-chrome',
        enabled: true,
        label: 'Chrome via node',
        matchType: 'process_name',
        matchValue: 'chrome.exe',
        targetNodeId: vless.id,
      },
    ];
    const cfg = buildTunConfig(
      [vless],
      rules,
      { enabled: true, defaultOutbound: 'direct', strictRoute: false, ipv4OnlyDns: true },
      'win32',
      { hostIpv6Available: true },
    );
    const rejects = cfg.route.rules.filter(
      (rule) => rule['ip_version'] === 6 && rule['action'] === 'reject',
    );
    const namesOf = (rule: Record<string, unknown>): string[] => {
      const raw = rule['process_name'];
      if (Array.isArray(raw)) return raw.filter((v): v is string => typeof v === 'string');
      return typeof raw === 'string' ? [raw] : [];
    };
    assert.ok(
      rejects.some((rule) => namesOf(rule as Record<string, unknown>).includes('Weixin.exe')),
      'direct-routed WeChat must get an IPv6 reject rule when ipv4OnlyDns is on',
    );
    assert.ok(
      !rejects.some((rule) => namesOf(rule as Record<string, unknown>).includes('chrome.exe')),
      'proxy-routed Chrome must keep IPv6 intact',
    );
    assertCheckOk(runSingboxCheck(cfg, 'tun-ipv4only-ipv6-reject'), 'TUN config with ipv4OnlyDns IPv6 reject');
  });

  test('resolves domestic CN/WeChat domains via local-dns before catch-all FakeIP even when bypassCn is off', () => {
    const [vless] = parseClean(vlessRealityUri());
    const rules: AppRouteRule[] = [
      {
        id: 'r-chrome',
        enabled: true,
        label: 'Chrome via node',
        matchType: 'process_name',
        matchValue: 'chrome.exe',
        targetNodeId: vless.id,
      },
      {
        id: 'r-wechat',
        enabled: true,
        label: 'WeChat direct',
        matchType: 'process_name',
        matchValue: 'Weixin.exe',
        targetNodeId: 'direct',
      },
    ];
    const cfg = buildTunConfig(
      [vless],
      rules,
      { enabled: true, defaultOutbound: 'direct', strictRoute: false, bypassCn: false, ipv4OnlyDns: true },
      'win32',
    );
    const dnsRules = cfg.dns.rules ?? [];
    const cnLocalIdx = dnsRules.findIndex(
      (r) =>
        r.server === 'local-dns' &&
        Array.isArray(r.domain_suffix) &&
        (r.domain_suffix as string[]).includes('qpic.cn') &&
        (r.domain_suffix as string[]).includes('qlogo.cn'),
    );
    const catchAllFakeipIdx = dnsRules.findIndex(
      (r) =>
        r.server === 'fakeip-dns' &&
        !r.process_name &&
        !r.process_path &&
        !r.process_path_regex,
    );
    assert.ok(cnLocalIdx >= 0, 'domestic CN/WeChat domains must have a local-dns rule when defaultOutbound is direct');
    assert.ok(
      (dnsRules[cnLocalIdx].domain_suffix as string[]).includes('weixin.com'),
      'WeChat root domain weixin.com must be resolved via local-dns instead of falling into FakeIP',
    );
    for (const suffix of ['cdntips.com', 'tlivecdn.com', 'smtcdns.com', 'smtcdns.net', 'ovscdns.com', 'tencent-cloud.com', 'tencentcs.com', 'wxcloudrun.com', 'qcloud.la']) {
      assert.ok(
        (dnsRules[cnLocalIdx].domain_suffix as string[]).includes(suffix),
        `CN local-dns suffix list must include ${suffix} for WeChat Channels / Tencent CDN`,
      );
    }
    assert.ok(
      catchAllFakeipIdx > cnLocalIdx,
      'domestic CN/WeChat local-dns rule must come before the catch-all fakeip-dns rule',
    );
    assertCheckOk(runSingboxCheck(cfg, 'tun-cn-local-dns-no-fakeip'), 'TUN config with CN local-dns before FakeIP');

    // Also when `defaultOutbound` is a proxy node (not direct), `localDnsForCn` must
    // still keep domestic/WeChat `svchost.exe` DNS lookups on `local-dns` before FakeIP,
    // and WeChat 4.x companions (`WeixinExt.exe` / `WeixinUpdate.exe`) must stay direct.
    const proxyDefaultCfg = buildTunConfig(
      [vless],
      rules,
      { enabled: true, defaultOutbound: vless.id, strictRoute: true, bypassCn: false, ipv4OnlyDns: true },
      'win32',
    );
    const proxyDnsRules = proxyDefaultCfg.dns.rules ?? [];
    const proxyCnLocalIdx = proxyDnsRules.findIndex(
      (r) =>
        r.server === 'local-dns' &&
        Array.isArray(r.domain_suffix) &&
        (r.domain_suffix as string[]).includes('qpic.cn') &&
        (r.domain_suffix as string[]).includes('tlivecdn.com'),
    );
    const proxyCatchAllFakeipIdx = proxyDnsRules.findIndex(
      (r) =>
        r.server === 'fakeip-dns' &&
        !r.process_name &&
        !r.process_path &&
        !r.process_path_regex,
    );
    assert.ok(
      proxyCnLocalIdx >= 0,
      'localDnsForCn must still emit CN/WeChat local-dns rule when defaultOutbound is a proxy',
    );
    assert.ok(
      proxyCatchAllFakeipIdx > proxyCnLocalIdx,
      'CN local-dns rule must precede catch-all fakeip-dns even under proxy defaultOutbound',
    );
    const wechatDirectRule = proxyDefaultCfg.route.rules.find(
      (r) =>
        r.outbound === 'direct' &&
        Array.isArray(r.process_name) &&
        (r.process_name as string[]).includes('Weixin.exe'),
    );
    assert.ok(wechatDirectRule, 'Weixin.exe direct route rule must be emitted');
    assert.ok(
      (wechatDirectRule.process_name as string[]).includes('WeixinExt.exe'),
      'Weixin.exe companions must include WeChat 4.x WeixinExt.exe',
    );
    assert.ok(
      (wechatDirectRule.process_name as string[]).includes('WeixinUpdate.exe'),
      'Weixin.exe companions must include WeChat 4.x WeixinUpdate.exe',
    );
    assert.ok(
      matchRuleToProcess(
        rules[1],
        'C:\\Program Files\\Tencent\\Weixin\\4.1.10.27\\WeixinExt.exe',
        'WeixinExt.exe',
      ),
      'matchRuleToProcess must match WeChat 4.x WeixinExt.exe against Weixin.exe rule',
    );
    assertCheckOk(
      runSingboxCheck(proxyDefaultCfg, 'tun-cn-local-dns-proxy-default'),
      'TUN config with proxy defaultOutbound + localDnsForCn',
    );

    // Users can explicitly turn off `localDnsForCn` to restore pure FakeIP behavior.
    const disabledCfg = buildTunConfig(
      [vless],
      rules,
      {
        enabled: true,
        defaultOutbound: vless.id,
        strictRoute: false,
        bypassCn: false,
        localDnsForCn: false,
        ipv4OnlyDns: true,
      },
      'win32',
    );
    const disabledCnLocal = (disabledCfg.dns.rules ?? []).some(
      (r) =>
        r.server === 'local-dns' &&
        Array.isArray(r.domain_suffix) &&
        (r.domain_suffix as string[]).includes('qpic.cn'),
    );
    assert.equal(disabledCnLocal, false, 'localDnsForCn: false must omit the CN local-dns rule');

    const routerSource = fs.readFileSync(
      path.join(process.cwd(), 'src', 'main', 'ipc', 'router.ts'),
      'utf8',
    );
    const keysMatch = routerSource.match(/const TUN_CONFIG_KEYS = \[([\s\S]*?)\]/);
    assert.ok(keysMatch, 'TUN_CONFIG_KEYS declaration must exist in router.ts');
    assert.match(keysMatch[1], /'localDnsForCn'/, 'TUN_CONFIG_KEYS must include localDnsForCn');
  });

test('TUN dnsMode real-ip disables FakeIP, resolves CN locally, falls back to proxy DoH, and persists', async () => {
  const [vless] = parseClean(vlessRealityUri());
  const rules: AppRouteRule[] = [
    {
      id: 'r-chrome',
      enabled: true,
      label: 'Chrome via node',
      matchType: 'process_name',
      matchValue: 'chrome.exe',
      targetNodeId: vless.id,
    },
    {
      id: 'r-wechat',
      enabled: true,
      label: 'WeChat direct',
      matchType: 'process_name',
      matchValue: 'Weixin.exe',
      targetNodeId: 'direct',
    },
  ];
  const cfg = buildTunConfig(
    [vless],
    rules,
    {
      enabled: true,
      defaultOutbound: 'direct',
      strictRoute: false,
      dnsMode: 'real-ip',
      bypassCn: false,
      localDnsForCn: true,
      ipv4OnlyDns: true,
    },
    'win32',
  );

  // No FakeIP server at all, and no DNS rule that still points at one.
  assert.equal(
    cfg.dns.servers.some((server) => server.tag === FAKEIP_DNS_TAG),
    false,
    'real-ip mode must not emit the fakeip-dns server',
  );
  assert.equal(
    (cfg.dns.rules ?? []).some((rule) => rule.server === FAKEIP_DNS_TAG),
    false,
    'real-ip mode must not emit any fakeip-dns DNS rule',
  );

  // Domestic CN domains (incl. WeChat image CDNs) still resolve via local DNS.
  const cnLocalRule = (cfg.dns.rules ?? []).find(
    (rule) =>
      rule.server === LOCAL_DNS_TAG &&
      Array.isArray(rule.domain_suffix) &&
      (rule.domain_suffix as string[]).includes('qpic.cn'),
  );
  assert.ok(cnLocalRule, 'CN domains including qpic.cn must resolve via local-dns in real-ip mode');

  // In real-ip + defaultOutbound === 'direct', known overseas/DNS-poisoned
  // domains resolve via proxy DoH (`dns-*`), while unknown domestic CDNs/PCDNs
  // queried by svchost.exe fall through to `dns.final = local-dns` instead of
  // being poisoned with overseas IPs by a catch-all remote DoH rule.
  const catchAllRemoteRule = (cfg.dns.rules ?? []).find(
    (rule) =>
      typeof rule.server === 'string' &&
      rule.server.startsWith('dns-') &&
      Object.keys(rule).length === 1,
  );
  assert.equal(
    catchAllRemoteRule,
    undefined,
    'real-ip + default direct must NOT emit a catch-all remote DoH rule that slows down unlisted domestic CDNs',
  );
  const overseasRemoteRule = (cfg.dns.rules ?? []).find(
    (rule) =>
      typeof rule.server === 'string' &&
      rule.server.startsWith('dns-') &&
      Array.isArray(rule.domain_suffix) &&
      (rule.domain_suffix as string[]).includes('google.com') &&
      (rule.domain_suffix as string[]).includes('openai.com'),
  );
  assert.ok(overseasRemoteRule, 'known overseas/poisoned domains must resolve via proxy DoH in real-ip mode');
  assert.equal(cfg.dns.final, LOCAL_DNS_TAG, 'unmatched system DNS must fall back to local-dns when defaultOutbound is direct');

  // When defaultOutbound is a proxy (global proxy), dns.final points to proxy DoH.
  const globalRealIpCfg = buildTunConfig(
    [vless],
    rules,
    {
      enabled: true,
      defaultOutbound: vless.id,
      strictRoute: false,
      dnsMode: 'real-ip',
      bypassCn: false,
      localDnsForCn: true,
      ipv4OnlyDns: true,
    },
    'win32',
  );
  assert.equal(globalRealIpCfg.dns.final, `dns-${vless.id}`);
  assertCheckOk(runSingboxCheck(globalRealIpCfg, 'tun-real-ip-global-dns'), 'TUN config with global real-ip DNS mode');

  // Without FakeIP there are no synthetic 198.18.0.0/15 addresses to exclude.
  const privateDirectRule = cfg.route.rules.find(
    (rule) =>
      rule.ip_is_private === true ||
      (rule.type === 'logical' &&
        Array.isArray(rule.rules) &&
        (rule.rules as Array<Record<string, unknown>>).some((sub) => sub.ip_is_private === true)),
  );
  assert.ok(privateDirectRule, 'the config must keep a private-address direct rule');
  assert.equal(privateDirectRule.outbound, 'direct');
  assert.equal(
    JSON.stringify(privateDirectRule).includes(FAKEIP_INET4_RANGE),
    false,
    'real-ip mode must not exclude the FakeIP range from ip_is_private',
  );
  assert.equal(
    privateDirectRule.type,
    undefined,
    'real-ip mode must use the plain ip_is_private rule, not a logical exclusion rule',
  );

  assertCheckOk(runSingboxCheck(cfg, 'tun-real-ip-dns'), 'TUN config with real-ip DNS mode');

  // Default is fakeip; switching to real-ip must survive a restart.
  const { StateStore } = await import('../src/main/storage/store');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prismx-tun-dns-mode-'));
  try {
    const store = new StateStore(dir);
    store.load();
    assert.equal(store.getTunSettings().dnsMode, 'fakeip', 'StateStore must default to fakeip');

    store.setTunSettings({ dnsMode: 'real-ip' });
    assert.equal(store.getTunSettings().dnsMode, 'real-ip');

    const reloaded = new StateStore(dir);
    reloaded.load();
    assert.equal(
      reloaded.getTunSettings().dnsMode,
      'real-ip',
      'real-ip must be persisted and reloaded',
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // Switching DNS mode while TUN is running must trigger a config reload.
  const routerSource = fs.readFileSync(
    path.join(process.cwd(), 'src', 'main', 'ipc', 'router.ts'),
    'utf8',
  );
  const keysMatch = routerSource.match(/const TUN_CONFIG_KEYS = \[([\s\S]*?)\]/);
  assert.ok(keysMatch, 'TUN_CONFIG_KEYS declaration must exist in router.ts');
  assert.match(keysMatch[1], /'dnsMode'/, 'TUN_CONFIG_KEYS must include dnsMode');
});

describe('TUN split-tunnel separation, DNS, auto-XX diversity & coexistence hardening', () => {
  test('P0-1: scopes DNS sniff to port 53, gives direct apps 0ms pre-sniff fast-path, and preserves tier precedence', () => {
    const [vless, hy2] = parseClean([vlessRealityUri(), hysteria2Uri()].join('\n'));
    const rules: AppRouteRule[] = [
      {
        id: 'r-wechat',
        enabled: true,
        label: 'WeChat Direct',
        matchType: 'process_name',
        matchValue: 'Weixin.exe',
        targetNodeId: 'direct',
      },
      {
        id: 'r-gemini',
        enabled: true,
        label: 'Gemini Proxy',
        matchType: 'process_path',
        matchValue: 'C:\\Users\\Alice\\AppData\\Local\\Google\\Gemini\\app-1.24.1\\Gemini.exe',
        targetNodeId: vless.id,
      },
      // Higher-priority nested proxy inside a broader direct directory:
      // tier-0 proxy MUST NOT be shadowed by tier-1 direct!
      {
        id: 'r-suite-direct',
        enabled: true,
        label: 'Suite Direct',
        matchType: 'process_path',
        matchValue: 'C:\\Apps\\Suite\\main.exe',
        targetNodeId: 'direct',
      },
      {
        id: 'r-suite-worker-proxy',
        enabled: true,
        label: 'Suite Worker Proxy',
        matchType: 'process_path',
        matchValue: 'C:\\Apps\\Suite\\sub\\worker.exe',
        targetNodeId: hy2.id,
      },
    ];

    const cfg = buildTunConfig(
      [vless, hy2],
      rules,
      { enabled: true, defaultOutbound: 'direct', strictRoute: false, bypassCn: false, ipv4OnlyDns: true },
      'win32',
    );

    // Rule 0: DNS-only sniff on port 53; Rule 1: hijack-dns on port 53.
    assert.deepEqual(cfg.route.rules[0], {
      port: [53],
      action: 'sniff',
      sniffer: ['dns'],
      timeout: '100ms',
    });
    assert.deepEqual(cfg.route.rules[1], {
      protocol: 'dns',
      port: [53],
      action: 'hijack-dns',
    });

    // Main sniff rule must come AFTER the pre-sniff WeChat direct fast-path and
    // must be scoped (logical OR of FakeIP + proxy rules), NOT a global catch-all sniff.
    const mainSniffIdx = cfg.route.rules.findIndex(
      (r, idx) => idx > 0 && r.action === 'sniff',
    );
    assert.ok(mainSniffIdx > 3, 'scoped sniff must appear after DNS hijack, private direct, and direct fast-paths');
    const mainSniff = cfg.route.rules[mainSniffIdx] as Record<string, unknown>;
    assert.equal(mainSniff.type, 'logical', 'default-direct mode must scope sniff to FakeIP + proxy rules');
    assert.equal(mainSniff.mode, 'or');

    // WeChat explicit direct (non-FakeIP logical AND) must precede mainSniffIdx.
    const wechatPreSniffIdx = cfg.route.rules.findIndex(
      (r, idx) =>
        idx < mainSniffIdx &&
        r.outbound === 'direct' &&
        r.type === 'logical' &&
        r.mode === 'and' &&
        JSON.stringify(r.rules).includes('Weixin.exe') &&
        JSON.stringify(r.rules).includes(FAKEIP_INET4_RANGE),
    );
    assert.ok(wechatPreSniffIdx >= 0, 'explicit direct rule (non-FakeIP) must bypass sniff with 0ms delay');

    // Tier-1 direct regex for C:\Apps\Suite\ is shadowed by tier-0 proxy C:\Apps\Suite\sub\worker.exe,
    // so it must NOT be hoisted ahead of worker.exe!
    const suiteDirPreSniff = cfg.route.rules.some(
      (r, idx) =>
        idx < mainSniffIdx &&
        r.outbound === 'direct' &&
        JSON.stringify(r).includes('process_path_regex') &&
        JSON.stringify(r).toLowerCase().includes('apps\\\\\\\\suite\\\\\\\\'),
    );
    assert.equal(
      suiteDirPreSniff,
      false,
      'a direct directory rule that shadows a nested proxy rule must NOT be hoisted before sniff',
    );
    const workerProxyIdx = cfg.route.rules.findIndex(
      (r) =>
        r.outbound === `out-${hy2.id}` &&
        Array.isArray((r as Record<string, unknown>).process_path) &&
        ((r as Record<string, unknown>).process_path as string[]).some((p) => p.includes('worker.exe')),
    );
    const suiteDirPostSniffIdx = cfg.route.rules.findIndex(
      (r, idx) =>
        idx > mainSniffIdx &&
        r.outbound === 'direct' &&
        Array.isArray((r as Record<string, unknown>).process_path_regex),
    );
    assert.ok(workerProxyIdx > mainSniffIdx && suiteDirPostSniffIdx > workerProxyIdx);

    // Even with bypassCn enabled, unshadowed explicit direct rules (WeChat) MUST
    // still take the pre-sniff 0ms fast-path so binary MMTLS / image-upload
    // sockets never stall on 100ms sniffing, while shadowed direct dirs stay
    // post-sniff behind their nested proxy rules and raw CN IPv6 is rejected
    // under ipv4OnlyDns so it fails fast to IPv4 instead of hitting proxy.
    const bypassCfg = buildTunConfig(
      [vless, hy2],
      rules,
      { enabled: true, defaultOutbound: 'direct', strictRoute: false, bypassCn: true, ipv4OnlyDns: true },
      'win32',
    );
    const bypassSniffIdx = bypassCfg.route.rules.findIndex((r, idx) => idx > 0 && r.action === 'sniff');
    const wechatHoistedWithBypass = bypassCfg.route.rules.some(
      (r, idx) =>
        idx < bypassSniffIdx &&
        r.outbound === 'direct' &&
        r.type === 'logical' &&
        r.mode === 'and' &&
        JSON.stringify(r.rules).includes('Weixin.exe'),
    );
    assert.equal(
      wechatHoistedWithBypass,
      true,
      'bypassCn: true must still hoist unshadowed explicit direct rules before sniff',
    );
    const suiteDirPreSniffWithBypass = bypassCfg.route.rules.some(
      (r, idx) =>
        idx < bypassSniffIdx &&
        r.outbound === 'direct' &&
        JSON.stringify(r).includes('process_path_regex') &&
        JSON.stringify(r).toLowerCase().includes('apps\\\\\\\\suite\\\\\\\\'),
    );
    assert.equal(
      suiteDirPreSniffWithBypass,
      false,
      'bypassCn: true must still keep shadowed direct directory rules post-sniff',
    );
    const cnIpv6RejectWithBypass = bypassCfg.route.rules.some(
      (r, idx) =>
        idx > bypassSniffIdx &&
        r.action === 'reject' &&
        Array.isArray(r.ip_cidr) &&
        CN_IPV6_CIDRS.every((cidr) => (r.ip_cidr as string[]).includes(cidr)),
    );
    assert.equal(
      cnIpv6RejectWithBypass,
      true,
      'bypassCn + ipv4OnlyDns must reject raw CN IPv6 literals for <1ms IPv4 fallback',
    );

    // Global-proxy default + bypassCn: false + ipv4OnlyDns: true + explicit WeChat direct:
    //  - WeChat takes the pre-sniff 0ms fast-path (and pre-sniff IPv6 reject)
    //  - Unknown-process domestic domains are rescued to direct before route.final
    //  - Raw CN IPv6 literals (e.g. WeChat upload 2408:8756::/32) are rejected before route.final
    const globalProxyNoBypassCfg = buildTunConfig(
      [vless, hy2],
      rules,
      { enabled: true, defaultOutbound: vless.id, strictRoute: false, bypassCn: false, ipv4OnlyDns: true },
      'win32',
    );
    const globalSniffIdx = globalProxyNoBypassCfg.route.rules.findIndex((r, idx) => idx > 0 && r.action === 'sniff');
    assert.ok(
      globalProxyNoBypassCfg.route.rules.some(
        (r, idx) =>
          idx < globalSniffIdx &&
          r.outbound === 'direct' &&
          JSON.stringify(r).includes('Weixin.exe'),
      ),
      'global-proxy mode must keep WeChat explicit direct rule on pre-sniff 0ms fast-path',
    );
    assert.ok(
      globalProxyNoBypassCfg.route.rules.some(
        (r, idx) =>
          idx > globalSniffIdx &&
          r.type === 'logical' &&
          r.mode === 'and' &&
          r.outbound === 'direct' &&
          JSON.stringify(r.rules).includes('"invert":true') &&
          JSON.stringify(r.rules).includes('weixin.qq.com'),
      ),
      'global-proxy mode with direct rules/localDnsForCn must rescue unknown-process CN domains to direct',
    );
    assert.ok(
      globalProxyNoBypassCfg.route.rules.some(
        (r, idx) =>
          idx > globalSniffIdx &&
          r.action === 'reject' &&
          Array.isArray(r.ip_cidr) &&
          (r.ip_cidr as string[]).includes('2408:8000::/20'),
      ),
      'global-proxy mode with ipv4OnlyDns must reject raw CN IPv6 before route.final proxy',
    );

    // Global-proxy default + bypassCn: true + dual-stack IPv6 host (ipv4OnlyDns: false):
    // raw CN IPv6 routes directly instead of being rejected, and 0 ip_version:6 reject rules are emitted.
    const dualStackBypassCfg = buildTunConfig(
      [vless, hy2],
      rules,
      { enabled: true, defaultOutbound: vless.id, strictRoute: false, bypassCn: true, ipv4OnlyDns: false },
      'win32',
      { hostIpv6Available: true },
    );
    assert.ok(
      dualStackBypassCfg.route.rules.some(
        (r) =>
          r.outbound === 'direct' &&
          Array.isArray(r.ip_cidr) &&
          CN_IPV6_CIDRS.every((cidr) => (r.ip_cidr as string[]).includes(cidr)),
      ),
      'dual-stack bypassCn must route raw CN IPv6 directly rather than rejecting or proxying it',
    );
    assert.equal(
      dualStackBypassCfg.route.rules.some((r) => r.ip_version === 6 && r.action === 'reject'),
      false,
      'dual-stack host with ipv4OnlyDns: false must emit zero ip_version: 6 reject rules',
    );

    assertCheckOk(runSingboxCheck(cfg, 'tun-direct-fastpath'), 'TUN direct pre-sniff fast-path config');
    assertCheckOk(runSingboxCheck(bypassCfg, 'tun-bypass-cn-scoped'), 'TUN bypassCn scoped sniff config');
    assertCheckOk(runSingboxCheck(globalProxyNoBypassCfg, 'tun-global-cn-ipv6-guard'), 'TUN global-proxy CN IPv6 guard config');
    assertCheckOk(runSingboxCheck(dualStackBypassCfg, 'tun-dualstack-bypass-cn'), 'TUN dual-stack bypassCn config');
  });

  test('P0-2: expands CN CDN/PCDN suffixes and keeps real-ip direct queries local', () => {
    for (const suffix of ['bilivideo.cn', 'mcdn.bilivideo.cn', 'szbdyd.com', 'ksyuncdn.com', 'kunluncan.com', 'steamcontent.com']) {
      assert.ok(CN_BYPASS_DOMAIN_SUFFIXES.includes(suffix), `CN_BYPASS_DOMAIN_SUFFIXES must include ${suffix}`);
    }
    for (const suffix of ['google.com', 'googleapis.com', 'openai.com', 'anthropic.com', 'github.com', 'telegram.org']) {
      assert.ok(OVERSEAS_PROXY_DNS_DOMAIN_SUFFIXES.includes(suffix), `OVERSEAS_PROXY_DNS_DOMAIN_SUFFIXES must include ${suffix}`);
    }
  });

  test('P0-3: auto-XX guarantees protocol diversity (Hysteria2 not starved by slow VLESS) and tracks member signature changes', () => {
    const makeSgNode = (id: string, protocol: ProxyNode['protocol'], latencyMs?: number): ProxyNode => ({
      id,
      name: `SG-${id}`,
      protocol,
      server: '1.2.3.4',
      port: 443,
      localPort: 22000,
      singboxOutbound: { type: protocol === 'hysteria2' ? 'hysteria2' : 'socks', server: '1.2.3.4', server_port: 443 },
      createdAt: Date.now(),
      ...(latencyMs !== undefined ? { latencyMs } : {}),
    });

    const slowVless = Array.from({ length: 10 }, (_, idx) =>
      makeSgNode(`vless-${String(idx + 1).padStart(2, '0')}`, 'vless', 400 + idx * 50),
    );
    const untestedHy2 = [
      makeSgNode('hy2-01', 'hysteria2'),
      makeSgNode('hy2-02', 'hysteria2'),
    ];
    const allSg = [...slowVless, ...untestedHy2];

    const selected = selectUrltestGroupMembers(allSg, URLTEST_GROUP_MAX_NODES);
    assert.equal(selected.length, URLTEST_GROUP_MAX_NODES);
    assert.equal(URLTEST_GROUP_MAX_NODES, 10);
    assert.ok(selected.some((n) => n.id === 'hy2-01'), 'untested Hysteria2 must enter auto-SG despite 10 tested slow VLESS nodes');
    assert.ok(selected.some((n) => n.id === 'hy2-02'), 'second Hysteria2 must also enter auto-SG via protocol diversity');

    // Member signature: intra-group speed swap stays identical, while a new fast
    // 11th node entering the top 10 changes the signature so TUN/browser-core sync!
    const sgRules: AppRouteRule[] = [
      { id: 'r-sg', enabled: true, label: 'Gemini', matchType: 'process_name', matchValue: 'Gemini.exe', targetNodeId: 'country:SG' },
    ];
    const sig1 = computeResolvedTunSignature(allSg, sgRules, 'direct');
    const swapped = allSg.map((n) =>
      n.id === 'vless-01' ? { ...n, latencyMs: 650 } : n.id === 'vless-02' ? { ...n, latencyMs: 380 } : n,
    );
    assert.equal(
      computeResolvedTunSignature(swapped, sgRules, 'direct'),
      sig1,
      'swapping speeds among existing top-10 members must keep TUN signature stable',
    );

    const withNewFast = allSg.map((n) =>
      n.id === 'vless-10' ? { ...n, latencyMs: 45 } : n,
    );
    assert.notEqual(
      computeResolvedTunSignature(withNewFast, sgRules, 'direct'),
      sig1,
      'a newly tested fast node entering the top-10 member set must flip TUN signature',
    );
    assert.notEqual(
      computeBrowserAutoGroupsSignature(withNewFast),
      computeBrowserAutoGroupsSignature(allSg),
      'browser-core auto-XX group signature must also flip when top-10 membership changes',
    );

    // buildCountryGroupStatuses parses selector -> urltest structure cleanly
    const statuses = buildCountryGroupStatuses(
      {
        'auto-SG': {
          type: 'Selector',
          now: 'auto-SG-urltest',
          all: ['auto-SG-urltest', 'out-hy2-01', 'out-vless-01'],
        },
        'auto-SG-urltest': {
          type: 'URLTest',
          now: 'out-hy2-01',
          all: ['out-hy2-01', 'out-vless-01'],
        },
        'out-hy2-01': { type: 'Hysteria2', history: [{ delay: 62 }] },
        'out-vless-01': { type: 'VLESS', history: [{ delay: 420 }] },
      },
      allSg,
    );
    assert.equal(statuses.length, 1);
    assert.equal(statuses[0].mode, 'auto');
    assert.equal(statuses[0].activeNodeTag, 'out-hy2-01');
    assert.equal(statuses[0].activeDelayMs, 62);
    assert.equal(statuses[0].members.length, 2);

    const manualStatuses = buildCountryGroupStatuses(
      {
        'auto-SG': {
          type: 'Selector',
          now: 'out-vless-01',
          all: ['auto-SG-urltest', 'out-hy2-01', 'out-vless-01'],
        },
        'auto-SG-urltest': {
          type: 'URLTest',
          now: 'out-hy2-01',
          all: ['out-hy2-01', 'out-vless-01'],
        },
        'out-hy2-01': { type: 'Hysteria2', history: [{ delay: 62 }] },
        'out-vless-01': { type: 'VLESS', history: [{ delay: 420 }] },
      },
      allSg,
    );
    assert.equal(manualStatuses[0].mode, 'manual');
    assert.equal(manualStatuses[0].activeNodeTag, 'out-vless-01');
  });

  test('P1-4: matches Windows external companion processes for process_path rules and rescues unknown-process FakeIP', () => {
    const [vless] = parseClean(vlessRealityUri());
    const wechatPathRule: AppRouteRule = {
      id: 'r-wechat-path',
      enabled: true,
      label: 'WeChat',
      matchType: 'process_path',
      matchValue: 'C:\\Program Files\\Tencent\\Weixin\\Weixin.exe',
      targetNodeId: 'direct',
    };
    const geminiPathRule: AppRouteRule = {
      id: 'r-gemini-path',
      enabled: true,
      label: 'Gemini',
      matchType: 'process_path',
      matchValue: 'C:\\Users\\Alice\\AppData\\Local\\Google\\Gemini\\app-1.24.1\\Gemini.exe',
      targetNodeId: vless.id,
    };

    // WeChatAppEx.exe lives outside WeChat's install dir under %APPDATA%
    const externalWechatMatch = matchRuleToProcess(
      wechatPathRule,
      'C:\\Users\\Alice\\AppData\\Roaming\\Tencent\\xwechat\\xplugin\\WeChatAppEx.exe',
      'WeChatAppEx.exe',
    );
    assert.ok(externalWechatMatch, 'process_path rule for Weixin.exe must match external WeChatAppEx.exe');

    const cfg = buildTunConfig(
      [vless],
      [wechatPathRule, geminiPathRule],
      { enabled: true, defaultOutbound: 'direct', strictRoute: false, ipv4OnlyDns: true },
      'win32',
    );
    assert.ok(
      cfg.route.rules.some((r) => JSON.stringify(r).includes('WeChatAppEx.exe')),
      'emitted TUN config must include WeChatAppEx.exe external companion for Weixin.exe path rule',
    );

    // Unknown-process overseas rescue rule must exist and must NOT require
    // `ip_cidr: 198.18.0.0/15`, because sing-box v1.14 FakeIP reverse-lookup
    // clears Destination.Addr when rewriting to FQDN before route.rules.
    const rescueRule = cfg.route.rules.find(
      (r) =>
        r.type === 'logical' &&
        r.mode === 'and' &&
        r.outbound === `out-${vless.id}` &&
        !JSON.stringify(r.rules).includes(FAKEIP_INET4_RANGE) &&
        JSON.stringify(r.rules).includes('"invert":true') &&
        JSON.stringify(r.rules).includes('google.com'),
    );
    assert.ok(rescueRule, 'FakeIP mode must include an unknown-process overseas rescue rule without dead ip_cidr filter');
    assertCheckOk(runSingboxCheck(cfg, 'tun-companions-rescue'), 'TUN companions + FakeIP rescue config');

    // Live traffic monitor flags unknown-process FakeIP connections (both raw
    // 198.18.x.x destinationIP and sing-box v1.14 FQDN-rewritten empty destIP)
    // and derives processName from processPath when metadata.process is omitted.
    assert.equal(isFakeipAddress('198.18.0.42'), true);
    assert.equal(isFakeipAddress('198.19.255.1'), true);
    assert.equal(isFakeipAddress('fc00::1'), true);
    assert.equal(isFakeipAddress('8.8.8.8'), false);

    const { snapshot } = aggregateTrafficSnapshot(
      null,
      {
        uploadTotal: 100,
        downloadTotal: 200,
        connections: [
          {
            id: 'c-unknown',
            upload: 100,
            download: 200,
            start: new Date().toISOString(),
            chains: ['out-vless', 'auto-SG'],
            metadata: {
              network: 'tcp',
              destinationIP: '198.18.0.55',
              destinationPort: 443,
              host: 'geminiweb-pa.clients6.google.com',
              process: '',
              processPath: '',
            },
          },
          {
            id: 'c-unknown-fqdn',
            upload: 10,
            download: 20,
            start: new Date().toISOString(),
            chains: ['out-vless', 'auto-SG'],
            metadata: {
              network: 'tcp',
              destinationIP: '',
              destinationPort: 5228,
              host: 'mtalk.google.com',
              process: '',
              processPath: '',
            },
          },
          {
            id: 'c-path-only',
            upload: 50,
            download: 50,
            start: new Date().toISOString(),
            chains: ['direct'],
            metadata: {
              network: 'tcp',
              destinationIP: '221.204.56.91',
              destinationPort: 443,
              host: 'www.bilibili.com',
              process: '',
              processPath: 'C:\\Program Files\\bilibili\\哔哩哔哩.exe',
            },
          },
        ],
      },
      createInitialTrafficRateState(),
      Date.now(),
      [geminiPathRule],
      [vless],
    );
    assert.equal(snapshot.connections.find((c) => c.id === 'c-unknown')?.unknownProcessFakeip, true);
    assert.equal(snapshot.connections.find((c) => c.id === 'c-unknown-fqdn')?.unknownProcessFakeip, true);
    assert.deepEqual(snapshot.connections.find((c) => c.id === 'c-unknown')?.chains, ['out-vless', 'auto-SG']);
    assert.equal(snapshot.connections.find((c) => c.id === 'c-path-only')?.processName, '哔哩哔哩.exe');
    assert.equal(Boolean(snapshot.connections.find((c) => c.id === 'c-path-only')?.unknownProcessFakeip), false);
  });

  test('CountryHealthMonitor scheduled patrol does not restart TUN on healthy auto-XX tail member shuffle', async () => {
    let nodes: ProxyNode[] = Array.from({ length: 12 }, (_, idx) => {
      const [n] = parseClean(vlessRealityUri());
      return {
        ...n,
        id: `sg-${String(idx + 1).padStart(2, '0')}`,
        name: `Singapore-${String(idx + 1).padStart(2, '0')}`,
        localPort: 28000 + idx,
        // Nodes 1-10 are tested (100..280ms); nodes 11-12 start untested/slow
        latencyMs: idx < 10 ? 100 + idx * 20 : 600,
        lastTestedAt: idx < 10 ? Date.now() - 10_000 : Date.now() - 600_000,
      };
    });
    const rules: AppRouteRule[] = [
      {
        id: 'r-chrome',
        enabled: true,
        label: 'Chrome',
        matchType: 'process_name',
        matchValue: 'chrome.exe',
        targetNodeId: 'country:SG',
      },
    ];
    let tunReloads = 0;
    let browserReloads = 0;
    const monitor = new CountryHealthMonitor({
      getNodes: () => nodes,
      mergeNodes: (updatedById) => {
        nodes = nodes.map((n) => updatedById.get(n.id) ?? n);
        return nodes;
      },
      getActiveTargets: () => ({ tabNodeIds: [], appRules: rules, defaultOutbound: 'direct' }),
      isBrowserCoreRunning: () => true,
      isManualTestRunning: () => false,
      probeNode: async (node) => {
        // Incumbent sg-01 stays healthy (105ms), while stalest backup sg-11
        // suddenly probes fast (90ms) and enters the top-10 member set.
        if (node.id === 'sg-11') {
          return { ...node, latencyMs: 90, testError: undefined, lastTestedAt: Date.now() };
        }
        return { ...node, latencyMs: (node.latencyMs ?? 120) + 5, testError: undefined, lastTestedAt: Date.now() };
      },
      onNodesUpdated: async ({ tunTargetChanged, browserAutoChanged }) => {
        if (tunTargetChanged) tunReloads += 1;
        if (browserAutoChanged) browserReloads += 1;
      },
      tunMemberSwapCooldownMs: 0,
    });

    const res = await monitor.checkNow('scheduled');
    assert.equal(
      res.tunTargetChanged,
      false,
      'scheduled background patrol must NOT restart TUN when incumbent winner is healthy and only tail auto-SG members shuffled',
    );
    assert.equal(tunReloads, 0);
    assert.equal(browserReloads, 1, 'browser-core auto-SG group still syncs silently without touching TUN');
  });

  test('CountryHealthMonitor scheduled patrol avoids TUN restart when single auto-XX member fails, reloads only when starved, and ignores transient offline blips', async () => {
    const makeSgPool = (): ProxyNode[] =>
      Array.from({ length: 12 }, (_, idx) => {
        const [n] = parseClean(vlessRealityUri());
        return {
          ...n,
          id: `sg-${String(idx + 1).padStart(2, '0')}`,
          name: `Singapore-${String(idx + 1).padStart(2, '0')}`,
          localPort: 28100 + idx,
          latencyMs: idx < 10 ? 100 + idx * 15 : 400 + idx * 10,
          lastTestedAt: Date.now() - 30_000,
        };
      });

    // Case 1: incumbent sg-01 dies inside a 10-node auto-SG group while 9
    // running members remain healthy -> sing-box's 1m kernel urltest handles
    // failover in-process with zero TUN restart (so WeChat sockets stay intact).
    {
      let nodes = makeSgPool();
      let tunReloads = 0;
      let browserReloads = 0;
      const monitor = new CountryHealthMonitor({
        getNodes: () => nodes,
        mergeNodes: (updatedById) => {
          nodes = nodes.map((n) => updatedById.get(n.id) ?? n);
          return nodes;
        },
        getActiveTargets: () => ({ tabNodeIds: [], appRules: [], defaultOutbound: 'country:SG' }),
        isBrowserCoreRunning: () => true,
        isManualTestRunning: () => false,
        probeNode: async (node) => {
          if (node.id === 'sg-01') {
            return { ...node, latencyMs: null, testError: '请求超时 (4500ms)', lastTestedAt: Date.now() };
          }
          return { ...node, latencyMs: node.latencyMs ?? 150, testError: undefined, lastTestedAt: Date.now() };
        },
        onNodesUpdated: async ({ tunTargetChanged, browserAutoChanged }) => {
          if (tunTargetChanged) tunReloads += 1;
          if (browserAutoChanged) browserReloads += 1;
        },
        tunMemberSwapCooldownMs: 0,
      });

      const res = await monitor.checkNow('scheduled');
      assert.equal(
        res.tunTargetChanged,
        false,
        'scheduled patrol must NOT restart TUN when >= 2 running auto-SG members remain healthy',
      );
      assert.equal(tunReloads, 0);
      assert.equal(browserReloads, 1, 'browser-core auto-SG group still updates without touching TUN');
    }

    // Case 2: running auto-SG group is genuinely starved (< 2 healthy running
    // members remain) while healthy backups outside the running group exist ->
    // scheduled patrol DOES reload TUN to inject fresh healthy nodes.
    {
      let nodes = makeSgPool();
      let tunReloads = 0;
      const deadRunningIds = new Set(['sg-01', 'sg-02', 'sg-03', 'sg-04', 'sg-05', 'sg-06', 'sg-07', 'sg-08', 'sg-09']);
      const monitor = new CountryHealthMonitor({
        getNodes: () => nodes,
        mergeNodes: (updatedById) => {
          nodes = nodes.map((n) => updatedById.get(n.id) ?? n);
          return nodes;
        },
        getActiveTargets: () => ({ tabNodeIds: [], appRules: [], defaultOutbound: 'country:SG' }),
        isBrowserCoreRunning: () => true,
        isManualTestRunning: () => false,
        probeNode: async (node) => {
          if (deadRunningIds.has(node.id)) {
            return { ...node, latencyMs: null, testError: '请求超时 (4500ms)', lastTestedAt: Date.now() };
          }
          return { ...node, latencyMs: 110, testError: undefined, lastTestedAt: Date.now() };
        },
        onNodesUpdated: async ({ tunTargetChanged }) => {
          if (tunTargetChanged) tunReloads += 1;
        },
        tunMemberSwapCooldownMs: 0,
      });

      // Prime lastSyncedTunAutoMembers with sg-01..sg-10, then drain sg-01..sg-09
      // across patrols until < 2 running members remain healthy.
      let reloaded = false;
      for (let i = 0; i < 4; i += 1) {
        const res = await monitor.checkNow('scheduled');
        if (res.tunTargetChanged) {
          reloaded = true;
          break;
        }
      }
      assert.equal(
        reloaded,
        true,
        'scheduled patrol must reload TUN once running auto-SG group drops below 2 healthy members and backups exist',
      );
      assert.equal(tunReloads, 1);
    }

    // Case 3: transient offline blip during scheduled patrol where EVERY probed
    // node fails while previously healthy -> must NOT restart TUN.
    {
      let nodes = makeSgPool().slice(0, 2); // 2 healthy SG nodes (auto-SG -> collapsing would flip tag!)
      let tunReloads = 0;
      const monitor = new CountryHealthMonitor({
        getNodes: () => nodes,
        mergeNodes: (updatedById) => {
          nodes = nodes.map((n) => updatedById.get(n.id) ?? n);
          return nodes;
        },
        getActiveTargets: () => ({ tabNodeIds: [], appRules: [], defaultOutbound: 'country:SG' }),
        isBrowserCoreRunning: () => true,
        isManualTestRunning: () => false,
        probeNode: async (node) => ({
          ...node,
          latencyMs: null,
          testError: '请求超时 (4500ms)',
          lastTestedAt: Date.now(),
        }),
        onNodesUpdated: async ({ tunTargetChanged }) => {
          if (tunTargetChanged) tunReloads += 1;
        },
        tunMemberSwapCooldownMs: 0,
      });

      const res = await monitor.checkNow('scheduled');
      assert.equal(
        res.tunTargetChanged,
        false,
        'scheduled patrol must NOT restart TUN during a transient offline blip when all probes fail',
      );
      assert.equal(tunReloads, 0);
    }
  });

  test('P1-5: emits route_exclude_address and detects rival proxy clients & overlay virtual adapters', async () => {
    const { detectAllRivalProxyClientsFromTasklistCsv, detectVirtualAdapters } = await import(
      '../src/main/core/singboxManager'
    );
    const [vless] = parseClean(vlessRealityUri());
    const cfg = buildTunConfig(
      [vless],
      [],
      { enabled: true, defaultOutbound: 'direct', strictRoute: false, ipv4OnlyDns: true },
      'win32',
    );
    const tunInbound = cfg.inbounds.find((i) => i.tag === TUN_INBOUND_TAG) as Record<string, unknown>;
    const excludes = tunInbound.route_exclude_address as string[];
    assert.ok(Array.isArray(excludes));
    assert.ok(excludes.includes('100.64.0.0/10'), 'Tailscale CGNAT must be excluded from TUN');
    assert.ok(excludes.includes('169.254.0.0/16'), 'APIPA link-local must be excluded from TUN');
    assert.ok(excludes.includes('fd7a:115c:a1e0::/48'), 'Tailscale IPv6 ULA must be excluded from TUN');
    assert.equal(excludes.includes(FAKEIP_INET4_RANGE), false, 'FakeIP range must never be excluded');
    assert.deepEqual(excludes, TUN_ROUTE_EXCLUDE_ADDRESS);
    assertCheckOk(runSingboxCheck(cfg, 'tun-route-exclude'), 'TUN route_exclude_address config');

    const csv = [
      '"svchost.exe","1024","Services","0","12,000 K"',
      '"v2rayN.exe","2048","Console","1","45,000 K"',
      '"mihomo.exe","3072","Console","1","38,000 K"',
      '"sing-box.exe","4096","Console","1","28,000 K"',
    ].join('\r\n');
    assert.deepEqual(detectAllRivalProxyClientsFromTasklistCsv(csv), ['v2rayn.exe', 'mihomo.exe']);

    const adapters = detectVirtualAdapters({
      PrismXTUN: [{ address: '172.19.0.1', netmask: '255.255.255.252', family: 'IPv4', mac: '00:00:00:00:00:00', internal: false, cidr: '172.19.0.1/30' }],
      Tailscale: [{ address: '100.88.12.34', netmask: '255.192.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: false, cidr: '100.88.12.34/10' }],
      'ZeroTier One [abc]': [{ address: '10.147.20.5', netmask: '255.255.255.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: false, cidr: '10.147.20.5/24' }],
      'Wi-Fi': [{ address: '192.168.1.50', netmask: '255.255.255.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: false, cidr: '192.168.1.50/24' }],
    });
    assert.equal(adapters.length, 2);
    assert.equal(adapters[0].kind, 'tailscale');
    assert.equal(adapters[1].kind, 'zerotier');
  });

  test('Backward compatibility: legacy minimal TunSettings builds valid TUN config and loads cleanly', async () => {
    const { StateStore } = await import('../src/main/storage/store');
    const [vless] = parseClean(vlessRealityUri());
    const legacySettings = {
      enabled: true,
      defaultOutbound: 'direct',
      strictRoute: false,
    } as TunSettings;
    const cfg = buildTunConfig([vless], [], legacySettings, 'win32');
    assert.equal(cfg.route.final, 'direct');
    assertCheckOk(runSingboxCheck(cfg, 'tun-legacy-compat'), 'TUN legacy TunSettings compat');

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prismx-legacy-tun-'));
    try {
      fs.writeFileSync(
        path.join(dir, 'state.json'),
        JSON.stringify({ tunSettings: legacySettings }),
        'utf8',
      );
      const store = new StateStore(dir);
      store.load();
      const loaded = store.getTunSettings();
      assert.equal(loaded.dnsMode, 'fakeip');
      assert.equal(loaded.localDnsForCn, true);
      assert.equal(loaded.adoptProxyPorts, true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Per-app split completeness: WeChat 4.x / MuMu / Bilibili / QQNT companions and tier-2 app-data regexes', () => {
    const [vless] = parseClean(vlessRealityUri());
    const wechatPathRule: AppRouteRule = {
      id: 'r-wx',
      enabled: true,
      label: '微信',
      matchType: 'process_path',
      matchValue: 'C:\\Program Files\\Tencent\\Weixin\\Weixin.exe',
      targetNodeId: 'direct',
    };
    const mumuPathRule: AppRouteRule = {
      id: 'r-mumu',
      enabled: true,
      label: 'MuMu模拟器',
      matchType: 'process_path',
      matchValue: 'C:\\Program Files\\Netease\\MuMu\\nx_main\\MuMuNxMain.exe',
      targetNodeId: vless.id,
    };
    const biliNameRule: AppRouteRule = {
      id: 'r-bili',
      enabled: true,
      label: '哔哩哔哩',
      matchType: 'process_name',
      matchValue: '哔哩哔哩.exe',
      targetNodeId: 'direct',
    };
    const qqPathRule: AppRouteRule = {
      id: 'r-qq',
      enabled: true,
      label: 'QQ',
      matchType: 'process_path',
      matchValue: 'C:\\Program Files\\Tencent\\QQNT\\QQ.exe',
      targetNodeId: 'direct',
    };

    // WeChat 4.x XPlugin helpers & arbitrary future plugin exe under %APPDATA%\Tencent\xwechat\
    for (const [procPath, procName] of [
      ['C:\\Users\\Alice\\AppData\\Roaming\\Tencent\\xwechat\\XPlugin\\Plugins\\RadiumWMPF\\19337\\extracted\\runtime\\WeChatAppEx.exe', 'WeChatAppEx.exe'],
      ['C:\\Users\\Alice\\AppData\\Roaming\\Tencent\\xwechat\\XPlugin\\Plugins\\WeChatFinderLive\\1\\finderlive.exe', 'finderlive.exe'],
      ['C:\\Users\\Alice\\AppData\\Roaming\\Tencent\\xwechat\\XPlugin\\Plugins\\WxgameDaemon\\1\\WxgameDaemon.exe', 'WxgameDaemon.exe'],
      ['C:\\Users\\Alice\\AppData\\Roaming\\Tencent\\xwechat\\XPlugin\\Plugins\\WeChatOCR\\7079\\extracted\\WeChatOCR.exe', 'WeChatOCR.exe'],
      ['C:\\Users\\Alice\\AppData\\Roaming\\Tencent\\xwechat\\XPlugin\\Plugins\\FuturePlugin\\999\\brandnew_worker.exe', 'brandnew_worker.exe'],
    ]) {
      assert.ok(
        matchRuleToProcess(wechatPathRule, procPath, procName),
        `WeChat path rule must match ${procPath}`,
      );
    }

    // MuMu Hypervisor lives in a separate Program Files directory + sibling nx_device dir
    assert.ok(
      matchRuleToProcess(
        mumuPathRule,
        'C:\\Program Files\\MuMuVMMVbox\\Hypervisor\\MuMuVMMHeadless.exe',
        'MuMuVMMHeadless.exe',
      ),
      'MuMu path rule must match MuMuVMMHeadless.exe in MuMuVMMVbox',
    );
    assert.ok(
      matchRuleToProcess(
        mumuPathRule,
        'C:\\Program Files\\Netease\\MuMu\\nx_device\\12.0\\shell\\MuMuNxDevice.exe',
        'MuMuNxDevice.exe',
      ),
      'MuMu path rule must match sibling nx_device MuMuNxDevice.exe',
    );
    assert.ok(
      matchRuleToProcess(
        mumuPathRule,
        'C:\\Program Files\\Netease\\MuMu\\nx_main\\subhelper\\custom_net.exe',
        'custom_net.exe',
      ),
      'MuMu path rule must match processes under Netease\\MuMu',
    );

    // Bilibili Chinese executable name expands to companion helper & ASCII alias
    assert.ok(
      matchRuleToProcess(biliNameRule, 'C:\\Program Files\\bilibili\\bili-helper.exe', 'bili-helper.exe'),
      '哔哩哔哩.exe rule must match bili-helper.exe',
    );

    // QQNT matches external QQPlayer.exe and arbitrary plugins under %APPDATA%\Tencent\QQ\
    assert.ok(
      matchRuleToProcess(qqPathRule, 'C:\\Users\\Alice\\AppData\\Roaming\\Tencent\\QQ\\Plugin\\QQPlayer.exe', 'QQPlayer.exe'),
      'QQ path rule must match external QQPlayer.exe',
    );
    assert.ok(
      matchRuleToProcess(qqPathRule, 'C:\\Users\\Alice\\AppData\\Roaming\\Tencent\\QQ\\NT\\future_plugin.exe', 'future_plugin.exe'),
      'QQ path rule must match arbitrary plugins under Tencent\\QQ',
    );

    const cfg = buildTunConfig(
      [vless],
      [wechatPathRule, mumuPathRule, biliNameRule, qqPathRule],
      { enabled: true, defaultOutbound: 'direct', strictRoute: false, ipv4OnlyDns: true },
      'win32',
    );
    const serialized = JSON.stringify(cfg.route.rules);
    assert.ok(serialized.includes('finderlive.exe'), 'WeChat config must emit finderlive.exe');
    assert.ok(serialized.includes('WeChatOCR.exe'), 'WeChat config must emit WeChatOCR.exe');
    assert.ok(serialized.includes('xwechat'), 'WeChat config must emit xwechat path regex');
    assert.ok(serialized.includes('MuMuVMMHeadless.exe'), 'MuMu config must emit MuMuVMMHeadless.exe');
    assert.ok(serialized.includes('MuMuVMMVbox'), 'MuMu config must emit MuMuVMMVbox path regex');
    assert.ok(serialized.includes('bili-helper.exe'), 'Bilibili config must emit bili-helper.exe');
    assertCheckOk(runSingboxCheck(cfg, 'tun-expanded-companions'), 'TUN expanded companions & app-data regex config');
  });

  test('Per-rule bypassCn precedence: explicit proxy apps strictly follow proxy by default, or opt into CN direct per rule, with offline .srs rule-sets', () => {
    const [jp1] = parseClean(vlessRealityUri());
    jp1.id = 'jp-1';
    jp1.name = 'Japan-01';
    const [jp2] = parseClean(vlessRealityUri());
    jp2.id = 'jp-2';
    jp2.name = 'Japan-02';
    const [sg1] = parseClean(vlessRealityUri());
    sg1.id = 'sg-1';
    sg1.name = 'Singapore-01';
    const [sg2] = parseClean(vlessRealityUri());
    sg2.id = 'sg-2';
    sg2.name = 'Singapore-02';
    const nodes = [jp1, jp2, sg1, sg2];

    const geoipCnPath = path.join(REPO_ROOT, 'rulesets', 'geoip-cn.srs');
    const geositeCnPath = path.join(REPO_ROOT, 'rulesets', 'geosite-cn.srs');
    assert.ok(fs.existsSync(geoipCnPath) && fs.statSync(geoipCnPath).size > 1000, 'rulesets/geoip-cn.srs must exist');
    assert.ok(fs.existsSync(geositeCnPath) && fs.statSync(geositeCnPath).size > 1000, 'rulesets/geosite-cn.srs must exist');

    const rules: AppRouteRule[] = [
      {
        id: 'r-edge-strict-jp',
        enabled: true,
        label: 'Edge (All JP)',
        matchType: 'process_name',
        matchValue: 'msedge.exe',
        targetNodeId: 'country:JP',
        // bypassCn omitted / false: even Chinese domains in Edge MUST go via JP!
      },
      {
        id: 'r-discord-sg-cn-direct',
        enabled: true,
        label: 'Discord (SG + CN Direct)',
        matchType: 'process_name',
        matchValue: 'Discord.exe',
        targetNodeId: 'country:SG',
        bypassCn: true,
      },
    ];

    const cfg = buildTunConfig(
      nodes,
      rules,
      { enabled: true, defaultOutbound: 'country:SG', strictRoute: false, bypassCn: true, ipv4OnlyDns: true },
      'win32',
      { cnRuleSetPaths: { geoipCnPath, geositeCnPath } },
    );

    // 1. Offline local binary rule-sets are registered in route.rule_set
    assert.ok(Array.isArray(cfg.route.rule_set) && cfg.route.rule_set.length === 2);
    assert.ok(
      cfg.route.rule_set?.some((rs) => rs.tag === CN_GEOSITE_RULE_SET_TAG && rs.type === 'local' && rs.format === 'binary'),
      'route.rule_set must register geosite-cn binary rule-set',
    );
    assert.ok(
      cfg.route.rule_set?.some((rs) => rs.tag === CN_GEOIP_RULE_SET_TAG && rs.type === 'local' && rs.format === 'binary'),
      'route.rule_set must register geoip-cn binary rule-set',
    );

    // 2. DNS rules: Edge (strict proxy) precedes CN local-dns; Discord (bypassCn: true) follows CN local-dns
    const dnsRules = cfg.dns.rules ?? [];
    const edgeDnsIdx = dnsRules.findIndex(
      (r) => r.server === FAKEIP_DNS_TAG && JSON.stringify(r).includes('msedge.exe'),
    );
    const cnGeositeDnsIdx = dnsRules.findIndex(
      (r) => r.server === LOCAL_DNS_TAG && Array.isArray(r.rule_set) && r.rule_set.includes(CN_GEOSITE_RULE_SET_TAG),
    );
    const discordDnsIdx = dnsRules.findIndex(
      (r) => r.server === FAKEIP_DNS_TAG && JSON.stringify(r).includes('Discord.exe'),
    );
    assert.ok(edgeDnsIdx >= 0 && cnGeositeDnsIdx >= 0 && discordDnsIdx >= 0, 'all three DNS rules must exist');
    assert.ok(
      edgeDnsIdx < cnGeositeDnsIdx,
      'strict proxy app (Edge, bypassCn: false) DNS rule MUST come before CN local-dns so CN domains route overseas',
    );
    assert.ok(
      cnGeositeDnsIdx < discordDnsIdx,
      'per-rule bypassCn app (Discord) DNS rule MUST come after CN local-dns so CN domains resolve locally',
    );

    // 3. Route rules:
    //    - Edge -> auto-JP appears BEFORE global CN bypass rule
    //    - Discord scoped CN direct (with geosite-cn + geoip-cn) appears BEFORE Discord -> auto-SG
    //    - Global CN bypass rule (geosite-cn + geoip-cn -> direct) covers unmatched/default traffic
    const edgeRouteIdx = cfg.route.rules.findIndex(
      (r) => r.outbound === 'auto-JP' && JSON.stringify(r).includes('msedge.exe'),
    );
    const discordScopedCnIdx = cfg.route.rules.findIndex(
      (r) =>
        r.outbound === 'direct' &&
        r.type === 'logical' &&
        JSON.stringify(r).includes('Discord.exe') &&
        JSON.stringify(r).includes(CN_GEOIP_RULE_SET_TAG),
    );
    const discordRouteIdx = cfg.route.rules.findIndex(
      (r) => r.outbound === 'auto-SG' && JSON.stringify(r).includes('Discord.exe'),
    );
    const globalCnRuleSetIdx = cfg.route.rules.findIndex(
      (r) =>
        r.outbound === 'direct' &&
        !r.type &&
        Array.isArray(r.rule_set) &&
        r.rule_set.includes(CN_GEOIP_RULE_SET_TAG) &&
        r.rule_set.includes(CN_GEOSITE_RULE_SET_TAG),
    );
    assert.ok(edgeRouteIdx >= 0 && discordScopedCnIdx >= 0 && discordRouteIdx >= 0 && globalCnRuleSetIdx >= 0);
    assert.ok(
      edgeRouteIdx < globalCnRuleSetIdx,
      'strict proxy rule (Edge -> auto-JP) MUST precede global CN direct rule',
    );
    assert.ok(
      discordScopedCnIdx < discordRouteIdx,
      'Discord scoped CN direct rule MUST precede Discord -> auto-SG',
    );
    assert.ok(
      discordRouteIdx < globalCnRuleSetIdx,
      'explicit app rules MUST precede global CN direct fallback',
    );

    // Real sing-box binary validates the generated config AND loads both .srs files!
    assertCheckOk(runSingboxCheck(cfg, 'tun-per-rule-bypass-cn-srs'), 'TUN per-rule bypassCn + offline .srs rule-sets');

    // 4. Per-rule bypassCn works even when global bypassCn is OFF
    const localOnlyCfg = buildTunConfig(
      nodes,
      [rules[1]],
      { enabled: true, defaultOutbound: 'direct', strictRoute: false, bypassCn: false, ipv4OnlyDns: true },
      'win32',
      { cnRuleSetPaths: { geoipCnPath, geositeCnPath } },
    );
    assert.ok(
      localOnlyCfg.route.rules.some(
        (r) =>
          r.outbound === 'direct' &&
          r.type === 'logical' &&
          JSON.stringify(r).includes('Discord.exe') &&
          JSON.stringify(r).includes(CN_GEOIP_RULE_SET_TAG),
      ),
      'per-rule bypassCn must still emit scoped CN direct rules when global bypassCn is false',
    );
    assertCheckOk(runSingboxCheck(localOnlyCfg, 'tun-per-rule-only-srs'), 'TUN per-rule-only bypassCn + .srs');

    // 5. With localDnsForCn default true, geosite-cn is kept for local DNS while
    //    geoip-cn is omitted; when both bypassCn and localDnsForCn are false,
    //    route.rule_set is omitted completely.
    const defaultLocalDnsCfg = buildTunConfig(
      nodes,
      [rules[0]],
      { enabled: true, defaultOutbound: 'direct', strictRoute: false, bypassCn: false, ipv4OnlyDns: true },
      'win32',
      { cnRuleSetPaths: { geoipCnPath, geositeCnPath } },
    );
    assert.deepEqual(
      defaultLocalDnsCfg.route.rule_set?.map((r) => r.tag),
      [CN_GEOSITE_RULE_SET_TAG],
      'default localDnsForCn should register geosite-cn for DNS while omitting unused geoip-cn',
    );
    const cleanCfg = buildTunConfig(
      nodes,
      [rules[0]],
      { enabled: true, defaultOutbound: 'direct', strictRoute: false, bypassCn: false, localDnsForCn: false, ipv4OnlyDns: true },
      'win32',
      { cnRuleSetPaths: { geoipCnPath, geositeCnPath } },
    );
    assert.equal(cleanCfg.route.rule_set, undefined, 'unused rule_set entries should be omitted');

    // 6. Export/import codec preserves per-rule bypassCn in both replace and merge modes
    const json = serializeAppRules(rules, nodes);
    const replaced = parseAndMergeAppRules(json, [], nodes, 'replace');
    assert.equal(replaced.rules.find((r) => r.matchValue === 'msedge.exe')?.bypassCn, undefined);
    assert.equal(replaced.rules.find((r) => r.matchValue === 'Discord.exe')?.bypassCn, true);
    const merged = parseAndMergeAppRules(
      json,
      [{ ...rules[1], bypassCn: false }],
      nodes,
      'merge',
    );
    assert.equal(merged.rules.find((r) => r.matchValue === 'Discord.exe')?.bypassCn, true);
  });

  test('Startup blind-window inspection ignores loopback/adopt connections and identifies stale empty-process connections once TUN lookup is ready', () => {
    // Phase 1: Only loopback proxy-adopt has processPath; real TUN connections still have empty processPath.
    const duringBlindWindow = inspectTunBlindWindowConnections([
      {
        id: 'adopt-1',
        upload: 100,
        download: 200,
        start: new Date().toISOString(),
        chains: ['direct'],
        metadata: {
          network: 'tcp',
          sourceIP: '127.0.0.1',
          destinationIP: '1.2.3.4',
          destinationPort: 443,
          host: 'example.com',
          process: 'python.exe',
          processPath: 'C:\\Python312\\python.exe',
          inbound: 'in-adopt-7890',
        },
      },
      {
        id: 'wx-leaked-1',
        upload: 50,
        download: 50,
        start: new Date().toISOString(),
        chains: ['auto-SG'],
        metadata: {
          network: 'tcp',
          sourceIP: '172.19.0.1',
          destinationIP: '183.47.124.53',
          destinationPort: 80,
          host: '',
          process: '',
          processPath: '',
        },
      },
    ]);
    assert.equal(
      duringBlindWindow.processLookupReady,
      false,
      'loopback in-adopt-* connections must not mark TUN process lookup ready',
    );
    assert.deepEqual(duringBlindWindow.emptyProcessConnectionIds, ['wx-leaked-1']);

    // Phase 2: A real non-loopback TUN connection resolves its processPath -> ready to sweep stale connections!
    const afterReady = inspectTunBlindWindowConnections([
      {
        id: 'wx-leaked-1',
        upload: 50,
        download: 50,
        start: new Date().toISOString(),
        chains: ['auto-SG'],
        metadata: {
          network: 'tcp',
          sourceIP: '172.19.0.1',
          destinationIP: '183.47.124.53',
          destinationPort: 80,
          host: '',
          process: '',
          processPath: '',
        },
      },
      {
        id: 'wx-resolved-2',
        upload: 100,
        download: 500,
        start: new Date().toISOString(),
        chains: ['direct'],
        metadata: {
          network: 'tcp',
          sourceIP: '172.19.0.1',
          destinationIP: '183.47.124.53',
          destinationPort: 443,
          host: 'szshort.weixin.qq.com',
          process: 'Weixin.exe',
          processPath: 'C:\\Program Files\\Tencent\\Weixin\\Weixin.exe',
        },
      },
      {
        id: 'loopback-empty',
        upload: 0,
        download: 0,
        start: new Date().toISOString(),
        chains: ['direct'],
        metadata: {
          network: 'tcp',
          sourceIP: '127.0.0.1',
          destinationIP: '127.0.0.1',
          destinationPort: 9090,
          host: '',
          process: '',
          processPath: '',
        },
      },
    ]);
    assert.equal(afterReady.processLookupReady, true);
    assert.deepEqual(afterReady.emptyProcessConnectionIds, ['wx-leaked-1']);
  });

  test('Performance & low-resource profile: auto-detects old PCs, tunes sing-box Go memory env, persists settings, and keeps logStore lazy', async () => {
    const GIB = 1024 * 1024 * 1024;
    const oldPc = resolveRuntimePerformanceProfile(undefined, { totalMemBytes: 4 * GIB, cpuCount: 2 });
    assert.equal(isLowSpecHost({ totalMemBytes: 4 * GIB, cpuCount: 2 }), true);
    assert.equal(oldPc.effectiveMode, 'lite');
    assert.equal(oldPc.autoDetectedLite, true);
    assert.equal(oldPc.disableHardwareAcceleration, true);
    assert.equal(oldPc.enableSpareTab, false);
    assert.equal(oldPc.maxAttachedWebTabs, 1);
    assert.equal(oldPc.tabSleepMs, 3 * 60_000);
    assert.equal(oldPc.rendererProcessLimit, 3);
    assert.equal(oldPc.v8MaxOldSpaceMb, 256);
    assert.equal(oldPc.reducedVisualEffects, true);
    assert.equal(oldPc.trayDestroyWindowDelayMs, 30_000);
    assert.equal(oldPc.browserCoreIdleStopMs, 120_000);
    assert.equal(oldPc.nodeTestConcurrency, 4);
    assert.equal(oldPc.assetTestConcurrency, 4);
    assert.deepEqual(buildSingboxMemoryEnv(oldPc, 'browser'), { GOGC: '35', GOMEMLIMIT: '32MiB' });
    assert.deepEqual(buildSingboxMemoryEnv(oldPc, 'tun'), { GOGC: '35', GOMEMLIMIT: '48MiB' });

    const eightGbPc = resolveRuntimePerformanceProfile({ performanceMode: 'auto' }, { totalMemBytes: 8 * GIB, cpuCount: 8 });
    assert.equal(eightGbPc.effectiveMode, 'lite');

    const twelveGbPc = resolveRuntimePerformanceProfile({ performanceMode: 'auto' }, { totalMemBytes: 12 * GIB, cpuCount: 8 });
    assert.equal(twelveGbPc.effectiveMode, 'balanced');
    assert.equal(twelveGbPc.enableSpareTab, false, '12 GB host should skip ~80 MB always-resident spare tab');

    const modernPc = resolveRuntimePerformanceProfile({ performanceMode: 'auto' }, { totalMemBytes: 16 * GIB, cpuCount: 12 });
    assert.equal(modernPc.effectiveMode, 'balanced');
    assert.equal(modernPc.disableHardwareAcceleration, false);
    assert.equal(modernPc.enableSpareTab, false);
    assert.equal(modernPc.maxAttachedWebTabs, 2);
    assert.equal(modernPc.tabSleepMs, 15 * 60_000);
    assert.equal(modernPc.trayDestroyWindowDelayMs, 60_000);
    assert.equal(modernPc.browserCoreIdleStopMs, 180_000);
    assert.equal(modernPc.nodeTestConcurrency, 24);
    assert.equal(modernPc.assetTestConcurrency, 16);

    // Tray window release policy: protects audible tabs, downloads, and live AI sessions
    const baseTrayPolicy = {
      enabled: true,
      keepRunningInBackground: true,
      hasTray: true,
      isAutomatedRun: false,
      isForceQuitting: false,
      isVisible: false,
      hasAudibleTab: false,
      hasActiveDownload: false,
      hasRecentAgentActivity: false,
    };
    assert.equal(shouldDestroyHiddenWindowInTray(baseTrayPolicy), true);
    assert.equal(shouldDestroyHiddenWindowInTray({ ...baseTrayPolicy, enabled: false }), false);
    assert.equal(shouldDestroyHiddenWindowInTray({ ...baseTrayPolicy, isVisible: true }), false);
    assert.equal(shouldDestroyHiddenWindowInTray({ ...baseTrayPolicy, hasAudibleTab: true }), false);
    assert.equal(shouldDestroyHiddenWindowInTray({ ...baseTrayPolicy, hasActiveDownload: true }), false);
    assert.equal(shouldDestroyHiddenWindowInTray({ ...baseTrayPolicy, hasRecentAgentActivity: true }), false);

    // Rule deduplication: when geosite-cn.srs is loaded, emit compact supplemental
    // suffixes instead of duplicating all 188 fallback entries; without .srs keep full list.
    const [dedupeNode] = parseClean(vlessRealityUri());
    const geositeCnPath = path.join(REPO_ROOT, 'rulesets', 'geosite-cn.srs');
    const geoipCnPath = path.join(REPO_ROOT, 'rulesets', 'geoip-cn.srs');
    const srsCfg = buildTunConfig(
      [dedupeNode],
      [],
      { enabled: true, defaultOutbound: dedupeNode.id, strictRoute: false, bypassCn: true, ipv4OnlyDns: true },
      'win32',
      { cnRuleSetPaths: { geoipCnPath, geositeCnPath } },
    );
    const srsDirectSuffixRule = srsCfg.route.rules.find(
      (r) => r.outbound === 'direct' && Array.isArray(r.domain_suffix),
    );
    assert.equal(
      (srsDirectSuffixRule?.domain_suffix as string[] | undefined)?.length,
      CN_SUPPLEMENTAL_DOMAIN_SUFFIXES.length,
      'geosite-cn.srs mode must emit compact supplemental suffixes instead of duplicating all 188 entries',
    );
    assertCheckOk(runSingboxCheck(srsCfg, 'perf-deduped-srs'), 'deduplicated CN .srs config');

    const fallbackCfg = buildTunConfig(
      [dedupeNode],
      [],
      { enabled: true, defaultOutbound: dedupeNode.id, strictRoute: false, bypassCn: true, ipv4OnlyDns: true },
      'win32',
    );
    const fallbackDirectSuffixRule = fallbackCfg.route.rules.find(
      (r) => r.outbound === 'direct' && Array.isArray(r.domain_suffix),
    );
    assert.equal(
      (fallbackDirectSuffixRule?.domain_suffix as string[] | undefined)?.length,
      CN_BYPASS_DOMAIN_SUFFIXES.length,
      'without geosite-cn.srs, full CN_BYPASS_DOMAIN_SUFFIXES fallback must be preserved',
    );
    assert.deepEqual(buildSingboxMemoryEnv(modernPc, 'browser'), { GOGC: '50', GOMEMLIMIT: '48MiB' });
    assert.deepEqual(buildSingboxMemoryEnv(modernPc, 'tun'), { GOGC: '50', GOMEMLIMIT: '64MiB' });

    // Explicit overrides win over mode defaults
    const customLite = resolveRuntimePerformanceProfile(
      { performanceMode: 'lite', hardwareAcceleration: true, tabSleepMinutes: 0 },
      { totalMemBytes: 32 * GIB, cpuCount: 16 },
    );
    assert.equal(customLite.effectiveMode, 'lite');
    assert.equal(customLite.disableHardwareAcceleration, false);
    assert.equal(customLite.tabSleepMs, 0);

    // Browser core emits warn log level and 5m idle_timeout urltest groups to stay silent when unused
    const [jp1] = parseClean(vlessRealityUri());
    jp1.id = 'perf-jp-1';
    jp1.name = 'Japan-01';
    const [jp2] = parseClean(vlessRealityUri());
    jp2.id = 'perf-jp-2';
    jp2.name = 'Japan-02';
    const browserCfg = buildBrowserConfig([jp1, jp2], { enableCountryUrltest: true });
    assert.equal(browserCfg.log.level, 'warn');
    const urltest = browserCfg.outbounds.find((o) => o.type === 'urltest') as Record<string, unknown> | undefined;
    assert.ok(urltest);
    assert.equal(urltest.interval, '1m');
    assert.equal(urltest.idle_timeout, '5m');
    assertCheckOk(runSingboxCheck(browserCfg, 'perf-browser-warn-idle'), 'browser-core low-overhead config');

    // StateStore persists and resets performance settings cleanly
    const { StateStore } = await import('../src/main/storage/store');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prismx-perf-store-'));
    try {
      const store = new StateStore(dir);
      store.load();
      assert.equal(store.getBrowserSettings().performanceMode, 'auto');
      assert.equal(store.getBrowserSettings().releaseWindowInTray, true);
      store.setBrowserSettings({
        performanceMode: 'lite',
        hardwareAcceleration: false,
        tabSleepMinutes: 5,
        releaseWindowInTray: false,
      });
      const reloaded = new StateStore(dir);
      reloaded.load();
      assert.equal(reloaded.getBrowserSettings().performanceMode, 'lite');
      assert.equal(reloaded.getBrowserSettings().hardwareAcceleration, false);
      assert.equal(reloaded.getBrowserSettings().tabSleepMinutes, 5);
      assert.equal(reloaded.getBrowserSettings().releaseWindowInTray, false);
      reloaded.setBrowserSettings({ hardwareAcceleration: undefined, tabSleepMinutes: undefined });
      assert.equal(reloaded.getBrowserSettings().hardwareAcceleration, undefined);
      assert.equal(reloaded.getBrowserSettings().tabSleepMinutes, undefined);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }

    // logStore stays lazy with 0 subscribers and rebuilds accurately on demand
    logStore.clear();
    for (let i = 1; i <= 50; i += 1) {
      logStore.append({
        id: i,
        timestamp: new Date().toISOString(),
        source: 'tun-core',
        level: 'info',
        message: `line-${i}`,
      });
    }
    const snap = logStore.getSnapshot();
    assert.equal(snap.length, 50);
    assert.equal(snap[0].message, 'line-1');
    assert.equal(snap[49].message, 'line-50');
    logStore.clear();
  });

  test('Clash subscription usage metadata: Subscription-Userinfo headers, curl redirects, info-node/STATUS fallbacks, usage summary, and StateStore persistence', async () => {
    const GIB = 1024 ** 3;
    const nowMs = Date.UTC(2026, 11, 29, 12, 0, 0); // 2026-12-29T12:00:00Z
    const expireIn20Days = Math.floor((nowMs + 20 * 86_400_000) / 1000);
    const expireIn3Days = Math.floor((nowMs + 3 * 86_400_000) / 1000);
    const expiredYesterday = Math.floor((nowMs - 86_400_000) / 1000);

    // 1. Standard Clash Subscription-Userinfo + scientific notation + ms expire
    const std = parseSubscriptionUserInfoHeader(
      `upload=${2 * GIB}; download=${18 * GIB}; total=${100 * GIB}; expire=${expireIn20Days}`,
    );
    assert.deepEqual(std, {
      source: 'header',
      upload: 2 * GIB,
      download: 18 * GIB,
      total: 100 * GIB,
      expire: expireIn20Days,
    });

    const sci = parseSubscriptionUserInfoHeader(
      `Upload=0, Download=1.073741824e+9, Total=1.073741824e+11, Expire=${expireIn20Days * 1000}`,
    );
    assert.equal(sci?.upload, 0);
    assert.equal(sci?.download, GIB);
    assert.equal(sci?.total, 100 * GIB);
    assert.equal(sci?.expire, expireIn20Days);

    const neverExpires = parseSubscriptionUserInfoHeader(`download=${5 * GIB}; total=${50 * GIB}; expire=0`);
    assert.equal(neverExpires?.upload, 0);
    assert.equal(neverExpires?.download, 5 * GIB);
    assert.equal(neverExpires?.expire, 0);

    assert.equal(parseSubscriptionUserInfoHeader('   '), undefined);
    assert.equal(parseSubscriptionUserInfoHeader('foo=bar'), undefined);

    // 2. Content-Disposition, profile-web-page-url, profile-update-interval
    assert.equal(
      parseContentDispositionFilename("attachment; filename*=UTF-8''%E6%9C%BA%E5%9C%BA%E8%AE%A2%E9%98%85.yaml"),
      '机场订阅',
    );
    assert.equal(parseContentDispositionFilename('attachment; filename="CloudFast.yml"'), 'CloudFast');
    assert.equal(parseContentDispositionFilename('attachment; filename="sub.yaml"'), undefined);
    assert.equal(parseProfileWebPageUrl('https://panel.example.com/dashboard'), 'https://panel.example.com/dashboard');
    assert.equal(parseProfileWebPageUrl('javascript:alert(1)'), undefined);
    assert.equal(parseProfileWebPageUrl('file:///C:/Windows/win.ini'), undefined);
    assert.equal(parseProfileUpdateIntervalHours('24'), 24);

    // 3. Multi-hop curl -fsSLi header & body parsing
    const rawCurl = [
      'HTTP/1.1 302 Found',
      'Location: https://cdn.example.com/final.yaml',
      '',
      'HTTP/2 200',
      'Content-Type: text/yaml; charset=utf-8',
      `Subscription-Userinfo: upload=${GIB}; download=${9 * GIB}; total=${100 * GIB}; expire=${expireIn20Days}`,
      "Content-Disposition: attachment; filename*=UTF-8''%E9%AB%98%E9%80%9F%E6%9C%BA%E5%9C%BA.yaml",
      'Profile-Web-Page-Url: https://portal.example.com',
      'Profile-Update-Interval: 12',
      '',
      'proxies:',
      '  - { name: HK-01, type: ss, server: 1.2.3.4, port: 443 }',
    ].join('\r\n');
    const curlParsed = parseCurlResponseWithHeaders(rawCurl);
    assert.ok(curlParsed.body.startsWith('proxies:'));
    const curlMeta = extractSubscriptionHeaders((name) => curlParsed.headers[name.toLowerCase()]);
    assert.equal(curlMeta.suggestedName, '高速机场');
    assert.equal(curlMeta.webPageUrl, 'https://portal.example.com/');
    assert.equal(curlMeta.updateIntervalHours, 12);
    assert.equal(curlMeta.userInfo?.total, 100 * GIB);

    // 4. Node remark & Shadowrocket STATUS= fallbacks + merge precedence
    const remarkOnly = extractUserInfoFromNodeRemarks([
      '剩余流量：88.5 GB',
      '套餐到期：2027-01-15',
      '距离下次重置剩余：12 天',
      '香港 01',
    ]);
    assert.equal(remarkOnly?.source, 'remark');
    assert.equal(remarkOnly?.remainingBytes, Math.round(88.5 * GIB));
    assert.equal(remarkOnly?.resetDays, 12);
    assert.ok(typeof remarkOnly?.expire === 'number' && remarkOnly.expire > 0);

    const statusLine = Buffer.from(
      'STATUS=🚀↑:1.5GB,↓:18.5GB,TOT:100GB💡Expires:2027-01-15\nss://YWVzLTI1Ni1nY206cGFzcw@1.2.3.4:443#HK',
      'utf8',
    ).toString('base64');
    const fromBody = extractUserInfoFromRawBody(statusLine);
    assert.equal(fromBody?.upload, Math.round(1.5 * GIB));
    assert.equal(fromBody?.download, Math.round(18.5 * GIB));
    assert.equal(fromBody?.total, 100 * GIB);

    // Header quota stays authoritative, while resetDays from remarks enriches it
    const merged = mergeSubscriptionUserInfo(std, remarkOnly);
    assert.equal(merged?.source, 'header');
    assert.equal(merged?.total, 100 * GIB);
    assert.equal(merged?.resetDays, 12);

    // 5. Usage summary calculations & tones
    const normalSum = computeSubscriptionUsageSummary(merged, nowMs);
    assert.equal(normalSum.hasQuotaBar, true);
    assert.equal(normalSum.usedBytes, 20 * GIB);
    assert.equal(normalSum.remainingBytes, 80 * GIB);
    assert.equal(Math.round(normalSum.usedPercent ?? 0), 20);
    assert.equal(normalSum.tone, 'normal');
    assert.equal(normalSum.expireStatus, 'active');
    assert.equal(normalSum.daysLeft, 20);

    const warnSum = computeSubscriptionUsageSummary(
      { upload: 10 * GIB, download: 70 * GIB, total: 100 * GIB, expire: expireIn3Days, source: 'header' },
      nowMs,
    );
    assert.equal(warnSum.tone, 'warn');
    assert.equal(warnSum.expireStatus, 'soon');
    assert.equal(warnSum.daysLeft, 3);

    const overSum = computeSubscriptionUsageSummary(
      { upload: 10 * GIB, download: 95 * GIB, total: 100 * GIB, expire: expiredYesterday, source: 'header' },
      nowMs,
    );
    assert.equal(overSum.remainingBytes, 0);
    assert.equal(overSum.exceededBytes, 5 * GIB);
    assert.equal(overSum.usedPercentClamped, 100);
    assert.equal(overSum.tone, 'danger');
    assert.equal(overSum.expireStatus, 'expired');

    const unlimitedSum = computeSubscriptionUsageSummary(
      { upload: GIB, download: 4 * GIB, total: 0, expire: 0, source: 'header' },
      nowMs,
    );
    assert.equal(unlimitedSum.unlimitedTraffic, true);
    assert.equal(unlimitedSum.hasQuotaBar, false);
    assert.equal(unlimitedSum.usedBytes, 5 * GIB);
    assert.equal(unlimitedSum.expireStatus, 'never');

    // 6. StateStore preserves Subscription.userInfo and webPageUrl across restarts
    const { StateStore } = await import('../src/main/storage/store');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prismx-sub-userinfo-'));
    try {
      const store = new StateStore(dir);
      store.load();
      store.setSubscriptions([
        {
          id: 'sub_test1',
          name: '高速机场',
          url: 'https://sub.example.com/token',
          nodeCount: 12,
          updatedAt: nowMs,
          userInfo: merged,
          webPageUrl: 'https://portal.example.com/',
          updateIntervalHours: 12,
        },
      ]);
      const reloaded = new StateStore(dir);
      reloaded.load();
      const saved = reloaded.getSubscriptions()[0];
      assert.equal(saved?.userInfo?.total, 100 * GIB);
      assert.equal(saved?.userInfo?.download, 18 * GIB);
      assert.equal(saved?.userInfo?.resetDays, 12);
      assert.equal(saved?.webPageUrl, 'https://portal.example.com/');
      assert.equal(saved?.updateIntervalHours, 12);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('CountryAutoGuard & CountryHealthMonitor: immediate failover on timeout, 400ms degraded latency switch, stale-socket cleanup, and out-of-pool rescue', async () => {
    // 1. Log failure extraction ignores direct/block and classifies timeout vs transport
    const timeoutHit = extractFailingProxyOutboundFromLogLine(
      '[2026-12-29T14:57:08.376Z] [stderr] +0800 ERROR [1964465620 5.1s] connection: open connection to 1.2.3.4:443 using outbound/vless[out-sg_01]: dial tcp 5.6.7.8:443: i/o timeout',
    );
    assert.deepEqual(timeoutHit, {
      protocol: 'vless',
      tag: 'out-sg_01',
      nodeId: 'sg_01',
      reason: 'dial tcp 5.6.7.8:443: i/o timeout',
      severity: 'timeout',
    });

    const eofHit = extractFailingProxyOutboundFromLogLine(
      '+0800 2026-12-29 22:51:15 ERROR [3232] connection: open connection to example.com:443 using outbound/vless[out-sg_01]: EOF',
    );
    assert.equal(eofHit?.severity, 'transport');
    assert.equal(eofHit?.nodeId, 'sg_01');

    assert.equal(
      extractFailingProxyOutboundFromLogLine(
        '+0800 ERROR [123] connection: open connection to 1.2.3.4:443 using outbound/direct[direct]: dial tcp 1.2.3.4:443: i/o timeout',
      ),
      null,
      'direct outbound timeouts must never trigger proxy failover',
    );

    const tracker = new OutboundFailureTracker(15_000, 2);
    assert.equal(tracker.recordFailure('out-sg_01', 'transport', 1000), false);
    assert.equal(tracker.recordFailure('out-sg_01', 'transport', 4000), true);
    assert.equal(tracker.recordFailure('out-sg_02', 'timeout', 5000), true);

    // 2. latestProxyDelayMs must NOT mask a fresh timeout (delay: 0) with stale history
    assert.equal(latestProxyDelayMs({ history: [{ delay: 110 }, { delay: 0 }] }), null);
    assert.equal(isLatestProxyProbeFailed({ history: [{ delay: 110 }, { delay: 0 }] }), true);
    assert.equal(latestProxyDelayMs({ history: [{ delay: 0 }, { delay: 145 }] }), 145);
    assert.equal(isLatestProxyProbeFailed({ history: [{ delay: 0 }, { delay: 145 }] }), false);

    // 3. Degraded 400ms incumbent switches to 330ms challenger (>= 15% & >= 50ms),
    //    while 400ms vs 385ms does not flap unnecessarily
    const [sgSlow] = parseClean(vlessRealityUri());
    sgSlow.id = 'sg-400';
    sgSlow.name = 'Singapore-400';
    sgSlow.latencyMs = 400;
    sgSlow.ewmaLatencyMs = 400;
    const [sgBetter] = parseClean(vlessRealityUri());
    sgBetter.id = 'sg-330';
    sgBetter.name = 'Singapore-330';
    sgBetter.latencyMs = 330;
    sgBetter.ewmaLatencyMs = 330;
    const [sgNear] = parseClean(vlessRealityUri());
    sgNear.id = 'sg-385';
    sgNear.name = 'Singapore-385';
    sgNear.latencyMs = 385;
    sgNear.ewmaLatencyMs = 385;
    assert.equal(pickBestNodeWithHysteresis([sgSlow, sgBetter], sgSlow.id)?.id, sgBetter.id);
    assert.equal(pickBestNodeWithHysteresis([sgSlow, sgNear], sgSlow.id)?.id, sgSlow.id);

    // 4. CountryAutoGuard: 400ms live latency triggers retest -> switches -> drops stale sockets -> syncs delays
    const sgPool = Array.from({ length: 12 }, (_, idx) => {
      const [n] = parseClean(vlessRealityUri());
      return {
        ...n,
        id: `sg-${String(idx + 1).padStart(2, '0')}`,
        name: `Singapore-${String(idx + 1).padStart(2, '0')}`,
        localPort: 28500 + idx,
        latencyMs: 410 + idx * 10,
        ewmaLatencyMs: 410 + idx * 10,
      };
    });
    let activeNow = 'out-sg-01';
    let sg01History = [{ delay: 400 }];
    let sg02History = [{ delay: 390 }];
    let delayTests = 0;
    let staleCleanups = 0;
    let syncedUpdates = new Map<string, ProxyNode>();
    let nowClock = 1_000_000;

    const fakeEndpoint = { port: 19999, secret: 'test' };
    const guard = new CountryAutoGuard({
      api: {
        fetchProxies: async () => ({
          'auto-SG': {
            type: 'Selector',
            now: 'auto-SG-urltest',
            all: ['auto-SG-urltest', 'out-sg-01', 'out-sg-02'],
          },
          'auto-SG-urltest': {
            type: 'URLTest',
            now: activeNow,
            all: ['out-sg-01', 'out-sg-02'],
          },
          'out-sg-01': { type: 'VLESS', history: sg01History },
          'out-sg-02': { type: 'VLESS', history: sg02History },
        }),
        testGroupDelay: async () => {
          delayTests += 1;
          // Simulate sing-box measuring out-sg-01 = 420ms, out-sg-02 = 165ms and switching urltest.now
          sg01History = [{ delay: 420 }];
          sg02History = [{ delay: 165 }];
          activeNow = 'out-sg-02';
          return { 'out-sg-01': 420, 'out-sg-02': 165 };
        },
        selectProxy: async () => true,
        closeStaleGroupConnections: async (_ep, _group, activeTag) => {
          assert.equal(activeTag, 'out-sg-02');
          staleCleanups += 1;
          return 3;
        },
      },
      getEndpoints: () => ({ tun: fakeEndpoint, browser: null }),
      getNodes: () => sgPool,
      onLiveDelaysSynced: (u) => {
        syncedUpdates = u;
      },
      now: () => nowClock,
    });

    await guard.pollNow();
    assert.equal(delayTests, 1, '400ms active node must trigger immediate Clash API retest');
    assert.equal(staleCleanups, 1, 'switching off 400ms node must close stale slow connections');
    assert.equal(syncedUpdates.get('sg-02')?.latencyMs, 165);
    assert.equal(syncedUpdates.get('sg-01')?.latencyMs, 420);

    // 5. Reactive timeout log triggers immediate failover even during normal operation,
    //    and triggers out-of-pool rescue when entire pool is degraded/dead
    nowClock += 60_000;
    let poolDegradedCountry: string | null = null;
    let timeoutActive = 'out-sg-01';
    let t01Hist = [{ delay: 120 }];
    let t02Hist = [{ delay: 140 }];
    let timeoutRetests = 0;
    const timeoutGuard = new CountryAutoGuard({
      api: {
        fetchProxies: async () => ({
          'auto-SG': {
            type: 'Selector',
            now: 'auto-SG-urltest',
            all: ['auto-SG-urltest', 'out-sg-01', 'out-sg-02'],
          },
          'auto-SG-urltest': {
            type: 'URLTest',
            now: timeoutActive,
            all: ['out-sg-01', 'out-sg-02'],
          },
          'out-sg-01': { type: 'VLESS', history: t01Hist },
          'out-sg-02': { type: 'VLESS', history: t02Hist },
        }),
        testGroupDelay: async () => {
          timeoutRetests += 1;
          t01Hist = [{ delay: 120 }, { delay: 0 }];
          t02Hist = [{ delay: 430 }];
          timeoutActive = 'out-sg-02';
          return { 'out-sg-02': 430 };
        },
        selectProxy: async () => true,
        closeStaleGroupConnections: async () => 2,
      },
      getEndpoints: () => ({ tun: fakeEndpoint, browser: null }),
      getNodes: () => sgPool,
      onPoolDegraded: (code) => {
        poolDegradedCountry = code;
      },
      now: () => nowClock,
    });

    // Check buildCountryGroupStatuses does not mask delay:0 with old testedLatencyMs
    const outcome = await timeoutGuard.retestAndFailoverGroup('tun', 'auto-SG', 'timeout-log', 'out-sg-01');
    assert.equal(timeoutRetests, 1);
    assert.equal(outcome.switched, true);
    assert.equal(outcome.afterNodeTag, 'out-sg-02');
    assert.equal(outcome.closedConnections, 2);
    assert.equal(outcome.triggeredOutOfPool, true, '430ms pool with external SG candidates must trigger out-of-pool rescue');
    assert.equal(poolDegradedCountry, 'SG');

    // 6. Manual pinned mode must never be overridden by CountryAutoGuard
    let manualTests = 0;
    const manualGuard = new CountryAutoGuard({
      api: {
        fetchProxies: async () => ({
          'auto-SG': {
            type: 'Selector',
            now: 'out-sg-01',
            all: ['auto-SG-urltest', 'out-sg-01', 'out-sg-02'],
          },
          'auto-SG-urltest': {
            type: 'URLTest',
            now: 'out-sg-02',
            all: ['out-sg-01', 'out-sg-02'],
          },
          'out-sg-01': { type: 'VLESS', history: [{ delay: 480 }] },
          'out-sg-02': { type: 'VLESS', history: [{ delay: 120 }] },
        }),
        testGroupDelay: async () => {
          manualTests += 1;
          return {};
        },
        selectProxy: async () => true,
        closeStaleGroupConnections: async () => 0,
      },
      getEndpoints: () => ({ tun: fakeEndpoint, browser: null }),
      getNodes: () => sgPool,
      now: () => nowClock,
    });
    await manualGuard.pollNow();
    assert.equal(manualTests, 0, 'manual pinned country selector must not be auto-retested or overridden');

    // 7. CountryHealthMonitor failover wakes browser-core on demand, prioritizes
    //    external nodes outside the 10-node pool, and upgrades a degraded 400ms TUN pool
    let monitorNodes: ProxyNode[] = Array.from({ length: 15 }, (_, idx) => {
      const [n] = parseClean(vlessRealityUri());
      return {
        ...n,
        id: `sg-${String(idx + 1).padStart(2, '0')}`,
        name: `Singapore-${String(idx + 1).padStart(2, '0')}`,
        localPort: 28600 + idx,
        latencyMs: idx < 10 ? 420 + idx * 10 : 600 + idx * 10,
        ewmaLatencyMs: idx < 10 ? 420 + idx * 10 : 600 + idx * 10,
        lastTestedAt: nowClock - 30_000,
      };
    });
    let browserRunning = false;
    let ensureCalls = 0;
    let tunReloads = 0;
    const monitor = new CountryHealthMonitor({
      getNodes: () => monitorNodes,
      mergeNodes: (u) => {
        monitorNodes = monitorNodes.map((n) => u.get(n.id) ?? n);
        return monitorNodes;
      },
      getActiveTargets: () => ({ tabNodeIds: [], appRules: [], defaultOutbound: 'country:SG' }),
      isBrowserCoreRunning: () => browserRunning,
      ensureProbeReady: async () => {
        ensureCalls += 1;
        browserRunning = true;
        return true;
      },
      isManualTestRunning: () => false,
      probeNode: async (node) => {
        // External backup sg-14 (outside sg-01..sg-10) is 150ms while running pool is 420ms+
        const latencyMs = node.id === 'sg-14' ? 150 : 420;
        return {
          ...node,
          latencyMs,
          ewmaLatencyMs: latencyMs,
          testError: undefined,
          lastTestedAt: nowClock,
        };
      },
      onNodesUpdated: async ({ tunTargetChanged }) => {
        if (tunTargetChanged) tunReloads += 1;
      },
      tunMemberSwapCooldownMs: 0,
    });
    monitor.syncTunState(monitorNodes, [], 'country:SG');

    const failRes = await monitor.checkNow('failover', 'SG');
    assert.equal(ensureCalls, 1, 'failover check must wake browser-core on demand when asleep');
    assert.equal(failRes.tunTargetChanged, true, 'discovering 150ms backup outside 420ms pool must upgrade TUN auto-SG');
    assert.equal(tunReloads, 1);
  });
});
