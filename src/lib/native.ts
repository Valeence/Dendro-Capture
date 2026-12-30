// Thin wrapper around the Tauri bridge. In a plain browser (`npm run dev:web`) there is no backend, so
// `invoke` falls back to the preview stubs in preview.ts, which answer a few read-only commands and reject
// the rest. The interface then shows its empty states.
import { convertFileSrc, invoke as tauriInvoke } from '@tauri-apps/api/core';
import { previewInvoke } from './preview';

export const isTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

export const invoke = <T,>(command: string, args?: Record<string, unknown>): Promise<T> =>
  isTauri ? tauriInvoke<T>(command, args) : previewInvoke<T>(command);

/**
 * Converts a local file path to an asset protocol URL the webview can load. `rev` is appended as a query
 * parameter to bypass the cache after the file has been rewritten.
 */
export const fileUrl = (path?: string | null, rev?: number): string | undefined => {
  if (!path) return undefined;
  if (!isTauri) return path;
  try {
    const url = convertFileSrc(path);
    return rev ? `${url}?v=${rev}` : url;
  } catch {
    return undefined;
  }
};
