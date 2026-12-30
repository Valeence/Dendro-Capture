//! The capture library.
//!
//! Media files are stored in a folder the user can browse (`Pictures/DendroCapture` unless they
//! choose another one). The index that lists them, one small JSON file and one thumbnail per
//! capture, stays in the app data folder, so the user's folder only contains their pictures and
//! recordings. Captures sent online without a local copy are kept in an offline cache in the app
//! data folder instead, which is pruned by size.

pub(crate) mod migrate;

use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use image::{imageops, DynamicImage};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{
    fs,
    io::{Cursor, Write},
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::{AppHandle, Manager};

use crate::capture_files::{
    app_data_root, media_extension, normalized_media_kind, pending_capture_id,
    safe_local_media_filename,
};
use crate::clipboard::copy_png_bytes_to_clipboard;
use crate::util::{
    err, free_sibling, has_extension, move_file, path_string, remove_file_if_present, same_file,
    unique_stamp, write_file_atomic,
};

/// Name of the default library folder, created in the user's Pictures folder.
const LIBRARY_FOLDER_NAME: &str = "DendroCapture";
/// Subfolder used when the frontend sends none, or one with no usable characters.
const LIBRARY_DEFAULT_SUBFOLDER: &str = "captures";
/// Folders of the library that hold kept screenshots and recordings. The names are not translated,
/// so the layout stays the same when the interface language changes.
const IMAGES_FOLDER: &str = "Images";
const VIDEOS_FOLDER: &str = "Videos";
const LIBRARY_THUMB_MAX_WIDTH: u32 = 560;
const LIBRARY_THUMB_JPEG_QUALITY: u8 = 82;
/// Size cap of the offline cache that keeps recent captures playable and copyable when they were
/// uploaded without a local copy. Oldest files are evicted first.
const LIBRARY_CACHE_BYTES: u64 = 2 * 1024 * 1024 * 1024;
/// Extensions the library treats as still images.
const LIBRARY_IMAGE_EXTENSIONS: [&str; 3] = ["png", "jpg", "jpeg"];
static LIBRARY_LOCK: Mutex<()> = Mutex::new(());

/// Folders already added to the asset protocol scope, with whether each one existed at the time.
static ASSET_SCOPE_DIRS: Mutex<Vec<(PathBuf, bool)>> = Mutex::new(Vec::new());

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LibraryConfig {
    library_dir: String,
    default_library_dir: String,
    is_custom: bool,
    previous_available: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LibraryRecord {
    id: String,
    file_path: Option<String>,
    thumb_path: Option<String>,
    file_exists: bool,
    file_size: u64,
    metadata_json: String,
    /// The file is in the offline cache and may be evicted later.
    cached: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LibrarySaveImage {
    id: String,
    filename: String,
    #[serde(default)]
    subfolder: String,
    png_base64: String,
    metadata_json: String,
    keep_file: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LibrarySaveVideo {
    id: String,
    filename: String,
    #[serde(default)]
    subfolder: String,
    source_path: String,
    thumbnail_base64: Option<String>,
    metadata_json: String,
    keep_file: bool,
    remove_source: bool,
}

/// Request to commit the result of `library_compress` or `video_edit_render` to the library.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CompressCommit {
    id: String,
    temp_path: String,
    /// When set, the result is kept as a new capture with this id next to the original, instead of
    /// replacing it.
    new_id: Option<String>,
    metadata_json: String,
    /// Appended to the file stem of a kept copy, such as `-compressed` or `-edited`.
    #[serde(default)]
    suffix: Option<String>,
    /// A new thumbnail written to the compressor's folder by the same job, for results whose first
    /// frame changed, such as a trimmed video.
    #[serde(default)]
    thumb_path: Option<String>,
}

/// Contents of `$APPDATA/config.json`.
#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AppConfigFile {
    #[serde(default)]
    library_dir: Option<String>,
    /// Folders the library used before. Entries keep their absolute paths when the folder changes,
    /// so files in those folders must stay readable.
    #[serde(default)]
    known_dirs: Vec<String>,
    /// Keys this version does not know, preserved when the file is rewritten.
    #[serde(flatten)]
    extra: serde_json::Map<String, serde_json::Value>,
}

/// Index entry, stored as `$APPDATA/library/entries/<id>.json`. `meta` belongs to the frontend and
/// is stored unchanged.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LibraryEntryFile {
    id: String,
    pub(crate) file_path: Option<String>,
    thumb_path: Option<String>,
    #[serde(default)]
    pub(crate) meta: serde_json::Value,
}

/// Serializes read-modify-write cycles on the index and config, so two commands touching the same
/// entry (a late OCR result racing an editor save) cannot overwrite each other's changes. A
/// poisoned lock is recovered, since the state it guards lives on disk.
fn library_lock() -> std::sync::MutexGuard<'static, ()> {
    LIBRARY_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

pub(crate) fn is_library_image(path: &Path) -> bool {
    LIBRARY_IMAGE_EXTENSIONS
        .iter()
        .any(|extension| has_extension(path, extension))
}

fn decode_png(bytes: &[u8]) -> Result<DynamicImage, String> {
    image::load_from_memory_with_format(bytes, image::ImageFormat::Png)
        .map_err(|error| format!("Capture is not a valid PNG image: {error}"))
}

/// Validates a capture id with the same rules as a pending capture id.
pub(crate) fn library_entry_id(id: &str) -> Result<&str, String> {
    pending_capture_id(id).map_err(|_| "Invalid capture id".to_string())
}

/// Parses metadata sent by the frontend, which must be a JSON object. An empty string stands for
/// `{}`.
fn parse_library_meta(metadata_json: &str) -> Result<serde_json::Value, String> {
    if metadata_json.trim().is_empty() {
        return Ok(json!({}));
    }
    let meta: serde_json::Value = serde_json::from_str(metadata_json)
        .map_err(|error| format!("Capture metadata is not valid JSON: {error}"))?;
    if !meta.is_object() {
        return Err("Capture metadata must be a JSON object".to_string());
    }
    Ok(meta)
}

/// Reduces a subfolder name sent by the frontend to at most 32 ASCII letters, digits, `-` and `_`.
fn sanitized_library_subfolder(subfolder: &str) -> String {
    let clean = subfolder
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
        .take(32)
        .collect::<String>();
    if clean.is_empty() {
        LIBRARY_DEFAULT_SUBFOLDER.to_string()
    } else {
        clean
    }
}

/// The custom library folder from the config, if one is set to an absolute path.
fn configured_library_dir(config: &AppConfigFile) -> Option<PathBuf> {
    config
        .library_dir
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
}

fn read_library_entry_file(path: &Path) -> Option<LibraryEntryFile> {
    let raw = fs::read_to_string(path).ok()?;
    let entry: LibraryEntryFile = serde_json::from_str(&raw).ok()?;
    // The file name is the key. An entry whose id differs from it is ignored.
    let stem = path.file_stem()?.to_str()?;
    (library_entry_id(&entry.id).is_ok() && entry.id.eq_ignore_ascii_case(stem)).then_some(entry)
}

/// Writes a gallery thumbnail as a small JPEG, so the gallery does not have to decode full
/// captures. JPEG has no alpha channel, so transparent pixels are flattened onto black rather than
/// keeping whatever color values they hold.
fn write_library_thumb(path: &Path, image: DynamicImage) -> Result<(), String> {
    let rgba = image.into_rgba8();
    if rgba.width() == 0 || rgba.height() == 0 {
        return Err("Capture image is empty".to_string());
    }
    let mut rgb = image::RgbImage::new(rgba.width(), rgba.height());
    for (source, target) in rgba.pixels().zip(rgb.pixels_mut()) {
        let alpha = u32::from(source[3]);
        for channel in 0..3 {
            target[channel] = (u32::from(source[channel]) * alpha / 255) as u8;
        }
    }
    // Small captures keep their size and are not upscaled.
    if rgb.width() > LIBRARY_THUMB_MAX_WIDTH {
        let height = (f64::from(rgb.height()) * f64::from(LIBRARY_THUMB_MAX_WIDTH)
            / f64::from(rgb.width()))
        .round()
        .max(1.0) as u32;
        rgb = imageops::resize(
            &rgb,
            LIBRARY_THUMB_MAX_WIDTH,
            height,
            imageops::FilterType::Triangle,
        );
    }
    let mut out = Cursor::new(Vec::new());
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, LIBRARY_THUMB_JPEG_QUALITY)
        .encode_image(&rgb)
        .map_err(err)?;
    write_file_atomic(path, &out.into_inner())
}

