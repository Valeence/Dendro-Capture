import { clamp, errorMessage, prefersReducedMotion } from '@dendro/lib/util';
export { clamp, errorMessage, prefersReducedMotion };
import type { CaptureMeta, CaptureMode, MediaKind, WindowContext } from './types';

/**
 * Reads a JSON value from localStorage. Returns `fallback` when the key is missing or unparsable, or when
 * the stored value is not of the same kind (array or object) as the fallback.
 */
export const loadJson = <T,>(key: string, fallback: T): T => {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === null || parsed === undefined) return fallback;
    if (Array.isArray(fallback)) return (Array.isArray(parsed) ? parsed : fallback) as T;
    if (typeof fallback === 'object' && fallback !== null) {
      return typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as T) : fallback;
    }
    return parsed as T;
  } catch {
    return fallback;
  }
};

export const saveJson = (key: string, value: unknown) => {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (error) {
    console.warn(`Could not persist ${key}`, error);
  }
};

export const wait = (ms: number): Promise<void> => new Promise((resolve) => window.setTimeout(resolve, ms));

/** Rejects with `message` if `promise` has not settled within `ms`. The operation itself is not cancelled. */
export const withTimeout = async <T,>(promise: Promise<T>, ms: number, message: string): Promise<T> => {
  let timer: number | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = window.setTimeout(() => reject(new Error(message)), ms);
      }),
    ]);
  } finally {
    if (timer !== null) window.clearTimeout(timer);
  }
};

/** Returns a copy of `record` without `key`. */
export const withoutKey = <T,>(record: Record<string, T>, key: string): Record<string, T> => {
  const next = { ...record };
  delete next[key];
  return next;
};

export const base64ToBytes = (base64: string): Uint8Array => {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
};

export const sha256Hex = async (bytes: Uint8Array): Promise<string> => {
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
};

/**
 * Builds a data URL for base64 image data. Without `mimeType`, JPEG data is recognized by its signature
 * (compressed captures can be JPEG) and anything else is treated as PNG.
 */
export const dataUrl = (base64: string, mimeType?: string): string =>
  `data:${mimeType ?? (base64.startsWith('/9j/') ? 'image/jpeg' : 'image/png')};base64,${base64}`;

export const isVideo = (capture?: Pick<CaptureMeta, 'mediaKind'> | null): boolean => capture?.mediaKind === 'video';

const mediaExtension = (mediaKind: MediaKind): string => (mediaKind === 'video' ? 'mp4' : 'png');

/** Unique capture id: a millisecond timestamp followed by a random suffix. */
export const captureId = (date = new Date()): string => `${date.getTime()}-${Math.random().toString(36).slice(2, 10)}`;

/** Removes empty parts and whitespace around the `+` separators of a shortcut string. */
export const normalizedShortcut = (value: string): string =>
  value
    .split('+')
    .map((part) => part.trim())
    .filter(Boolean)
    .join('+');

const shortcutBaseKey = (event: KeyboardEvent): string | null => {
  if (['Alt', 'Control', 'Shift', 'Meta'].includes(event.key)) return null;
  if (/^Key[A-Z]$/.test(event.code)) return event.code.slice(3);
  if (/^Digit[0-9]$/.test(event.code)) return event.code.slice(5);
  if (/^Numpad[0-9]$/.test(event.code)) return event.code;
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(event.key)) return event.key.toUpperCase();
  switch (event.key) {
    case ' ':
    case 'Spacebar':
      return 'Space';
    case 'ArrowUp':
    case 'ArrowRight':
    case 'ArrowDown':
    case 'ArrowLeft':
    case 'Backspace':
    case 'Delete':
    case 'Enter':
    case 'Tab':
    case 'Home':
    case 'End':
    case 'PageUp':
    case 'PageDown':
    case 'PrintScreen':
      return event.key;
    default:
      return event.key.length === 1 ? event.key.toUpperCase() : event.key;
  }
};

