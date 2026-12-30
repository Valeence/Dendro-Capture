//! Copying captures to the clipboard. Images are placed as bitmaps through `arboard`. Files are
//! placed as a `CF_HDROP` file list, the way File Explorer copies them.

use arboard::{Clipboard, ImageData};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use std::{
    borrow::Cow,
    path::{Path, PathBuf},
};
use tauri::AppHandle;

use crate::library::validated_capture_source_path;
use crate::util::{err, path_string};

/// Copies a capture's file to the clipboard as a file, the way File Explorer does, so it can be
/// pasted into a chat, an email or a folder unchanged.
#[tauri::command]
pub(crate) async fn copy_file_to_clipboard(app: AppHandle, path: String) -> Result<(), String> {
    let source = validated_capture_source_path(&app, &path)?;
    set_clipboard_files(&[plain_path(&source)])
}

/// Strips the `\\?\` prefix of a canonical Windows path. File Explorer and most paste targets do
/// not accept paths in that form.
fn plain_path(path: &Path) -> PathBuf {
    let text = path_string(path);
    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{rest}"));
    }
    if let Some(rest) = text.strip_prefix(r"\\?\") {
        return PathBuf::from(rest);
    }
    path.to_path_buf()
}

/// Places `paths` on the clipboard as a `CF_HDROP` file list with a copy drop effect.
#[cfg(target_os = "windows")]
fn set_clipboard_files(paths: &[PathBuf]) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use std::time::Duration;
    use windows_sys::Win32::Foundation::GlobalFree;
    use windows_sys::Win32::System::DataExchange::{
        CloseClipboard, EmptyClipboard, OpenClipboard, RegisterClipboardFormatW, SetClipboardData,
    };
    use windows_sys::Win32::System::Memory::{
        GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE, GMEM_ZEROINIT,
    };
    use windows_sys::Win32::UI::Shell::DROPFILES;
    const CF_HDROP: u32 = 15;
    const DROPEFFECT_COPY: u32 = 1;

    // DROPFILES is followed by the paths as wide strings, each null-terminated, with an extra null
    // at the end.
    let mut wide: Vec<u16> = Vec::new();
    for path in paths {
        wide.extend(path.as_os_str().encode_wide());
        wide.push(0);
    }
    wide.push(0);
    let header = std::mem::size_of::<DROPFILES>();

    unsafe {
        let files = GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, header + wide.len() * 2);
        if files.is_null() {
            return Err("Not enough memory to copy the file".to_string());
        }
        let base = GlobalLock(files) as *mut u8;
        if base.is_null() {
            GlobalFree(files);
            return Err("Not enough memory to copy the file".to_string());
        }
        let drop = base as *mut DROPFILES;
        (*drop).pFiles = header as u32;
        (*drop).fWide = 1;
        std::ptr::copy_nonoverlapping(wide.as_ptr() as *const u8, base.add(header), wide.len() * 2);
        GlobalUnlock(files);

        // Another program may hold the clipboard briefly, so opening it is retried for up to half a
        // second.
        let mut opened = false;
        for _ in 0..20 {
            if OpenClipboard(std::ptr::null_mut()) != 0 {
                opened = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        if !opened {
            GlobalFree(files);
            return Err("The clipboard is busy, try again".to_string());
        }
        EmptyClipboard();
        if SetClipboardData(CF_HDROP, files).is_null() {
            CloseClipboard();
            GlobalFree(files);
            return Err("The file could not be copied".to_string());
        }
        // The clipboard owns `files` once SetClipboardData succeeds. A "Preferred DropEffect" of
        // copy makes pasting copy the file rather than move it.
        let effect_format = RegisterClipboardFormatW(windows_sys::w!("Preferred DropEffect"));
        let effect = GlobalAlloc(GMEM_MOVEABLE, 4);
        if !effect.is_null() {
            let value = GlobalLock(effect) as *mut u32;
            if !value.is_null() {
                *value = DROPEFFECT_COPY;
                GlobalUnlock(effect);
                if SetClipboardData(effect_format, effect).is_null() {
                    GlobalFree(effect);
                }
            } else {
                GlobalFree(effect);
            }
        }
        CloseClipboard();
    }
    Ok(())
}

#[cfg(not(target_os = "windows"))]
fn set_clipboard_files(_paths: &[PathBuf]) -> Result<(), String> {
    Err("Copying files is only available on Windows for now".to_string())
}

/// Copies a base64 PNG image to the clipboard as a bitmap.
#[tauri::command]
pub(crate) async fn copy_png_to_clipboard(png_base64: String) -> Result<(), String> {
    let bytes = BASE64.decode(png_base64).map_err(err)?;
    copy_png_bytes_to_clipboard(&bytes)
}

pub(crate) fn copy_png_bytes_to_clipboard(bytes: &[u8]) -> Result<(), String> {
    let image = image::load_from_memory(bytes).map_err(err)?.to_rgba8();
    let width = image.width() as usize;
    let height = image.height() as usize;
    let mut clipboard = Clipboard::new().map_err(err)?;
    clipboard
        .set_image(ImageData {
            width,
            height,
            bytes: Cow::Owned(image.into_raw()),
        })
        .map_err(err)
}