/// Locations of the library. Resolved from the app handle once per command, so the storage code
/// works on plain paths and can be tested without Tauri.
pub(crate) struct LibraryPaths {
    app_data: PathBuf,
    default_dir: PathBuf,
}

impl LibraryPaths {
    pub(crate) fn of(app: &AppHandle) -> Result<Self, String> {
        let app_data = app_data_root(app)?;
        let default_dir = if crate::isolated() {
            app_data.join("pictures-test")
        } else {
            match app.path().picture_dir() {
                Ok(pictures) => pictures.join(LIBRARY_FOLDER_NAME),
                Err(_) => app_data.join("captures"),
            }
        };
        Ok(Self {
            app_data,
            default_dir,
        })
    }

    /// Reads the config. A missing or unreadable file yields the defaults, so the app can still
    /// start.
    fn load_config(&self) -> AppConfigFile {
        fs::read_to_string(self.app_data.join("config.json"))
            .ok()
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or_default()
    }

    fn save_config(&self, config: &AppConfigFile) -> Result<(), String> {
        let bytes = serde_json::to_vec_pretty(config).map_err(err)?;
        write_file_atomic(&self.app_data.join("config.json"), &bytes)
    }

    fn library_dir(&self) -> PathBuf {
        configured_library_dir(&self.load_config()).unwrap_or_else(|| self.default_dir.clone())
    }

