//! Import manuel des fichiers locaux de Dendro Capture 0.2.x. L'ancien index
//! et ses médias restent en lecture seule. Pas de copie du profil WebView,
//! des autorisations, des liens en ligne ou de la file d'envoi.
use super::*;
use std::io::{Read, Seek};
use std::os::windows::fs::MetadataExt;

const SOURCE: &str = "com.dendrostudios.capture";
const MAX_ENTRY: u64 = 4 * 1024 * 1024;
const ALLOWED: &[&str] = &[
    "mode",
    "mediaKind",
    "mimeType",
    "capturedAt",
    "width",
    "height",
    "displayWidth",
    "displayHeight",
    "scaleFactor",
    "durationMs",
    "frameRate",
    "hasAudio",
    "appName",
    "windowTitle",
    "sourceName",
    "appVersion",
    "edited",
    "compressed",
    "compressedFrom",
    "ocrText",
    "ocrState",
];

#[derive(Default, Debug, Serialize, PartialEq)]
pub(crate) struct ImportReport {
    copied: u32,
    existing: u32,
    skipped: u32,
}

fn ordinary(path: &Path, dir: bool, limit: u64) -> bool {
    fs::symlink_metadata(path).is_ok_and(|m| {
        m.file_attributes() & 0x400 == 0
            && if dir {
                m.is_dir()
            } else {
                m.is_file() && m.len() <= limit
            }
    })
}
fn local(path: &Path) -> bool {
    use std::path::{Component, Prefix};
    path.is_absolute()
        && matches!(path.components().next(),Some(Component::Prefix(p))
        if matches!(p.kind(),Prefix::Disk(_)|Prefix::VerbatimDisk(_)))
}
fn metadata(path: &Path) -> Option<LibraryEntryFile> {
    if !ordinary(path, false, MAX_ENTRY) || !has_extension(path, "json") {
        return None;
    }
    let mut entry = read_library_entry_file(path)?;
    let fields = entry.meta.as_object_mut()?;
    if fields.get("capturedAt")?.as_str()?.is_empty() {
        return None;
    }
    fields.retain(|name, _| ALLOWED.contains(&name.as_str()));
    fields.insert("id".into(), entry.id.clone().into());
    Some(entry)
}
fn format(file: &mut fs::File, path: &Path) -> Option<(&'static str, &'static str)> {
    let mut signature = [0u8; 12];
    file.read_exact(&mut signature).ok()?;
    file.rewind().ok()?;
    if signature.starts_with(b"\x89PNG\r\n\x1a\n") && has_extension(path, "png") {
        Some(("image", "png"))
    } else if signature.starts_with(&[255, 216, 255])
        && (has_extension(path, "jpg") || has_extension(path, "jpeg"))
    {
        Some(("image", "jpg"))
    } else if &signature[4..8] == b"ftyp" && has_extension(path, "mp4") {
        Some(("video", "mp4"))
    } else {
        None
    }
}
impl LibraryPaths {
    fn previous(&self) -> Option<Self> {
        let app_data = self.app_data.parent()?.join(SOURCE);
        if !ordinary(&app_data, true, 0)
            || !ordinary(&app_data.join("library"), true, 0)
            || !ordinary(&app_data.join("library/entries"), true, 0)
        {
            return None;
        }
        Some(Self {
            app_data,
            default_dir: self.default_dir.clone(),
        })
    }
    pub(super) fn previous_available(&self) -> bool {
        self.previous().is_some()
    }

