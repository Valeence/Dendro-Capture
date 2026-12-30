// Conversions between library index records, library items and the capture metadata stored with them.
import type { CaptureMeta, LibraryItem, LibraryRecord, MediaKind, PendingUpload } from './types';

/**
 * Strips file locations and queue state from an item, leaving the metadata that is stored in the library
 * index. File locations are tracked by the index itself.
 */
export const toCaptureMeta = (item: CaptureMeta): CaptureMeta => {
  const { filePath, thumbPath, fileExists, fileSize, rev, cached, destination, error, ...meta } = item as LibraryItem &
    Partial<PendingUpload>;
  return meta;
};

/**
 * Builds a library item from an index record. Returns null when the stored metadata cannot be parsed or has
 * no capture date. Missing or malformed fields get defaults.
 */
export const toLibraryItem = (record: LibraryRecord): LibraryItem | null => {
  try {
    const meta = JSON.parse(record.metadataJson) as Partial<CaptureMeta>;
    const capturedAt = typeof meta.capturedAt === 'string' ? meta.capturedAt : '';
    if (!capturedAt) return null;
    const mediaKind: MediaKind = meta.mediaKind === 'video' ? 'video' : 'image';
    return {
      ...(meta as CaptureMeta),
      id: record.id,
      mode: meta.mode === 'fullscreen' ? 'fullscreen' : 'area',
      mediaKind,
      mimeType: typeof meta.mimeType === 'string' ? meta.mimeType : mediaKind === 'video' ? 'video/mp4' : 'image/png',
      capturedAt,
      width: Number(meta.width) || 0,
      height: Number(meta.height) || 0,
      displayWidth: Number(meta.displayWidth) || Number(meta.width) || 0,
      displayHeight: Number(meta.displayHeight) || Number(meta.height) || 0,
      scaleFactor: Number(meta.scaleFactor) || 1,
      filePath: record.filePath || undefined,
      thumbPath: record.thumbPath || undefined,
      fileExists: record.fileExists,
      cached: record.cached ?? false,
      fileSize: record.fileSize,
    };
  } catch {
    return null;
  }
};

export const byNewest = (a: LibraryItem, b: LibraryItem): number => b.capturedAt.localeCompare(a.capturedAt);

/** Spread into capture metadata to drop the links to uploaded copies. */
export const CLEARED_UPLOAD_LINKS: Partial<CaptureMeta> = {
  assetUrl: undefined,
  googleDriveFileId: undefined,
  googleDriveUrl: undefined,
  googleDriveFolderUrl: undefined,
  discordMessageId: undefined,
  discordChannelId: undefined,
  discordMessageUrl: undefined,
};
