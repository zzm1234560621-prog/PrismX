import type { ProxyNode } from './types';

export type NodeSecurityWarning = 'skip-tls-verify' | 'unencrypted-transport';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function isLoopbackServer(server: string | undefined | null): boolean {
  const clean = (server ?? '').trim().toLowerCase();
  if (!clean) return false;
  return LOOPBACK_HOSTS.has(clean) || clean.startsWith('127.');
}

/**
 * Advisory security checks for a proxy node.
 *
 * Strictly informational: PrismX never refuses or strips user-configured nodes;
 * UI callers surface these warnings so users stay aware of insecure links.
 */
export function getNodeSecurityWarnings(node: ProxyNode): NodeSecurityWarning[] {
  const warnings: NodeSecurityWarning[] = [];
  const outbound = (node?.singboxOutbound ?? {}) as Record<string, unknown>;
  const tls =
    outbound.tls && typeof outbound.tls === 'object' && !Array.isArray(outbound.tls)
      ? (outbound.tls as Record<string, unknown>)
      : undefined;

  if (tls?.insecure === true) {
    warnings.push('skip-tls-verify');
  }

  if (!isLoopbackServer(node?.server)) {
    const tlsEnabled = tls?.enabled === true;
    if (
      (node?.protocol === 'http' ||
        node?.protocol === 'socks' ||
        node?.protocol === 'vless' ||
        node?.protocol === 'vmess' ||
        node?.protocol === 'trojan') &&
      !tlsEnabled
    ) {
      warnings.push('unencrypted-transport');
    }
  }

  return warnings;
}