/**
 * Builds a shortcut string such as `Ctrl+Shift+A` from a key event, or returns null when the key is not
 * usable. A modifier is required unless the key is a function key or PrintScreen. Letters and digits are
 * named by physical key position (`event.code`), which is how global shortcuts are registered. With
 * `printed`, letters use the character produced by the keyboard layout instead (Ctrl+Z stays Ctrl+Z on
 * AZERTY), for shortcuts the app matches itself.
 */
export const shortcutFromKeyboardEvent = (event: KeyboardEvent, printed = false): string | null => {
  let key = shortcutBaseKey(event);
  if (!key) return null;
  if (printed && /^[a-z]$/i.test(event.key)) key = event.key.toUpperCase();
  const parts: string[] = [];
  if (event.ctrlKey) parts.push('Ctrl');
  if (event.metaKey) parts.push('Meta');
  if (event.altKey) parts.push('Alt');
  if (event.shiftKey) parts.push('Shift');
  const standalone = /^F([1-9]|1[0-9]|2[0-4])$/.test(key) || key === 'PrintScreen';
  if (parts.length === 0 && !standalone) return null;
  return [...parts, key].join('+');
};

/** Matches a key event against an in-app shortcut (undo and redo in the editors). Repeat events match too. */
export const matchesShortcut = (event: KeyboardEvent, shortcut: string): boolean => {
  const pressed = shortcutFromKeyboardEvent(event, true);
  return Boolean(pressed) && pressed!.toLowerCase() === normalizedShortcut(shortcut).toLowerCase();
};

/** Whether the event target is a text field, which keeps its own key handling, including undo. */
export const isTypingTarget = (target: EventTarget | null): boolean => {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable || target.tagName === 'TEXTAREA') return true;
  if (target.tagName !== 'INPUT') return false;
  return !['range', 'checkbox', 'radio', 'color', 'button', 'submit'].includes((target as HTMLInputElement).type);
};

