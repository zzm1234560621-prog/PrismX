import type { ElectronAPI } from '../../shared/types';

/**
 * The preload bridge (`contextBridge.exposeInMainWorld('api', ...)`).
 *
 * Captured once at module load: the preload script always runs before the
 * renderer bundle, so `window.api` is present by the time any module here is
 * evaluated. `hasApi()` exists so the shell can render a readable error instead
 * of crashing when the bundle is opened in a plain browser (e.g. Vite preview).
 */
const bridge = (window as unknown as { api?: ElectronAPI }).api;

export function hasApi(): boolean {
  return typeof bridge === 'object' && bridge !== null;
}

/** Typed handle for the preload bridge. Only use after `hasApi()` returned true. */
export const api = bridge as ElectronAPI;

/** Virtual `nodeId` values understood by the main process. */
export const DIRECT_NODE_ID = 'direct';
export const BLOCK_NODE_ID = 'block';

/** Virtual start page owned by the React shell (never loaded in a WebContentsView). */
export const HOME_URL = 'about:home';
export const HOME_TITLE = '新标签页';

/** App route rule match types, in display order. */
export const MATCH_TYPE_LABELS: Record<'process_name' | 'process_path', string> = {
  process_name: '进程名',
  process_path: '完整路径',
};