    /// Folder inside the library that receives new captures of `media_kind`. Images and videos are
    /// kept apart so each folder is easy to browse; month subfolders go below it.
    fn kept_media_dir(&self, media_kind: &str) -> PathBuf {
        let folder = if media_kind == "video" {
            VIDEOS_FOLDER
        } else {
            IMAGES_FOLDER
        };
        self.library_dir().join(folder)
    }

    /// Every folder that may hold library media: the current one, the default one and those used
    /// before.
    fn roots(&self) -> Vec<PathBuf> {
        let config = self.load_config();
        let mut roots = Vec::new();
        roots.extend(configured_library_dir(&config));
        roots.push(self.default_dir.clone());
        roots.extend(
            config
                .known_dirs
                .iter()
                .map(PathBuf::from)
                .filter(|path| path.is_absolute()),
        );
        roots
    }

    /// Resolves a capture media path for reading. Only existing files inside the app data folder or
    /// a current or earlier library folder are accepted.
    fn validated_source(&self, path: &str) -> Result<PathBuf, String> {
        let candidate = PathBuf::from(path).canonicalize().map_err(err)?;
        let mut roots = vec![self.app_data.clone()];
        roots.extend(self.roots());
        // Folders that do not exist are skipped rather than created for the comparison.
        let inside = roots
            .iter()
            .filter_map(|root| root.canonicalize().ok())
            .any(|root| candidate.starts_with(root));
        if !inside {
            return Err("Capture file is outside the DendroCapture folders".to_string());
        }
        if !candidate.is_file() {
            return Err("Capture file no longer exists".to_string());
        }
        Ok(candidate)
    }

    fn is_app_data_file(&self, canonical_path: &Path) -> bool {
        self.app_data
            .canonicalize()
            .is_ok_and(|root| canonical_path.starts_with(root))
    }

    fn config_snapshot(&self) -> LibraryConfig {
        let custom_dir = configured_library_dir(&self.load_config());
        LibraryConfig {
            library_dir: path_string(custom_dir.as_ref().unwrap_or(&self.default_dir)),
            default_library_dir: path_string(&self.default_dir),
            is_custom: custom_dir.is_some(),
            previous_available: self.previous_available(),
        }
    }

    /// Sets the library folder, or resets it to the default with `None`. Files already saved are
    /// not moved.
    fn set_folder(&self, path: Option<String>) -> Result<LibraryConfig, String> {
        let requested = path
            .map(|value| value.replace('\0', "").trim().to_string())
            .filter(|value| !value.is_empty())
            .map(PathBuf::from);
        if requested.as_ref().is_some_and(|dir| !dir.is_absolute()) {
            return Err("The capture folder must be an absolute path".to_string());
        }
        let target = requested
            .clone()
            .unwrap_or_else(|| self.default_dir.clone());
        fs::create_dir_all(&target)
            .map_err(|error| format!("Could not create the capture folder: {error}"))?;
        // Checks write access up front rather than failing on the next capture.
        let probe = target.join(format!(
            ".dendrocapture-write-test-{}-{}",
            std::process::id(),
            unique_stamp()
        ));
        fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&probe)
            .map_err(|error| format!("DendroCapture cannot write to this folder: {error}"))?;
        let _ = fs::remove_file(&probe);

