import type { DeviceState } from './types';

/** Only local development may send data without TLS. Treat user input and
 * the server's optional "open after upload" link as untrusted URLs. */
export function webAddress(text: unknown): URL | null {
  if (typeof text !== 'string' || text.length > 4096 || !/^https?:\/\//i.test(text.trim()) || /[\\\u0000-\u001f]/.test(text)) return null;
  try {
    const url = new URL(text.trim());
    if (url.username || url.password) return null;
    if (url.protocol === 'https:') return url;
    return url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ? url : null;
  } catch {
    return null;
  }
}

/** The base is persisted. Keep credentials, queries and fragments out of it. */
export function apiEndpoint(text: unknown): string | null {
  const url = webAddress(text);
  if (!url || /[?#]/.test(url.href)) return null;
  return url.href.replace(/\/+$/, '');
}

/** Never forward a claim, token request or upload to a redirect target. */
export const transferOptions = Object.freeze({
  credentials: 'omit',
  redirect: 'error',
  referrerPolicy: 'no-referrer',
  cache: 'no-store',
} as const);

/** Match the upper bound enforced by read_capture_file_chunk on Windows. */
export function validChunkSize(size: unknown): size is number {
  return typeof size === 'number' && Number.isSafeInteger(size) && size > 0 && size <= 16 * 1024 * 1024;
}

export const hasPairedDevice = (device: Partial<DeviceState> | null | undefined): device is DeviceState =>
  Boolean(device && typeof device.deviceId === 'string' && device.deviceId.trim() &&
    typeof device.publicKey === 'string' && device.publicKey.trim() &&
    typeof device.apiBaseUrl === 'string' && apiEndpoint(device.apiBaseUrl) === device.apiBaseUrl);

/** Pairings from earlier versions used the API address in settings.
 * Once bound, a change of destination needs a new pairing. */
export function pairedDevice(raw: Partial<DeviceState> | null, configured: string): DeviceState | null {
  const apiBaseUrl = apiEndpoint(raw?.apiBaseUrl === undefined ? configured : raw.apiBaseUrl);
  const device = raw && apiBaseUrl && apiBaseUrl === configured ? { ...raw, apiBaseUrl } : null;
  if (!hasPairedDevice(device)) return null;
  return { deviceId: device.deviceId.trim(), publicKey: device.publicKey.trim(), apiBaseUrl: device.apiBaseUrl };
}
