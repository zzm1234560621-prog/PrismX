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
import { TUN_GATEWAY_ADDRESS, TUN_INBOUND_TAG, TUN_INTERFACE_NAME, TUN_MTU, buildBrowserConfig, buildTunConfig, stringifySingboxConfig } from '../src/main/core/configBuilder.ts';
// @ts-ignore -- runtime extension required by Node's native TS loader
import { allocateLocalPort, decodeBase64Flexible, parseProxyInput } from '../src/main/parsers/proxyParser.ts';
// @ts-ignore -- runtime extension required by Node's native TS loader
import type { AppRouteRule, ProxyNode, ProxyProtocol, TunSettings } from '../src/shared/types.ts';

// ---------------------------------------------------------------------------
// Environment helpers
// ---------------------------------------------------------------------------

/** Locate the repository root from cwd or the entry script path. */
function resolveRepoRoot(): string {
  const starts: string[] = [process.cwd()];
  const entry = process.argv[1];
  if (entry) starts.push(path.dirname(path.resolve(entry)));

  for (const start of starts) {
    let dir = start;
    for (let depth = 0; depth < 8; depth += 1) {
      if (fs.existsSync(path.join(dir, 'bin', 'sing-box.exe'))) return dir;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  throw new Error(`Unable to locate repository root (bin/sing-box.exe) from ${process.cwd()}`);
}

const REPO_ROOT = resolveRepoRoot();
const SINGBOX_BIN = path.join(REPO_ROOT, 'bin', 'sing-box.exe');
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
      assert.equal(tunInbound.interface_name, TUN_INTERFACE_NAME);
      assert.deepEqual(tunInbound.address, [TUN_GATEWAY_ADDRESS]);
      assert.equal(tunInbound.mtu, TUN_MTU);
      assert.equal(tunInbound.auto_route, true);
      assert.equal(tunInbound.strict_route, true);
      assert.equal(tunInbound.stack, 'system');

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

      // Detoured DNS: one udp server per referenced node, plus per-app DNS rules.
      const dnsTags = config.dns.servers.map((entry) => entry.tag);
      assert.ok(dnsTags.includes(`dns-${vmess.id}`));
      assert.ok(dnsTags.includes(`dns-${vless.id}`));
      assert.ok(dnsTags.includes(`dns-${unused.id}`));
      assert.equal(dnsTags.includes(`dns-${trojan.id}`), false);
      const detoured = config.dns.servers.find((entry) => entry.tag === `dns-${vmess.id}`);
      assert.ok(detoured);
      assert.equal(detoured.type, 'udp');
      assert.equal(detoured.detour, `out-${vmess.id}`);
      assert.ok(config.dns.rules);
      assert.deepEqual(
        config.dns.rules.map((rule) => rule.server),
        [`dns-${vmess.id}`, `dns-${vless.id}`, `dns-${unused.id}`]
      );
      assert.equal(config.dns.final, `dns-${vmess.id}`);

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
      assert.ok(
        config.route.rules.some((rule) => rule.protocol === 'dns' && rule.action === 'hijack-dns')
      );
      assert.ok(config.route.rules.some((rule) => rule.ip_is_private === true && rule.outbound === 'direct'));

      assertCheckOk(runSingboxCheck(config, 'tun-per-app'), 'TUN config');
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

    if (SINGBOX_AVAILABLE) {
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
      assert.equal(tunCfg.route.final, `out-${parsed[3].id}`);
      const check = runSingboxCheck(tunCfg, 'tun-country');
      assertCheckOk(check, 'tun country config');
    }
  });
});
