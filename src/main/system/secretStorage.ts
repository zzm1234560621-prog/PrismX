import type { SecretStorageInfo } from '../../shared/types';

/**
 * Describes how node credentials are encrypted at rest on this host.
 *
 * Electron's `safeStorage` reports itself as available on Linux even when no secret service
 * is running: it then selects the `basic_text` backend, which "encrypts" with a hard-coded
 * password. Anything stored that way can be recovered by any process running as the same
 * user, so the UI must not present it as keychain-grade protection. On macOS and Windows
 * the backend is always the OS keychain / DPAPI, so only Linux needs the extra check.
 */
export function describeSecretStorage(input: {
  platform: NodeJS.Platform;
  available: boolean;
  backend?: string | null;
}): SecretStorageInfo {
  const available = Boolean(input.available);
  const rawBackend = typeof input.backend === 'string' ? input.backend.trim() : '';
  const backend = rawBackend || defaultBackend(input.platform, available);
  return {
    available,
    backend,
    insecure: available && backend === 'basic_text',
  };
}

function defaultBackend(platform: NodeJS.Platform, available: boolean): string {
  if (!available) return 'none';
  if (platform === 'darwin') return 'keychain';
  if (platform === 'win32') return 'dpapi';
  return 'unknown';
}