        let _guard = library_lock();
        let mut config = self.load_config();
        let previous = config.library_dir.take();
        // Choosing the default folder explicitly is stored as a reset to the default.
        let next = requested
            .filter(|dir| !same_file(dir, &self.default_dir))
            .map(|dir| path_string(&dir));
        // Existing entries still point into the previous folder, so it is remembered as a known
        // folder that stays readable.
        if let Some(previous) = previous {
            if next.as_deref() != Some(previous.as_str()) && !config.known_dirs.contains(&previous)
            {
                config.known_dirs.push(previous);
            }
        }
        config.library_dir = next;
        self.save_config(&config)?;
        Ok(self.config_snapshot())
    }

    fn cache_dir(&self) -> PathBuf {
        self.app_data.join("library").join("cache")
    }

    /// Whether `path` is inside the offline cache. The comparison ignores case and separator style,
    /// as Windows paths do.
    fn is_cached(&self, path: &Path) -> bool {
        let normal = |path: &Path| path_string(path).to_ascii_lowercase().replace('/', "\\");
        normal(path).starts_with(&normal(&self.cache_dir()))
    }

    /// Evicts the oldest files, by modification time, until the offline cache fits in
    /// [`LIBRARY_CACHE_BYTES`]. `keep`, the file just written, is not removed. Entries whose file
    /// was evicted show their thumbnail instead.
    fn prune_cache(&self, keep: Option<&Path>) {
        let mut files: Vec<(std::time::SystemTime, u64, PathBuf)> = Vec::new();
        let Ok(folders) = fs::read_dir(self.cache_dir()) else {
            return;
        };
        for folder in folders.flatten() {
            let Ok(items) = fs::read_dir(folder.path()) else {
                continue;
            };
            for item in items.flatten() {
                let Ok(meta) = item.metadata() else {
                    continue;
                };
                if meta.is_file() {
                    let used = meta.modified().unwrap_or(std::time::SystemTime::UNIX_EPOCH);
                    files.push((used, meta.len(), item.path()));
                }
            }
        }
        let mut total: u64 = files.iter().map(|(_, size, _)| size).sum();
        if total <= LIBRARY_CACHE_BYTES {
            return;
        }
        files.sort_by_key(|(used, _, _)| *used);
        for (_, size, path) in files {
            if total <= LIBRARY_CACHE_BYTES {
                break;
            }
            if keep.is_some_and(|keep| same_file(keep, &path)) {
                continue;
            }
            if fs::remove_file(&path).is_ok() {
                total = total.saturating_sub(size);
            }
        }
    }

    fn index_dir(&self, kind: &str) -> Result<PathBuf, String> {
        let dir = self.app_data.join("library").join(kind);
        fs::create_dir_all(&dir).map_err(err)?;
        Ok(dir)
    }

    fn entry_path(&self, id: &str) -> Result<PathBuf, String> {
        Ok(self
            .index_dir("entries")?
            .join(format!("{}.json", library_entry_id(id)?)))
    }

    fn thumb_path(&self, id: &str) -> Result<PathBuf, String> {
        Ok(self
            .index_dir("thumbs")?
            .join(format!("{}.jpg", library_entry_id(id)?)))
    }

    fn read_entry(&self, id: &str) -> Option<LibraryEntryFile> {
        read_library_entry_file(&self.entry_path(id).ok()?)
    }

    pub(crate) fn existing_entry(&self, id: &str) -> Result<LibraryEntryFile, String> {
        self.read_entry(library_entry_id(id)?)
            .ok_or_else(|| "Capture was not found in the library".to_string())
    }

    fn write_entry(&self, entry: &LibraryEntryFile) -> Result<(), String> {
        let bytes = serde_json::to_vec(entry).map_err(err)?;
        write_file_atomic(&self.entry_path(&entry.id)?, &bytes)
    }

    /// Builds the record sent to the frontend. File state is read from disk each time, because the
    /// user may move or delete files in their own folder.
    fn record(&self, entry: LibraryEntryFile) -> Result<LibraryRecord, String> {
        let media = entry
            .file_path
            .as_deref()
            .and_then(|path| fs::metadata(path).ok())
            .filter(|meta| meta.is_file());
        let thumb = self.thumb_path(&entry.id)?;
        let cached = entry
            .file_path
            .as_deref()
            .is_some_and(|path| self.is_cached(Path::new(path)));
        Ok(LibraryRecord {
            cached,
            thumb_path: thumb.is_file().then(|| path_string(&thumb)),
            file_exists: media.is_some(),
            file_size: media.map(|meta| meta.len()).unwrap_or(0),
            metadata_json: entry.meta.to_string(),
            file_path: entry.file_path,
            id: entry.id,
        })
    }

    /// Lists every entry, most recently modified first.
    fn list(&self) -> Result<Vec<LibraryRecord>, String> {
        let mut records: Vec<(std::time::SystemTime, LibraryRecord)> = Vec::new();
        for item in fs::read_dir(self.index_dir("entries")?).map_err(err)? {
            let Ok(item) = item else {
                continue;
            };
            let path = item.path();
            if !has_extension(&path, "json") {
                continue;
            }
            // An unreadable entry is skipped so it does not hide the rest of the library.
            let Some(record) =
                read_library_entry_file(&path).and_then(|entry| self.record(entry).ok())
            else {
                continue;
            };
            let modified = item
                .metadata()
                .and_then(|meta| meta.modified())
                .unwrap_or(std::time::SystemTime::UNIX_EPOCH);
            records.push((modified, record));
        }
        records.sort_by_key(|(modified, _)| std::cmp::Reverse(*modified));
        Ok(records.into_iter().map(|(_, record)| record).collect())
    }

    /// Rewrites an entry's thumbnail and returns its path. A failure only leaves the capture
    /// without a thumbnail; the old file is deleted in that case, since it would show the previous
    /// picture.
    fn refresh_thumb(&self, id: &str, image: DynamicImage) -> Option<String> {
        let path = self.thumb_path(id).ok()?;
        if write_library_thumb(&path, image).is_ok() {
            Some(path_string(&path))
        } else {
            let _ = fs::remove_file(&path);
            None
        }
    }

    /// Creates the media file of a new capture and fills it with `write`. Existing files are not
    /// replaced, because `create_new` makes the existence check and the creation one atomic step. A
    /// taken name gets `-2`, `-3`, ... before its extension.
    fn write_new_media(
        &self,
        base: &Path,
        subfolder: &str,
        filename: &str,
        media_kind: &str,
        write: impl FnOnce(&mut fs::File) -> std::io::Result<()>,
    ) -> Result<PathBuf, String> {
        let dir = base.join(sanitized_library_subfolder(subfolder));
        fs::create_dir_all(&dir).map_err(|error| {
            format!(
                "The capture folder is not available ({}): {error}",
                dir.display()
            )
        })?;
        let filename = safe_local_media_filename(filename, media_kind);
        let (stem, extension) = filename
            .rsplit_once('.')
            .unwrap_or((filename.as_str(), media_extension(media_kind)));
        for attempt in 1..=9999 {
            let name = if attempt == 1 {
                filename.clone()
            } else {
                format!("{stem}-{attempt}.{extension}")
            };
            let path = dir.join(name);
            let mut file = match fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&path)
            {
                Ok(file) => file,
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(error) => return Err(error.to_string()),
            };
            let written = write(&mut file);
            drop(file);
            if let Err(error) = written {
                let _ = fs::remove_file(&path);
                return Err(error.to_string());
            }
            return Ok(path);
        }
        Err("Could not find a free file name in the capture folder".to_string())
    }

    /// The media file an entry already has, if it is still on disk.
    fn entry_media(&self, id: &str) -> Option<PathBuf> {
        self.read_entry(id)
            .and_then(|entry| entry.file_path)
            .map(PathBuf::from)
            .filter(|path| path.is_file())
    }

    /// Writes the index entry as the last step of a save. If that fails, the media file created by
    /// the same save (`created`) is deleted so it is not left without an entry.
    fn commit_entry(
        &self,
        entry: LibraryEntryFile,
        created: Option<PathBuf>,
    ) -> Result<LibraryRecord, String> {
        if let Err(error) = self.write_entry(&entry) {
            if let Some(path) = created {
                let _ = fs::remove_file(path);
            }
            return Err(error);
        }
        self.record(entry)
    }

    fn save_image(&self, payload: LibrarySaveImage) -> Result<LibraryRecord, String> {
        let id = library_entry_id(&payload.id)?.to_string();
        let meta = parse_library_meta(&payload.metadata_json)?;
        let bytes = BASE64.decode(payload.png_base64).map_err(err)?;
        let image = decode_png(&bytes)?;

        let _guard = library_lock();
        let previous = self.entry_media(&id);
        let mut created = None;
        let media = if let Some(path) = previous.filter(|path| has_extension(path, "png")) {
            // Saving the same capture again rewrites its own file instead of
            // leaving a numbered copy next to it.
            write_file_atomic(&path, &bytes)?;
            Some(path)
        } else {
            // A capture the user does not keep locally goes to the offline cache.
            let base = if payload.keep_file {
                self.kept_media_dir("image")
            } else {
                self.cache_dir()
            };
            let path = self.write_new_media(
                &base,
                &payload.subfolder,
                &payload.filename,
                "image",
                |file| file.write_all(&bytes),
            )?;
            created = Some(path.clone());
            Some(path)
        };
        let entry = LibraryEntryFile {
            thumb_path: self.refresh_thumb(&id, image),
            file_path: media.map(|path| path_string(&path)),
            id,
            meta,
        };
        let record = self.commit_entry(entry, created.clone())?;
        if created.as_deref().is_some_and(|path| self.is_cached(path)) {
            self.prune_cache(created.as_deref());
        }
        Ok(record)
    }

    fn save_video(&self, payload: LibrarySaveVideo) -> Result<LibraryRecord, String> {
        let id = library_entry_id(&payload.id)?.to_string();
        let meta = parse_library_meta(&payload.metadata_json)?;
        let source = self.validated_source(&payload.source_path)?;
        if !has_extension(&source, "mp4") {
            return Err("The recording must be an MP4 file".to_string());
        }

        let _guard = library_lock();
        let previous = self.entry_media(&id);
        let mut created = None;
        let mut copied = false;
        let media = if let Some(path) = previous.filter(|path| has_extension(path, "mp4")) {
            // Saving an entry from its own file must not truncate that file.
            if !same_file(&path, &source) {
                fs::copy(&source, &path).map_err(err)?;
                copied = true;
            }
            Some(path)
        } else {
            // A recording the user does not keep locally goes to the offline cache, so it can still
            // be played and copied after it was sent online.
            let base = if payload.keep_file {
                self.kept_media_dir("video")
            } else {
                self.cache_dir()
            };
            let path = self.write_new_media(
                &base,
                &payload.subfolder,
                &payload.filename,
                "video",
                |file| {
                    let mut reader = fs::File::open(&source)?;
                    std::io::copy(&mut reader, file).map(|_| ())
                },
            )?;
            created = Some(path.clone());
            copied = true;
            Some(path)
        };

        let picture = payload
            .thumbnail_base64
            .as_deref()
            .and_then(|encoded| BASE64.decode(encoded).ok())
            .and_then(|bytes| image::load_from_memory(&bytes).ok());
        let thumb_path = match picture {
            Some(image) => self.refresh_thumb(&id, image),
            // Without a new picture, the entry keeps its current thumbnail, if any.
            None => self
                .thumb_path(&id)
                .ok()
                .filter(|path| path.is_file())
                .map(|path| path_string(&path)),
        };
        let entry = LibraryEntryFile {
            thumb_path,
            file_path: media.map(|path| path_string(&path)),
            id,
            meta,
        };
        let record = self.commit_entry(entry, created.clone())?;
        if created.as_deref().is_some_and(|path| self.is_cached(path)) {
            self.prune_cache(created.as_deref());
        }
        // Only the app's own working copy of a recording is removed. A source in one of the user's
        // folders is left in place.
        if payload.remove_source && copied && self.is_app_data_file(&source) {
            let _ = fs::remove_file(&source);
        }
        Ok(record)
    }

    fn update_entry(&self, id: &str, metadata_json: &str) -> Result<(), String> {
        let meta = parse_library_meta(metadata_json)?;
        let _guard = library_lock();
        let mut entry = self.existing_entry(id)?;
        entry.meta = meta;
        self.write_entry(&entry)
    }

    /// Replaces an image capture with an edited version, rewriting its file, thumbnail and
    /// metadata.
    fn replace_image(
        &self,
        id: &str,
        png_base64: &str,
        metadata_json: &str,
    ) -> Result<LibraryRecord, String> {
        let meta = parse_library_meta(metadata_json)?;
        let bytes = BASE64.decode(png_base64).map_err(err)?;
        let image = decode_png(&bytes)?;

        let _guard = library_lock();
        let mut entry = self.existing_entry(id)?;
        // Only a file that still exists is rewritten. An entry saved without a file, or whose file
        // the user deleted, stays without one.
        if let Some(path) = entry
            .file_path
            .as_deref()
            .map(Path::new)
            .filter(|path| path.is_file())
        {
            if has_extension(path, "png") {
                write_file_atomic(path, &bytes)?;
            } else if is_library_image(path) {
                // Edits are saved as PNG, so a JPEG capture is replaced by a PNG file in the same
                // folder.
                let target = free_sibling(path, "png", "");
                write_file_atomic(&target, &bytes)?;
                let _ = fs::remove_file(path);
                entry.file_path = Some(path_string(&target));
            } else {
                return Err("This capture is not an image".to_string());
            }
        }
        entry.thumb_path = self.refresh_thumb(&entry.id, image);
        entry.meta = meta;
        self.write_entry(&entry)?;
        self.record(entry)
    }

    fn delete_entry(&self, id: &str, delete_file: bool) -> Result<(), String> {
        let id = library_entry_id(id)?;
        let _guard = library_lock();
        let entry_path = self.entry_path(id)?;
        if delete_file {
            // The media file is deleted first. If that fails, the entry stays and the capture
            // remains listed so the user can try again. Only the path recorded in the entry is
            // deleted.
            if let Some(stored) =
                read_library_entry_file(&entry_path).and_then(|entry| entry.file_path)
            {
                remove_file_if_present(Path::new(&stored))?;
            }
        }
        remove_file_if_present(&self.thumb_path(id)?)?;
        remove_file_if_present(&entry_path)
    }

    /// Reads the file of an image capture.
    fn image_bytes(&self, id: &str) -> Result<Vec<u8>, String> {
        let missing = || "Capture file no longer exists".to_string();
        let entry = self.read_entry(library_entry_id(id)?).ok_or_else(missing)?;
        let path = PathBuf::from(entry.file_path.ok_or_else(missing)?);
        if !path.is_file() {
            return Err(missing());
        }
        if !is_library_image(&path) {
            return Err("This capture is not an image".to_string());
        }
        fs::read(&path).map_err(err)
    }

    /// Working folder of compression and edit results waiting to be committed or discarded.
    pub(crate) fn compress_dir(&self) -> Result<PathBuf, String> {
        let dir = self.app_data.join("library").join("compress");
        fs::create_dir_all(&dir).map_err(err)?;
        Ok(dir)
    }

    /// Resolves `path` and accepts it only if it is a file in the compressor's working folder.
    pub(crate) fn compressed_file(&self, path: &str) -> Result<PathBuf, String> {
        let candidate = PathBuf::from(path).canonicalize().map_err(err)?;
        let root = self.compress_dir()?.canonicalize().map_err(err)?;
        if !candidate.starts_with(root) || !candidate.is_file() {
            return Err("This compressed file is not available any more".to_string());
        }
        Ok(candidate)
    }

    /// Deletes every file in the compressor's working folder.
    pub(crate) fn clear_compress_dir(&self) {
        if let Ok(items) = fs::read_dir(self.app_data.join("library").join("compress")) {
            for item in items.flatten() {
                let _ = fs::remove_file(item.path());
            }
        }
    }

    /// Commits a compression or edit result, either in place of the capture's file or, when
    /// `new_id` is set, as a new capture next to it. The original file is removed only after the
    /// new one is in place.
    pub(crate) fn commit_compressed(
        &self,
        request: CompressCommit,
    ) -> Result<LibraryRecord, String> {
        let meta = parse_library_meta(&request.metadata_json)?;
        let temp = self.compressed_file(&request.temp_path)?;
        // The job's thumbnail, if it wrote one, is decoded here and its file deleted.
        let picture = request
            .thumb_path
            .as_deref()
            .and_then(|path| self.compressed_file(path).ok())
            .and_then(|path| {
                let image = fs::read(&path)
                    .ok()
                    .and_then(|bytes| image::load_from_memory(&bytes).ok());
                let _ = fs::remove_file(&path);
                image
            });
        let extension = temp
            .extension()
            .and_then(|value| value.to_str())
            .unwrap_or("bin")
            .to_ascii_lowercase();
        let _guard = library_lock();
        let mut entry = self.existing_entry(&request.id)?;
        let original = entry
            .file_path
            .as_deref()
            .map(PathBuf::from)
            .filter(|path| path.is_file())
            .ok_or_else(|| "Capture file no longer exists".to_string())?;
        match request.new_id.as_deref() {
            None => {
                let target = if has_extension(&original, &extension) {
                    original.clone()
                } else {
                    free_sibling(&original, &extension, "")
                };
                move_file(&temp, &target)?;
                if !same_file(&target, &original) {
                    let _ = fs::remove_file(&original);
                }
                if let Some(image) = picture {
                    entry.thumb_path = self.refresh_thumb(&entry.id, image);
                }
                entry.file_path = Some(path_string(&target));
                entry.meta = meta;
                self.write_entry(&entry)?;
                self.record(entry)
            }
            Some(new_id) => {
                let new_id = library_entry_id(new_id)?.to_string();
                let suffix = request
                    .suffix
                    .as_deref()
                    .map(|value| {
                        value
                            .chars()
                            .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
                            .take(24)
                            .collect::<String>()
                    })
                    .unwrap_or_else(|| "-compressed".to_string());
                let target = free_sibling(&original, &extension, &suffix);
                move_file(&temp, &target)?;
                let thumb = self.thumb_path(&new_id)?;
                let thumb_path = match picture {
                    Some(image) => self.refresh_thumb(&new_id, image),
                    None => fs::copy(self.thumb_path(&entry.id)?, &thumb)
                        .ok()
                        .map(|_| path_string(&thumb)),
                };
                let copy = LibraryEntryFile {
                    id: new_id,
                    file_path: Some(path_string(&target)),
                    thumb_path,
                    meta,
                };
                self.commit_entry(copy, Some(target))
            }
        }
    }

    /// Imports captures saved by earlier versions of the app, which kept a sidecar JSON file next
    /// to each media file in `$APPDATA/local-captures/<month>/`. The media stays where it is and
    /// gets an index entry and a thumbnail. Captures that already have an entry are skipped, so
    /// running the import again changes nothing.
    fn import_legacy(&self) -> Result<u32, String> {
        let root = self.app_data.join("local-captures");
        if !root.is_dir() {
            return Ok(0);
        }
        let mut imported = 0;
        for month in fs::read_dir(&root).map_err(err)? {
            let Ok(month) = month else {
                continue;
            };
            let Ok(files) = fs::read_dir(month.path()) else {
                continue;
            };
            for file in files.flatten() {
                let path = file.path();
                if has_extension(&path, "json") && self.import_legacy_capture(&path).is_some() {
                    imported += 1;
                }
            }
        }
        Ok(imported)
    }

    fn import_legacy_capture(&self, sidecar: &Path) -> Option<()> {
        let raw = fs::read_to_string(sidecar).ok()?;
        let mut meta: serde_json::Value = serde_json::from_str(&raw).ok()?;
        let object = meta.as_object_mut()?;
        let id = library_entry_id(object.get("id")?.as_str()?)
            .ok()?
            .to_string();

        let _guard = library_lock();
        if self.entry_path(&id).ok()?.exists() {
            return None;
        }
        let media_kind =
            normalized_media_kind(object.get("mediaKind").and_then(|kind| kind.as_str()));
        let preferred = sidecar.with_extension(media_extension(media_kind));
        let media = if preferred.is_file() {
            preferred
        } else {
            ["png", "mp4"]
                .into_iter()
                .map(|extension| sidecar.with_extension(extension))
                .find(|candidate| candidate.is_file())?
        };
        // The embedded preview made the old sidecars large. The thumbnail file replaces it, so it
        // is dropped from the metadata.
        let preview = object.remove("previewBase64");
        let from_media = if has_extension(&media, "png") {
            fs::read(&media)
                .ok()
                .and_then(|bytes| image::load_from_memory(&bytes).ok())
        } else {
            None
        };
        let picture = from_media.or_else(|| {
            let bytes = BASE64.decode(preview.as_ref()?.as_str()?).ok()?;
            image::load_from_memory(&bytes).ok()
        });
        let entry = LibraryEntryFile {
            thumb_path: picture.and_then(|image| self.refresh_thumb(&id, image)),
            file_path: Some(path_string(&media)),
            id,
            meta,
        };
        self.write_entry(&entry).ok()
    }
}

