//! Capture files that live outside the library. This covers pending captures waiting for an
//! upload, chunked reads and hashing for uploads, and the "Save as" and "Show in folder" actions.

use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
};
use tauri::AppHandle;
#[cfg(not(test))]
use tauri::Manager;

use crate::library::validated_capture_source_path;
use crate::util::{err, remove_file_if_present};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LocalCaptureSave {
    file_path: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CaptureFileInfo {
    file_path: String,
    size: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CaptureFileChunk {
    bytes_base64: String,
    bytes_read: usize,
}

/// Validates an id that is used as a file name: 1 to 128 ASCII letters, digits, `-` or `_`.
pub(crate) fn pending_capture_id(id: &str) -> Result<&str, String> {
    if id.is_empty() || id.len() > 128 {
        return Err("Invalid pending capture id".to_string());
    }

    if id
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        Ok(id)
    } else {
        Err("Invalid pending capture id".to_string())
    }
}

/// Maps a media kind sent by the frontend to `"image"` or `"video"`. Anything unrecognized counts
/// as an image.
pub(crate) fn normalized_media_kind(value: Option<&str>) -> &'static str {
    match value
        .unwrap_or("image")
        .trim()
        .to_ascii_lowercase()
        .as_str()
    {
        "video" => "video",
        _ => "image",
    }
}

pub(crate) fn media_extension(media_kind: &str) -> &'static str {
    match normalized_media_kind(Some(media_kind)) {
        "video" => "mp4",
        _ => "png",
    }
}

pub(crate) fn media_mime_type(media_kind: &str) -> &'static str {
    match normalized_media_kind(Some(media_kind)) {
        "video" => "video/mp4",
        _ => "image/png",
    }
}

/// Path of a pending capture, which stays in the app data folder until it has been sent.
fn pending_capture_path_for_kind(
    app: &AppHandle,
    id: &str,
    media_kind: &str,
) -> Result<PathBuf, String> {
    let id = pending_capture_id(id)?;
    let dir = app_data_root(app)?.join("pending-captures");
    fs::create_dir_all(&dir).map_err(err)?;
    Ok(dir.join(format!("{id}.{}", media_extension(media_kind))))
}

fn pending_capture_path(app: &AppHandle, id: &str) -> Result<PathBuf, String> {
    pending_capture_path_for_kind(app, id, "image")
}

/// Reduces a file name sent by the frontend to safe ASCII characters, forces the extension of
/// `media_kind` and limits the length to 120 bytes.
pub(crate) fn safe_local_media_filename(filename: &str, media_kind: &str) -> String {
    let extension = media_extension(media_kind);
    let mut clean = filename
        .replace('\0', "")
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
        .collect::<String>();
    let expected_suffix = format!(".{extension}");
    if !clean.to_ascii_lowercase().ends_with(&expected_suffix) {
        if let Some((stem, _)) = clean.rsplit_once('.') {
            clean = stem.to_string();
        }
        clean.push_str(&expected_suffix);
    }
    let max_len = 120;
    if clean.len() > max_len {
        let stem_len = max_len.saturating_sub(expected_suffix.len());
        clean = format!("{}{}", &clean[..stem_len], expected_suffix);
    }
    if clean == expected_suffix {
        format!("dendro-capture.{extension}")
    } else {
        clean
    }
}

/// The app data folder, created if missing.
pub(crate) fn app_data_root(app: &AppHandle) -> Result<PathBuf, String> {
    #[cfg(not(test))]
    let root = app.path().app_data_dir().map_err(err)?;
    #[cfg(test)]
    let root = crate::desktop::state(app)
        .store
        .lock()
        .unwrap()
        .base
        .join("test-data");
    fs::create_dir_all(&root).map_err(err)?;
    Ok(root)
}

/// Resolves `path` and accepts it only if it is an existing file inside the app data folder.
fn validated_app_data_file_path(app: &AppHandle, path: &str) -> Result<PathBuf, String> {
    let root = app_data_root(app)?.canonicalize().map_err(err)?;
    let candidate = PathBuf::from(path).canonicalize().map_err(err)?;
    if !candidate.starts_with(&root) {
        return Err("Capture file is outside the DendroCapture data folder".to_string());
    }
    if !candidate.is_file() {
        return Err("Capture file no longer exists".to_string());
    }
    Ok(candidate)
}

#[tauri::command]
pub(crate) async fn save_pending_capture(
    app: AppHandle,
    id: String,
    png_base64: String,
) -> Result<(), String> {
    let bytes = BASE64.decode(png_base64).map_err(err)?;
    let path = pending_capture_path(&app, &id)?;
    fs::write(path, bytes).map_err(err)
}

#[tauri::command]
pub(crate) async fn save_pending_capture_file(
    app: AppHandle,
    id: String,
    source_path: String,
    media_kind: Option<String>,
) -> Result<CaptureFileInfo, String> {
    let media_kind = normalized_media_kind(media_kind.as_deref());
    let source = validated_app_data_file_path(&app, &source_path)?;
    let path = pending_capture_path_for_kind(&app, &id, media_kind)?;
    fs::copy(&source, &path).map_err(err)?;
    let size = fs::metadata(&path).map_err(err)?.len();
    Ok(CaptureFileInfo {
        file_path: path.to_string_lossy().to_string(),
        size,
    })
}

