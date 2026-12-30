export { APP_VERSION } from '@dendro/lib/constants';

export const SETTINGS_KEY = 'dendro-capture:settings-v2';
/** Settings written by app version 0.1.x, read once to migrate them. */
export const LEGACY_SETTINGS_KEY = 'dendro-capture:settings';
export const DEVICE_KEY = 'dendro-capture:device';
export const PENDING_KEY = 'dendro-capture:pending-v2';
/** Set once the captures saved by app version 0.1.x have been imported into the library. */
export const LEGACY_IMPORT_KEY = 'dendro-capture:legacy-imported-v1';

/** Upload chunk size for the Dendro Studios API when the server does not specify one. */
export const CHUNK_SIZE = 8 * 1024 * 1024;
export const VIDEO_FRAME_RATE = 30;
export const MAX_VIDEO_DURATION_SECONDS = 120;
export const GIF_EXPORT_MAX_DURATION_MS = 15_000;
/** Discord limits bot attachments to 10 MiB. The lower value leaves room for the request envelope. */
export const DISCORD_MAX_UPLOAD_BYTES = 10_000_000;
/** Maximum number of entries kept in the upload retry queue. */
export const QUEUE_LIMIT = 30;

export const DEFAULT_AREA_SHORTCUT = 'Ctrl+Alt+C';
export const DEFAULT_FULLSCREEN_SHORTCUT = 'Alt+Shift+5';
export const DEFAULT_VIDEO_AREA_SHORTCUT = 'Ctrl+Alt+V';
export const DEFAULT_VIDEO_FULLSCREEN_SHORTCUT = 'Alt+Shift+6';
/** Undo and redo apply inside the image and video editors only and are not registered globally. */
export const DEFAULT_UNDO_SHORTCUT = 'Ctrl+Z';
export const DEFAULT_REDO_SHORTCUT = 'Ctrl+Y';

export const DEFAULT_API_BASE_URL = 'https://api.dendrostudios.com/api';
export const DENDRO_WEBSITE_URL = 'https://dendrostudios.com';
export const DENDRO_CAPTURES_URL = 'https://dendrostudios.com/admin/?tab=toolkit&tool=captures';
export const GOOGLE_DRIVE_API_CONSOLE_URL = 'https://console.cloud.google.com/apis/library/drive.googleapis.com';
export const GOOGLE_AUTH_CLIENTS_URL = 'https://console.cloud.google.com/auth/clients';
export const GOOGLE_AUTH_AUDIENCE_URL = 'https://console.cloud.google.com/auth/audience';
export const GOOGLE_CREDENTIALS_DOCS_URL = 'https://developers.google.com/workspace/guides/create-credentials';
export const DISCORD_DEVELOPER_PORTAL_URL = 'https://discord.com/developers/applications';
export const DISCORD_PAIRING_CHANNEL = 'dendrocapture-pairing';