    fn migrate_dendro(&self) -> Result<ImportReport, String> {
        let old = self
            .previous()
            .ok_or("Bibliothèque Dendro Capture introuvable.")?;
        let mut report = ImportReport::default();
        let mut roots = vec![
            old.default_dir.clone(),
            old.cache_dir(),
            old.app_data.join("captures"),
        ];
        if ordinary(&old.app_data.join("config.json"), false, MAX_ENTRY) {
            roots.extend(old.roots());
        }
        let roots: Vec<_> = roots
            .into_iter()
            .filter(|r| local(r) && r.parent().is_some())
            .filter_map(|r| r.canonicalize().ok())
            .filter(|r| local(r) && r.parent().is_some())
            .collect();
        for row in fs::read_dir(old.app_data.join("library/entries")).map_err(err)? {
            let Some(mut item) = row.ok().and_then(|r| metadata(&r.path())) else {
                report.skipped += 1;
                continue;
            };
            let _guard = library_lock();
            if self.entry_path(&item.id)?.try_exists().map_err(err)? {
                report.existing += 1;
                continue;
            }
            let origin = item
                .file_path
                .as_deref()
                .map(Path::new)
                .filter(|p| local(p))
                .filter(|p| ordinary(p, false, u64::MAX))
                .and_then(|p| p.canonicalize().ok())
                .filter(|p| roots.iter().any(|r| p.starts_with(r)));
            let Some(origin) = origin else {
                report.skipped += 1;
                continue;
            };
            let Ok(mut input) = fs::File::open(&origin) else {
                report.skipped += 1;
                continue;
            };
            let Some((kind, ext)) = format(&mut input, &origin) else {
                report.skipped += 1;
                continue;
            };
            item.meta["mediaKind"] = kind.into();
            item.meta["mimeType"] = match ext {
                "jpg" => "image/jpeg",
                "mp4" => "video/mp4",
                _ => "image/png",
            }
            .into();
            let folder = self.kept_media_dir(kind).join("Import-Dendro");
            fs::create_dir_all(&folder).map_err(err)?;
            let mut dest = folder.join(format!("dendro-{}.{}", item.id, ext));
            if dest.exists() {
                dest = folder.join(format!("dendro-{}-{}.{}", item.id, unique_stamp(), ext));
            }
            let mut output = fs::File::create_new(&dest).map_err(err)?;
            let copied = std::io::copy(&mut input, &mut output).and_then(|_| output.sync_all());
            drop(output);
            if let Err(e) = copied {
                let _ = fs::remove_file(dest);
                return Err(err(e));
            }
            item.file_path = Some(path_string(&dest));
            item.thumb_path = None;
            let thumb = old
                .app_data
                .join("library/thumbs")
                .join(format!("{}.jpg", item.id));
            if ordinary(&old.app_data.join("library/thumbs"), true, 0)
                && ordinary(&thumb, false, MAX_ENTRY)
            {
                if let Ok(bytes) = fs::read(&thumb) {
                    if bytes.starts_with(&[255, 216, 255]) {
                        if let Ok(target) = self.thumb_path(&item.id) {
                            if !target.exists() && write_file_atomic(&target, &bytes).is_ok() {
                                item.thumb_path = Some(path_string(&target));
                            }
                        }
                    }
                }
            }
            if let Err(e) = self.write_entry(&item) {
                let _ = fs::remove_file(dest);
                if let Some(t) = item.thumb_path {
                    let _ = fs::remove_file(t);
                }
                return Err(e);
            }
            report.copied += 1;
        }
        Ok(report)
    }
}

#[tauri::command]
pub(crate) async fn import_dendro_library(app: AppHandle) -> Result<ImportReport, String> {
    let paths = LibraryPaths::of(&app)?;
    let report = tauri::async_runtime::spawn_blocking(move || paths.migrate_dendro())
        .await
        .map_err(err)?;
    allow_library_asset_dirs(&app);
    report
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn copies_local_media_and_ocr_without_accounts_unsafe_paths_or_duplicates() {
        let folder = std::env::temp_dir().join(format!(
            "dendro-migration-{}-{}",
            std::process::id(),
            unique_stamp()
        ));
        let target = LibraryPaths {
            app_data: folder.join("com.dendrostudios.dendroapp"),
            default_dir: folder.join("pictures"),
        };
        let old = LibraryPaths {
            app_data: folder.join(SOURCE),
            default_dir: target.default_dir.clone(),
        };
        assert!(!target.previous_available());
        let mut samples = Vec::new();
        for (id, keep) in [("local-1", true), ("cache", false)] {
            let capture=old.save_image(LibrarySaveImage{
                id:id.to_string(),filename:"sample.png".into(),subfolder:"test".into(),
                png_base64:BASE64.encode(include_bytes!(concat!(env!("CARGO_MANIFEST_DIR"), "/icons/32x32.png"))),
                metadata_json:json!({"capturedAt":"2026-01-03","id":id,"ocrText":"bonjour","googleDriveFileId":"example","assetUrl":"ignored"}).to_string(),
                keep_file:keep,
            }).unwrap();
            let f = capture.file_path.unwrap();
            samples.push((fs::read(&f).unwrap(), f));
        }
        assert!(target.previous_available());
        let other = folder.join("outside.png");
        fs::copy(&samples[0].1, &other).unwrap();
        let mut invalid = old.read_entry("cache").unwrap();
        invalid.id = "foreign".into();
        invalid.file_path = Some(path_string(&other));
        old.write_entry(&invalid).unwrap();
        fs::write(old.entry_path("broken").unwrap(), b"{}").unwrap();
        assert_eq!(
            target.migrate_dendro().unwrap(),
            ImportReport {
                copied: 2,
                existing: 0,
                skipped: 2
            }
        );
        assert_eq!(
            target.migrate_dendro().unwrap(),
            ImportReport {
                copied: 0,
                existing: 2,
                skipped: 2
            }
        );
        for row in target.list().unwrap() {
            assert!(row.file_exists && !row.cached && row.thumb_path.is_some());
            assert!(
                row.metadata_json.contains("bonjour") && !row.metadata_json.contains("googleDrive")
            );
            target.delete_entry(&row.id, true).unwrap();
        }
        for (bytes, path) in samples {
            assert_eq!(fs::read(path).unwrap(), bytes);
        }
        fs::remove_dir_all(folder).unwrap();
    }
}