/// Adds a folder to the asset protocol scope, which `convertFileSrc` URLs are checked against. The
/// library folder is chosen at runtime, so it cannot be listed in `tauri.conf.json`. The scope
/// resolves a folder's real path when it is added, so a folder added before it existed is added
/// again once it does.
fn allow_asset_dir(app: &AppHandle, dir: &Path) {
    let key = (dir.to_path_buf(), dir.is_dir());
    if let Ok(mut allowed) = ASSET_SCOPE_DIRS.lock() {
        if allowed.contains(&key) {
            return;
        }
        allowed.push(key);
    }
    let _ = app.asset_protocol_scope().allow_directory(dir, true);
}

/// Opens the asset protocol to the library index and to every folder that can hold library media.
/// Called at startup and after any command that may have created or changed one of those folders.
pub(crate) fn allow_library_asset_dirs(app: &AppHandle) {
    let Ok(paths) = LibraryPaths::of(app) else {
        return;
    };
    allow_asset_dir(app, &paths.app_data.join("library"));
    for dir in paths.roots() {
        allow_asset_dir(app, &dir);
    }
}

/// Resolves a capture path for reading, with the checks of [`LibraryPaths::validated_source`].
/// Deleting goes through a stricter check limited to the app data folder, so files in the user's
/// folders are only removed through their library entry.
pub(crate) fn validated_capture_source_path(
    app: &AppHandle,
    path: &str,
) -> Result<PathBuf, String> {
    LibraryPaths::of(app)?.validated_source(path)
}

