import {
  DEFAULT_API_BASE_URL,
  DEFAULT_AREA_SHORTCUT,
  DEFAULT_FULLSCREEN_SHORTCUT,
  DEFAULT_REDO_SHORTCUT,
  DEFAULT_UNDO_SHORTCUT,
  DEFAULT_VIDEO_AREA_SHORTCUT,
  DEFAULT_VIDEO_FULLSCREEN_SHORTCUT,
  DEVICE_KEY,
  LEGACY_SETTINGS_KEY,
  MAX_VIDEO_DURATION_SECONDS,
  PENDING_KEY,
  QUEUE_LIMIT,
  SETTINGS_KEY,
} from './constants';
import type { Destination, DeviceState, Language, PendingUpload, Settings } from './types';
import { clamp, loadJson, normalizedShortcut } from './util';

const systemLanguage = (): Language =>
  typeof navigator !== 'undefined' && navigator.language?.toLowerCase().startsWith('fr') ? 'fr' : 'en';

const defaultSettings = (): Settings => ({
  language: systemLanguage(),
  setupDone: false,
  destination: 'local',
  keepLocalCopy: false,
  apiBaseUrl: DEFAULT_API_BASE_URL,
  deviceName: 'DendroCapture Desktop',
  areaShortcut: DEFAULT_AREA_SHORTCUT,
  fullscreenShortcut: DEFAULT_FULLSCREEN_SHORTCUT,
  videoAreaShortcut: DEFAULT_VIDEO_AREA_SHORTCUT,
  videoFullscreenShortcut: DEFAULT_VIDEO_FULLSCREEN_SHORTCUT,
  undoShortcut: DEFAULT_UNDO_SHORTCUT,
  redoShortcut: DEFAULT_REDO_SHORTCUT,
  qualityScale: 1,
  delaySeconds: 2,
  videoDurationSeconds: 10,
  videoSystemAudio: false,
  openAfterUpload: false,
  hideDuringCapture: true,
  showAfterCapture: true,
  freezeSelection: false,
  launchOnStartup: true,
  ocrEnabled: true,
  googleDriveClientId: '',
  googleDriveClientSecret: '',
  discordBotToken: '',
  discordPairingChannelId: '',
});

type Raw = Record<string, unknown>;

// Validators for persisted fields. A value of the wrong type is replaced by the fallback (an empty string
// for `stringOrEmpty`). `nonEmptyString` also rejects blank strings.
const nonEmptyString = (value: unknown, fallback: string): string =>
  typeof value === 'string' && value.trim() ? value : fallback;