#[tauri::command]
pub(crate) async fn read_pending_capture(app: AppHandle, id: String) -> Result<String, String> {
    let path = pending_capture_path(&app, &id)?;
    let bytes = fs::read(path).map_err(err)?;
    Ok(BASE64.encode(bytes))
}

#[tauri::command]
pub(crate) async fn pending_capture_file_info(
    app: AppHandle,
    id: String,
    media_kind: Option<String>,
) -> Result<CaptureFileInfo, String> {
    let path =
        pending_capture_path_for_kind(&app, &id, normalized_media_kind(media_kind.as_deref()))?;
    let size = fs::metadata(&path).map_err(err)?.len();
    Ok(CaptureFileInfo {
        file_path: path.to_string_lossy().to_string(),
        size,
    })
}

#[tauri::command]
pub(crate) async fn capture_file_info(
    app: AppHandle,
    path: String,
) -> Result<CaptureFileInfo, String> {
    let path = validated_capture_source_path(&app, &path)?;
    let size = fs::metadata(&path).map_err(err)?.len();
    Ok(CaptureFileInfo {
        file_path: path.to_string_lossy().to_string(),
        size,
    })
}

/// Reads up to `length` bytes (at most 16 MiB) at `offset`, so large recordings can be uploaded in
/// parts.
#[tauri::command]
pub(crate) async fn read_capture_file_chunk(
    app: AppHandle,
    path: String,
    offset: u64,
    length: usize,
) -> Result<CaptureFileChunk, String> {
    let path = validated_capture_source_path(&app, &path)?;
    let mut file = fs::File::open(path).map_err(err)?;
    let length = length.clamp(1, 16 * 1024 * 1024);
    let mut buffer = vec![0_u8; length];
    use std::io::{Read as _, Seek as _, SeekFrom};
    file.seek(SeekFrom::Start(offset)).map_err(err)?;
    let bytes_read = file.read(&mut buffer).map_err(err)?;
    buffer.truncate(bytes_read);
    Ok(CaptureFileChunk {
        bytes_base64: BASE64.encode(buffer),
        bytes_read,
    })
}

/// Returns the hex SHA-256 digest of a capture file.
#[tauri::command]
pub(crate) async fn sha256_capture_file(app: AppHandle, path: String) -> Result<String, String> {
    let path = validated_capture_source_path(&app, &path)?;
    let mut file = fs::File::open(path).map_err(err)?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0_u8; 1024 * 1024];
    loop {
        let read = file.read(&mut buffer).map_err(err)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>())
}

/// Deletes a file in the app data folder. Files in the user's library folders are only removed
/// through their library entry.
#[tauri::command]
pub(crate) fn delete_capture_file(app: AppHandle, path: String) -> Result<(), String> {
    let path = validated_app_data_file_path(&app, &path)?;
    remove_file_if_present(&path)
}

#[tauri::command]
pub(crate) fn delete_pending_capture(app: AppHandle, id: String) -> Result<(), String> {
    for media_kind in ["image", "video"] {
        let path = pending_capture_path_for_kind(&app, &id, media_kind)?;
        remove_file_if_present(&path)?;
    }
    Ok(())
}

/// Asks where to save a capture and writes it there. The capture is either an image passed as
/// base64 PNG or a file in one of the capture folders. Returns `None` when the dialog is canceled.
#[tauri::command]
pub(crate) async fn save_capture_as(
    app: AppHandle,
    suggested_filename: String,
    png_base64: Option<String>,
    source_path: Option<String>,
) -> Result<Option<LocalCaptureSave>, String> {
    let extension = Path::new(&suggested_filename)
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("png")
        .to_ascii_lowercase();
    let filter_name = match extension.as_str() {
        "mp4" => "MP4 video",
        "gif" => "GIF animation",
        _ => "PNG image",
    };
    let dialog = rfd::FileDialog::new()
        .set_title("Save capture as")
        .set_file_name(&suggested_filename)
        .add_filter(filter_name, std::slice::from_ref(&extension));
    // The native dialog blocks the calling thread, so it runs on a blocking worker.
    let picked = tauri::async_runtime::spawn_blocking(move || dialog.save_file())
        .await
        .map_err(err)?;
    let Some(mut target) = picked else {
        return Ok(None);
    };
    if target.extension().is_none() {
        target.set_extension(&extension);
    }
    if let Some(png_base64) = png_base64 {
        let bytes = BASE64.decode(png_base64).map_err(err)?;
        image::load_from_memory(&bytes).map_err(err)?;
        fs::write(&target, bytes).map_err(err)?;
    } else if let Some(source_path) = source_path {
        let source = validated_capture_source_path(&app, &source_path)?;
        fs::copy(&source, &target).map_err(err)?;
    } else {
        return Err("Nothing to save".to_string());
    }
    Ok(Some(LocalCaptureSave {
        file_path: target.to_string_lossy().to_string(),
    }))
}

#[tauri::command]
pub(crate) async fn reveal_in_folder(path: String) -> Result<(), String> {
    if !Path::new(&path).exists() {
        return Err("File no longer exists".to_string());
    }
    tauri_plugin_opener::reveal_item_in_dir(&path).map_err(err)
}

#[tauri::command]
pub(crate) async fn reveal_pending_capture(app: AppHandle, id: String) -> Result<(), String> {
    let path = pending_capture_path(&app, &id)?;
    if !path.exists() {
        return Err("Capture file no longer exists".to_string());
    }
    tauri_plugin_opener::reveal_item_in_dir(&path).map_err(err)
}