#[tauri::command]
pub(crate) async fn library_config(app: AppHandle) -> Result<LibraryConfig, String> {
    Ok(LibraryPaths::of(&app)?.config_snapshot())
}

#[tauri::command]
pub(crate) async fn library_pick_folder(
    app: AppHandle,
    title: Option<String>,
) -> Result<Option<String>, String> {
    let title = title
        .map(|value| value.replace('\0', "").trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "Choose the capture folder".to_string());
    let mut dialog = rfd::FileDialog::new().set_title(title);
    // The library folder is created by the first capture, so the dialog opens on the closest folder
    // that exists.
    let current = LibraryPaths::of(&app)?.library_dir();
    if let Some(existing) = current.ancestors().find(|path| path.is_dir()) {
        dialog = dialog.set_directory(existing);
    }
    // The native dialog blocks the calling thread, so it runs on a blocking worker.
    let picked = tauri::async_runtime::spawn_blocking(move || dialog.pick_folder())
        .await
        .map_err(err)?;
    Ok(picked.map(|path| path_string(&path)))
}

#[tauri::command]
pub(crate) async fn library_set_folder(
    app: AppHandle,
    path: Option<String>,
) -> Result<LibraryConfig, String> {
    let config = LibraryPaths::of(&app)?.set_folder(path)?;
    allow_library_asset_dirs(&app);
    Ok(config)
}