const stringOrEmpty = (value: unknown): string => (typeof value === 'string' ? value : '');
const bool = (value: unknown, fallback: boolean): boolean => (typeof value === 'boolean' ? value : fallback);
/** Out-of-range numbers are clamped rather than replaced by the fallback. */
const num = (value: unknown, fallback: number, min: number, max: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? clamp(value, min, max) : fallback;
const destinationOf = (value: unknown, fallback: Destination): Destination =>
  value === 'local' || value === 'dendroApi' || value === 'googleDrive' || value === 'discord' ? value : fallback;
const shortcut = (value: unknown, fallback: string): string =>
  normalizedShortcut(nonEmptyString(value, fallback)) || fallback;

/**
 * Maps settings saved by app version 0.1.x, which used different field names. `setupDone` stays false so
 * the setup runs again and the user picks a library folder, starting from these values.
 */
const fromLegacy = (raw: Raw, base: Settings): Settings => ({
  ...base,
  destination: destinationOf(raw.captureDestination, base.destination),
  keepLocalCopy: bool(raw.saveLocally, base.keepLocalCopy),
  apiBaseUrl: nonEmptyString(raw.apiBaseUrl, base.apiBaseUrl),
  deviceName: nonEmptyString(raw.deviceName, base.deviceName),
  areaShortcut: shortcut(raw.areaShortcut, base.areaShortcut),
  fullscreenShortcut: shortcut(raw.fullscreenShortcut, base.fullscreenShortcut),
  videoAreaShortcut: shortcut(raw.videoAreaShortcut, base.videoAreaShortcut),
  videoFullscreenShortcut: shortcut(raw.videoFullscreenShortcut, base.videoFullscreenShortcut),
  qualityScale: num(raw.qualityScale, base.qualityScale, 0.25, 1),
  delaySeconds: num(raw.delayedAreaCaptureSeconds, base.delaySeconds, 0, 10),
  videoDurationSeconds: num(raw.videoDurationSeconds, base.videoDurationSeconds, 1, MAX_VIDEO_DURATION_SECONDS),
  videoSystemAudio: bool(raw.videoSystemAudio, base.videoSystemAudio),
  openAfterUpload: bool(raw.openAfterUpload, base.openAfterUpload),
  hideDuringCapture: bool(raw.hideDuringCapture, base.hideDuringCapture),
  freezeSelection: typeof raw.liveAreaSelection === 'boolean' ? !raw.liveAreaSelection : base.freezeSelection,
  launchOnStartup: bool(raw.launchOnStartup, base.launchOnStartup),
  ocrEnabled:
    typeof raw.googleDriveOcrEnabled === 'boolean' || typeof raw.discordOcrEnabled === 'boolean'
      ? raw.googleDriveOcrEnabled !== false || raw.discordOcrEnabled !== false
      : base.ocrEnabled,
  googleDriveClientId: stringOrEmpty(raw.googleDriveClientId),
  googleDriveClientSecret: stringOrEmpty(raw.googleDriveClientSecret),
  discordBotToken: stringOrEmpty(raw.discordBotToken),
  discordPairingChannelId: stringOrEmpty(raw.discordPairingChannelId),
});

/**
 * Loads the persisted settings, falling back to the 0.1.x settings and then to the defaults. Each field is
 * validated, since stored values can be stale or edited by hand.
 */
export const loadSettings = (): Settings => {
  const base = defaultSettings();
  const raw = loadJson<Raw | null>(SETTINGS_KEY, null);
  if (!raw) {
    const legacy = loadJson<Raw | null>(LEGACY_SETTINGS_KEY, null);
    return legacy ? fromLegacy(legacy, base) : base;
  }
  return {
    language: raw.language === 'fr' || raw.language === 'en' ? raw.language : base.language,
    setupDone: bool(raw.setupDone, false),
    destination: destinationOf(raw.destination, base.destination),
    keepLocalCopy: bool(raw.keepLocalCopy, base.keepLocalCopy),
    apiBaseUrl: nonEmptyString(raw.apiBaseUrl, base.apiBaseUrl),
    deviceName: nonEmptyString(raw.deviceName, base.deviceName),
    areaShortcut: shortcut(raw.areaShortcut, base.areaShortcut),
    fullscreenShortcut: shortcut(raw.fullscreenShortcut, base.fullscreenShortcut),
    videoAreaShortcut: shortcut(raw.videoAreaShortcut, base.videoAreaShortcut),
    videoFullscreenShortcut: shortcut(raw.videoFullscreenShortcut, base.videoFullscreenShortcut),
    undoShortcut: shortcut(raw.undoShortcut, base.undoShortcut),
    redoShortcut: shortcut(raw.redoShortcut, base.redoShortcut),
    qualityScale: num(raw.qualityScale, base.qualityScale, 0.25, 1),
    delaySeconds: num(raw.delaySeconds, base.delaySeconds, 0, 10),
    videoDurationSeconds: num(raw.videoDurationSeconds, base.videoDurationSeconds, 1, MAX_VIDEO_DURATION_SECONDS),
    videoSystemAudio: bool(raw.videoSystemAudio, base.videoSystemAudio),
    openAfterUpload: bool(raw.openAfterUpload, base.openAfterUpload),
    hideDuringCapture: bool(raw.hideDuringCapture, base.hideDuringCapture),
    showAfterCapture: bool(raw.showAfterCapture, base.showAfterCapture),
    freezeSelection: bool(raw.freezeSelection, base.freezeSelection),
    launchOnStartup: bool(raw.launchOnStartup, base.launchOnStartup),
    ocrEnabled: bool(raw.ocrEnabled, base.ocrEnabled),
    googleDriveClientId: stringOrEmpty(raw.googleDriveClientId),
    googleDriveClientSecret: stringOrEmpty(raw.googleDriveClientSecret),
    discordBotToken: stringOrEmpty(raw.discordBotToken),
    discordPairingChannelId: stringOrEmpty(raw.discordPairingChannelId),
  };
};

/** A device counts as paired only when both its id and its public key are present. */
export const hasPairedDevice = (device: Partial<DeviceState> | null | undefined): device is DeviceState =>
  Boolean(device?.deviceId?.trim() && device?.publicKey?.trim());

/** Loads the Dendro Studios device pairing, removing an incomplete record from storage. */
export const loadDeviceState = (): DeviceState | null => {
  const raw = loadJson<Partial<DeviceState> | null>(DEVICE_KEY, null);
  if (hasPairedDevice(raw)) return { deviceId: raw.deviceId.trim(), publicKey: raw.publicKey.trim() };
  if (raw) localStorage.removeItem(DEVICE_KEY);
  return null;
};

/** Loads the upload retry queue, dropping malformed entries and normalizing enum fields. */
export const loadPendingQueue = (): PendingUpload[] =>
  loadJson<Array<Partial<PendingUpload>>>(PENDING_KEY, [])
    .filter((item) => typeof item.id === 'string' && typeof item.capturedAt === 'string')
    .map((item): PendingUpload => ({
      ...(item as PendingUpload),
      mode: item.mode === 'fullscreen' ? 'fullscreen' : 'area',
      mediaKind: item.mediaKind === 'video' ? 'video' : 'image',
      destination: item.destination === 'googleDrive' || item.destination === 'discord' ? item.destination : 'dendroApi',
    }))
    .slice(0, QUEUE_LIMIT);