const slug = (value: string | null | undefined, fallback: string): string => {
  const clean = (value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  return clean || fallback;
};

const pad = (value: number): string => String(value).padStart(2, '0');

const validDate = (date: Date): Date => (Number.isFinite(date.getTime()) ? date : new Date());

/** Builds a file name such as `dendrocapture_2026-11-16_14-30-05_brave.png`, which sorts by time. */
export const captureFileName = (
  date: Date,
  source: { mode?: CaptureMode; mediaKind?: MediaKind; appName?: string | null },
): string => {
  const d = validDate(date);
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
  const from = slug(source.appName, source.mode === 'fullscreen' ? 'screen' : 'area');
  return `dendrocapture_${stamp}_${from}.${mediaExtension(source.mediaKind === 'video' ? 'video' : 'image')}`;
};

/** The capture's stored file name, or one generated from its date and source. */
export const captureSourceName = (capture: CaptureMeta): string =>
  capture.sourceName || captureFileName(new Date(capture.capturedAt), capture);

/** Library subfolder for a capture date, such as `2026-11`. */
export const captureMonthFolder = (date: Date): string => {
  const d = validDate(date);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
};

/** Google Drive day folder name, such as `dendrocapture-2026-11-16`. */
export const captureDayFolderName = (date: Date): string => {
  const d = validDate(date);
  return `dendrocapture-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

/** Seconds since the Unix epoch for an ISO date, or undefined when the date is invalid. */
export const unixSeconds = (iso: string): number | undefined => {
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : undefined;
};

/** Formats a duration as `m:ss`, or as `Ns` under a minute. */
export const durationLabel = (durationMs?: number): string => {
  const totalSeconds = Math.max(0, Math.round((durationMs || 0) / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes > 0 ? `${minutes}:${pad(seconds)}` : `${seconds}s`;
};

/** Formats a playback position in seconds as `m:ss`. */
export const mediaTimeLabel = (secondsValue?: number): string => {
  const total = Math.max(0, Math.floor(Number.isFinite(secondsValue || 0) ? secondsValue || 0 : 0));
  return `${Math.floor(total / 60)}:${pad(total % 60)}`;
};

/**
 * Human-readable file size in the interface language: `350 KB` and `1.2 MB` in English, `350 Ko` and
 * `1,2 Mo` in French. Values are divided by 1024 once they reach 1000, so they stay under four digits.
 */
export const fileSizeLabel = (bytes: number, language: 'en' | 'fr' = 'en'): string => {
  if (!bytes) return '';
  const units = language === 'fr' ? ['o', 'Ko', 'Mo', 'Go'] : ['B', 'KB', 'MB', 'GB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = unit >= 2 && value < 10 ? 1 : 0;
  const number = new Intl.NumberFormat(language === 'fr' ? 'fr-FR' : 'en-GB', {
    maximumFractionDigits: digits,
    minimumFractionDigits: 0,
  }).format(unit === 1 ? Math.max(1, Math.round(value)) : value);
  return `${number} ${units[unit]}`;
};

/** File format label (PNG, JPEG, MP4), taken from the file extension when there is one. */
export const formatLabel = (capture: { filePath?: string; mimeType?: string; mediaKind?: MediaKind }): string => {
  const extension = capture.filePath?.split('.').pop()?.toLowerCase();
  if (extension === 'jpg' || extension === 'jpeg') return 'JPEG';
  if (extension) return extension.toUpperCase();
  if (capture.mimeType === 'image/jpeg') return 'JPEG';
  return capture.mediaKind === 'video' ? 'MP4' : 'PNG';
};

/** Whether a capture is large enough for the interface to suggest compressing it. */
export const isHeavy = (capture: { fileSize: number; mediaKind?: MediaKind }): boolean =>
  capture.fileSize > (capture.mediaKind === 'video' ? 25 : 2) * 1024 * 1024;

/** Normalizes foreground window info from the backend: strips NUL characters, trims and caps lengths. */
export const cleanContext = (value: WindowContext | null | undefined): WindowContext | null => {
  const appName = String(value?.appName || '').replace(/\0/g, '').trim().slice(0, 120);
  const windowTitle = String(value?.windowTitle || '').replace(/\0/g, '').trim().slice(0, 260);
  return appName || windowTitle ? { appName: appName || undefined, windowTitle: windowTitle || undefined } : null;
};

/** Whether window info describes one of Dendro Capture's own windows. */
export const isOwnWindowContext = (value: WindowContext | null | undefined): boolean => {
  const combined = `${value?.appName || ''} ${value?.windowTitle || ''}`.toLowerCase();
  return combined.includes('dendroapp') || combined.includes('dendro app') || combined.includes('dendrocapture') || combined.includes('dendro_capture');
};

/** First link to an uploaded copy: Dendro Studios, then the Google Drive file or folder, then Discord. */
export const onlineUrl = (
  capture?: Pick<CaptureMeta, 'assetUrl' | 'googleDriveUrl' | 'googleDriveFolderUrl' | 'discordMessageUrl'> | null,
): string | undefined =>
  capture?.assetUrl || capture?.googleDriveUrl || capture?.googleDriveFolderUrl || capture?.discordMessageUrl || undefined;

/** Display name for a capture: its window title, else its app name, else `fallback`. */
export const captureName = (capture: Pick<CaptureMeta, 'appName' | 'windowTitle'>, fallback: string): string => {
  const title = capture.windowTitle?.trim();
  const app = capture.appName?.trim();
  return title || app || fallback;
};

/** Shortens a long folder path to its last two segments for display. */
export const shortPath = (path: string, max = 36): string => {
  if (path.length <= max) return path;
  const parts = path.split(/[\\/]/).filter(Boolean);
  const tail = parts.slice(-2).join('\\');
  return parts.length > 2 ? `...\\${tail}` : path;
};