#[tauri::command]
pub(crate) async fn library_list(app: AppHandle) -> Result<Vec<LibraryRecord>, String> {
    LibraryPaths::of(&app)?.list()
}

#[tauri::command]
pub(crate) async fn library_save_image(
    app: AppHandle,
    payload: LibrarySaveImage,
) -> Result<LibraryRecord, String> {
    let record = LibraryPaths::of(&app)?.save_image(payload)?;
    // The first save creates the library folder, which then has to be added to the asset scope.
    allow_library_asset_dirs(&app);
    Ok(record)
}

#[tauri::command]
pub(crate) async fn library_save_video(
    app: AppHandle,
    payload: LibrarySaveVideo,
) -> Result<LibraryRecord, String> {
    let record = LibraryPaths::of(&app)?.save_video(payload)?;
    allow_library_asset_dirs(&app);
    Ok(record)
}

#[tauri::command]
pub(crate) async fn library_update_entry(
    app: AppHandle,
    id: String,
    metadata_json: String,
) -> Result<(), String> {
    LibraryPaths::of(&app)?.update_entry(&id, &metadata_json)
}

#[tauri::command]
pub(crate) async fn library_replace_image(
    app: AppHandle,
    id: String,
    png_base64: String,
    metadata_json: String,
) -> Result<LibraryRecord, String> {
    LibraryPaths::of(&app)?.replace_image(&id, &png_base64, &metadata_json)
}

