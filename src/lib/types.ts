export type CaptureMode = 'area' | 'fullscreen';
export type MediaKind = 'image' | 'video';
export type Destination = 'local' | 'dendroApi' | 'googleDrive' | 'discord';
export type UploadDestination = Exclude<Destination, 'local'>;
export type Language = 'en' | 'fr';
export type AppView = 'capture' | 'library' | 'queue' | 'settings';
/** Settings fields that hold a shortcut. Capture shortcuts are global; undo and redo apply in the editors. */
export type ShortcutField =
  | 'areaShortcut'
  | 'fullscreenShortcut'
  | 'videoAreaShortcut'
  | 'videoFullscreenShortcut'
  | 'undoShortcut'
  | 'redoShortcut';

export interface Settings {
  language: Language;
  /** The first-run setup has been completed. */
  setupDone: boolean;
  destination: Destination;
  /** For online destinations, also keep the full file in the library folder. */
  keepLocalCopy: boolean;
  apiBaseUrl: string;
  deviceName: string;
  areaShortcut: string;
  fullscreenShortcut: string;
  videoAreaShortcut: string;
  videoFullscreenShortcut: string;
  undoShortcut: string;
  redoShortcut: string;
  qualityScale: number;
  delaySeconds: number;
  videoDurationSeconds: number;
  videoSystemAudio: boolean;
  openAfterUpload: boolean;
  hideDuringCapture: boolean;
  /** Show the main window after a capture even if it was hidden, unless a fullscreen app is in front. */
  showAfterCapture: boolean;
  /** Select the area on a frozen frame instead of the live screen. */
  freezeSelection: boolean;
  launchOnStartup: boolean;
  /** Run text recognition on image captures so their text is searchable. */
  ocrEnabled: boolean;
  googleDriveClientId: string;
  googleDriveClientSecret: string;
  discordBotToken: string;
  discordPairingChannelId: string;
}

/** Still capture as returned by the backend. */
export interface NativeCapture {
  pngBase64: string;
  width: number;
  height: number;
  displayWidth: number;
  displayHeight: number;
  scaleFactor: number;
  originX: number;
  originY: number;
}

export interface CaptureMonitor {
  id: number;
  x: number;
  y: number;
  width: number;
  height: number;
  scaleFactor: number;
  isPrimary: boolean;
}

export interface MonitorPreview {
  monitor: CaptureMonitor;
  pngBase64: string;
  width: number;
  height: number;
}

export interface CaptureRegionRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WindowContext {
  appName?: string | null;
  windowTitle?: string | null;
}

/** Capture metadata, persisted as JSON in the library index (`metadataJson`). */
export interface CaptureMeta {
  id: string;
  mode: CaptureMode;
  mediaKind: MediaKind;
  mimeType: string;
  capturedAt: string;
  width: number;
  height: number;
  displayWidth: number;
  displayHeight: number;
  scaleFactor: number;
  durationMs?: number;
  frameRate?: number;
  hasAudio?: boolean;
  appName?: string;
  windowTitle?: string;
  sourceName?: string;
  appVersion?: string;
  edited?: boolean;
  /** Set when the file was compressed in the app. */
  compressed?: boolean;
  /** For a compressed copy, the id of the capture it was made from. */
  compressedFrom?: string;
  /** Text recognized in the image. */
  ocrText?: string;
  /**
   * Text recognition outcome: `done` when text was found, `none` when the image has none, `failed` on error.
   * Unset until the capture has been processed.
   */
  ocrState?: 'done' | 'none' | 'failed';
  assetUrl?: string;
  googleDriveFileId?: string;
  googleDriveUrl?: string;
  googleDriveFolderUrl?: string;
  discordMessageId?: string;
  discordChannelId?: string;
  discordMessageUrl?: string;
}

/** A library entry: capture metadata plus the file locations from the library index. */
export interface LibraryItem extends CaptureMeta {
  filePath?: string;
  thumbPath?: string;
  fileExists: boolean;
  fileSize: number;
  /** The file lives in the offline cache (sent online without a local copy) and may be evicted. */
  cached?: boolean;
  /** Changed when the file or thumbnail is rewritten, to bypass the webview cache. */
  rev?: number;
}

/** An entry in the upload retry queue, persisted in localStorage. */
export interface PendingUpload extends CaptureMeta {
  destination: UploadDestination;
  /** Path of the recording, for videos. Image data is read back from the backend's pending store. */
  filePath?: string;
  error?: string;
}

export interface LibraryRecord {
  id: string;
  filePath?: string | null;
  thumbPath?: string | null;
  fileExists: boolean;
  fileSize: number;
  metadataJson: string;
  cached?: boolean;
}

export interface LibraryConfig {
  libraryDir: string;
  defaultLibraryDir: string;
  isCustom: boolean;
  previousAvailable?: boolean;
}

export interface DeviceState {
  deviceId: string;
  publicKey: string;
}

export interface GoogleDriveStatus {
  configured: boolean;
  linked: boolean;
  hasClientSecret?: boolean;
  clientId?: string | null;
  email?: string | null;
  folderId?: string | null;
  folderName?: string | null;
}

export interface GoogleDriveUploadResult {
  fileId: string;
  webViewLink?: string | null;
  folderViewLink?: string | null;
  ocrIndexed: boolean;
}

export interface DiscordStatus {
  configured: boolean;
  paired: boolean;
  botUsername?: string | null;
  userName?: string | null;
  userId?: string | null;
  guildName?: string | null;
}

export interface DiscordPairingUi {
  code: string;
  channelName: string;
  guildName?: string | null;
}

export interface DiscordSendResult {
  messageId: string;
  channelId: string;
  messageUrl: string;
}

export interface CaptureFileInfo {
  filePath: string;
  size: number;
}

export interface VideoRecordingFinished {
  id: string;
  filePath: string;
  width: number;
  height: number;
  displayWidth: number;
  displayHeight: number;
  scaleFactor: number;
  originX: number;
  originY: number;
  durationMs: number;
  frameRate: number;
  hasAudio: boolean;
  thumbnailBase64?: string | null;
}

export interface VideoRecordingProblem {
  id: string;
  message: string;
}

export interface RecordingState {
  id: string;
  mode: CaptureMode;
  startedAt: string;
  durationMs: number;
  hasAudio: boolean;
}

export interface DisplayPicker {
  loading: boolean;
  purpose: MediaKind;
  previews: MonitorPreview[];
  error?: string;
}

export type { Toast, ToastTone } from '@dendro/lib/types';

export type CompressLevel = 'lossless' | 'palette' | 'jpeg' | 'high' | 'balanced' | 'small';

export interface CompressResult {
  tempPath: string;
  /** New thumbnail, when the result needs one (a trimmed video can start on a different frame). */
  thumbPath?: string | null;
  size: number;
  originalSize: number;
  extension: string;
  width: number;
  height: number;
}

/** Render request from the video editor. Times are relative to the start of the original recording. */
export interface VideoEditRequest {
  start: number;
  end: number;
  volume: number;
  frameWidth: number;
  frameHeight: number;
  blurs: Array<{ x: number; y: number; width: number; height: number; start: number; end: number; sigma: number }>;
  overlays: Array<{ pngBase64: string; start: number; end: number }>;
}