#[tauri::command]
pub(crate) async fn library_delete_entry(
    app: AppHandle,
    id: String,
    delete_file: bool,
) -> Result<(), String> {
    LibraryPaths::of(&app)?.delete_entry(&id, delete_file)
}

#[tauri::command]
pub(crate) async fn library_read_image(app: AppHandle, id: String) -> Result<String, String> {
    Ok(BASE64.encode(LibraryPaths::of(&app)?.image_bytes(&id)?))
}

/// Copies an image capture to the clipboard as a bitmap.
#[tauri::command]
pub(crate) async fn library_copy_image(app: AppHandle, id: String) -> Result<(), String> {
    copy_png_bytes_to_clipboard(&LibraryPaths::of(&app)?.image_bytes(&id)?)
}

#[tauri::command]
pub(crate) async fn library_import_legacy(app: AppHandle) -> Result<u32, String> {
    LibraryPaths::of(&app)?.import_legacy()
}

/// Opens the library folder in the system file manager, creating it if needed.
#[tauri::command]
pub(crate) async fn open_library_folder(app: AppHandle) -> Result<(), String> {
    let dir = LibraryPaths::of(&app)?.library_dir();
    fs::create_dir_all(&dir).map_err(|error| {
        format!(
            "The capture folder is not available ({}): {error}",
            dir.display()
        )
    })?;
    allow_library_asset_dirs(&app);
    tauri_plugin_opener::open_path(&dir, None::<&str>).map_err(err)
}

#[cfg(test)]
mod tests;
