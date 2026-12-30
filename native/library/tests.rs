use super::*;
use image::{ImageOutputFormat, RgbaImage};
use std::time::Duration;

/// A library in a temporary folder, so tests do not touch the real app data or Pictures folders.
struct TestLibrary {
    root: PathBuf,
    paths: LibraryPaths,
}

impl TestLibrary {
    fn new() -> Self {
        let root = std::env::temp_dir().join(format!(
            "dendrocapture-test-{}-{}",
            std::process::id(),
            unique_stamp()
        ));
        let app_data = root.join("app-data");
        fs::create_dir_all(&app_data).unwrap();
        let paths = LibraryPaths {
            app_data,
            default_dir: root.join("pictures").join(LIBRARY_FOLDER_NAME),
        };
        Self { root, paths }
    }

    fn save_image(&self, id: &str, filename: &str, keep_file: bool) -> LibraryRecord {
        self.paths
            .save_image(LibrarySaveImage {
                id: id.to_string(),
                filename: filename.to_string(),
                subfolder: String::new(),
                png_base64: png_base64(40, 20, [200, 40, 40, 255]),
                metadata_json: json!({ "id": id, "note": "first" }).to_string(),
                keep_file,
            })
            .unwrap()
    }
}

impl Drop for TestLibrary {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

fn png_bytes(width: u32, height: u32, rgba: [u8; 4]) -> Vec<u8> {
    let image = RgbaImage::from_pixel(width, height, image::Rgba(rgba));
    let mut out = Cursor::new(Vec::new());
    DynamicImage::ImageRgba8(image)
        .write_to(&mut out, ImageOutputFormat::Png)
        .unwrap();
    out.into_inner()
}

fn png_base64(width: u32, height: u32, rgba: [u8; 4]) -> String {
    BASE64.encode(png_bytes(width, height, rgba))
}

fn thumb_image(record: &LibraryRecord) -> image::RgbImage {
    let bytes = fs::read(record.thumb_path.as_deref().unwrap()).unwrap();
    image::load_from_memory_with_format(&bytes, image::ImageFormat::Jpeg)
        .unwrap()
        .to_rgb8()
}

#[test]
fn image_is_saved_with_thumbnail_and_index_entry() {
    let library = TestLibrary::new();
    let record = library.save_image("cap-1", "shot.png", true);

    let file = PathBuf::from(record.file_path.as_deref().unwrap());
    assert_eq!(
        file,
        library
            .paths
            .default_dir
            .join("Images")
            .join("captures")
            .join("shot.png")
    );
    assert!(record.file_exists);
    assert_eq!(record.file_size, fs::metadata(&file).unwrap().len());
    assert_eq!(thumb_image(&record).dimensions(), (40, 20));

    // The index entry has exactly the documented shape.
    let entry_path = library
        .paths
        .app_data
        .join("library")
        .join("entries")
        .join("cap-1.json");
    let entry: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(entry_path).unwrap()).unwrap();
    assert_eq!(entry["id"], "cap-1");
    assert_eq!(entry["filePath"], path_string(&file));
    assert_eq!(entry["thumbPath"], record.thumb_path.clone().unwrap());
    assert_eq!(entry["meta"]["note"], "first");
    assert_eq!(entry.as_object().unwrap().len(), 4);

    let listed = library.paths.list().unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].id, "cap-1");
    let meta: serde_json::Value = serde_json::from_str(&listed[0].metadata_json).unwrap();
    assert_eq!(meta["note"], "first");
}

#[test]
fn existing_files_are_never_overwritten() {
    let library = TestLibrary::new();
    let dir = library.paths.default_dir.join("Images").join("captures");
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("shot.png"), b"a file that was already there").unwrap();

    let first = library.save_image("cap-1", "shot.png", true);
    let second = library.save_image("cap-2", "shot.png", true);

    assert_eq!(
        first.file_path.unwrap(),
        path_string(&dir.join("shot-2.png"))
    );
    assert_eq!(
        second.file_path.unwrap(),
        path_string(&dir.join("shot-3.png"))
    );
    assert_eq!(
        fs::read(dir.join("shot.png")).unwrap(),
        b"a file that was already there"
    );
}

#[test]
fn saving_the_same_capture_again_rewrites_its_own_file() {
    let library = TestLibrary::new();
    let first = library.save_image("cap-1", "shot.png", true);
    let second = library.save_image("cap-1", "shot.png", true);
    assert_eq!(first.file_path, second.file_path);
    let dir = library.paths.default_dir.join("Images").join("captures");
    assert_eq!(fs::read_dir(dir).unwrap().count(), 1);
}

#[test]
fn image_not_kept_goes_to_the_offline_cache() {
    let library = TestLibrary::new();
    let record = library.save_image("cap-1", "shot.png", false);
    let file = PathBuf::from(record.file_path.as_deref().unwrap());
    assert!(record.cached);
    assert!(record.file_exists);
    assert!(file.starts_with(library.paths.app_data.join("library").join("cache")));
    assert!(record.thumb_path.is_some());
    // Nothing was created in the user's media folder.
    assert!(!library.paths.default_dir.exists());

    // Replacing its picture rewrites the cached file in place.
    let replaced = library
        .paths
        .replace_image("cap-1", &png_base64(10, 10, [1, 2, 3, 255]), "{}")
        .unwrap();
    assert_eq!(replaced.file_path, record.file_path);
    assert_eq!(thumb_image(&replaced).dimensions(), (10, 10));
}

#[test]
fn the_cache_lets_its_oldest_files_go() {
    let library = TestLibrary::new();
    let cache = library.paths.cache_dir().join("captures");
    fs::create_dir_all(&cache).unwrap();
    // Three files, the first one the oldest.
    let mut written = Vec::new();
    for name in ["old.bin", "mid.bin", "new.bin"] {
        let path = cache.join(name);
        let file = fs::File::create(&path).unwrap();
        file.set_len(LIBRARY_CACHE_BYTES / 2).unwrap();
        drop(file);
        written.push(path);
        std::thread::sleep(Duration::from_millis(30));
    }
    library.paths.prune_cache(Some(&written[0]));
    // `keep` stays even though it is the oldest, and the next oldest is evicted.
    assert!(written[0].exists());
    assert!(!written[1].exists());
    assert!(written[2].exists());
}

#[test]
fn a_compressed_file_replaces_or_joins_its_capture() {
    let library = TestLibrary::new();
    let record = library.save_image("cap-1", "shot.png", true);
    let original = PathBuf::from(record.file_path.as_deref().unwrap());
    let dir = library.paths.compress_dir().unwrap();

    // Kept as a copy, the result becomes a new capture next to the original.
    let temp = dir.join("cap-1-a.jpg");
    fs::write(&temp, b"jpeg").unwrap();
    let copy = library
        .paths
        .commit_compressed(CompressCommit {
            id: "cap-1".into(),
            temp_path: path_string(&temp),
            new_id: Some("cap-2".into()),
            metadata_json: "{}".into(),
            suffix: None,
            thumb_path: None,
        })
        .unwrap();
    assert_eq!(
        PathBuf::from(copy.file_path.unwrap()),
        original.with_file_name("shot-compressed.jpg")
    );
    assert!(original.exists());
    assert!(copy.thumb_path.is_some());

    // Committed in place with another format, the result replaces the old file.
    let temp = dir.join("cap-1-b.jpg");
    fs::write(&temp, b"jpeg").unwrap();
    let replaced = library
        .paths
        .commit_compressed(CompressCommit {
            id: "cap-1".into(),
            temp_path: path_string(&temp),
            new_id: None,
            metadata_json: "{}".into(),
            suffix: None,
            thumb_path: None,
        })
        .unwrap();
    assert_eq!(
        PathBuf::from(replaced.file_path.unwrap()),
        original.with_extension("jpg")
    );
    assert!(!original.exists());
    assert!(!temp.exists());

    // Only the compressor's own files are accepted.
    assert!(library
        .paths
        .commit_compressed(CompressCommit {
            id: "cap-1".into(),
            temp_path: path_string(&original.with_extension("jpg")),
            new_id: None,
            metadata_json: "{}".into(),
            suffix: None,
            thumb_path: None,
        })
        .is_err());
}

#[test]
fn replace_image_rewrites_file_thumbnail_and_meta() {
    let library = TestLibrary::new();
    let saved = library.save_image("cap-1", "shot.png", true);
    let replacement = png_bytes(64, 64, [0, 0, 250, 255]);
    let replaced = library
        .paths
        .replace_image(
            "cap-1",
            &BASE64.encode(&replacement),
            r#"{"note":"edited"}"#,
        )
        .unwrap();

    assert_eq!(replaced.file_path, saved.file_path);
    assert_eq!(fs::read(saved.file_path.unwrap()).unwrap(), replacement);
    assert_eq!(thumb_image(&replaced).dimensions(), (64, 64));
    assert_eq!(replaced.metadata_json, r#"{"note":"edited"}"#);
    // No temp file is left next to the capture.
    let dir = library.paths.default_dir.join("Images").join("captures");
    assert_eq!(fs::read_dir(dir).unwrap().count(), 1);

    assert!(library
        .paths
        .replace_image("missing", &BASE64.encode(&replacement), "{}")
        .is_err());
    assert!(library
        .paths
        .replace_image("cap-1", &BASE64.encode(b"not a png"), "{}")
        .is_err());
}

#[test]
fn update_entry_replaces_meta_and_needs_an_entry() {
    let library = TestLibrary::new();
    let saved = library.save_image("cap-1", "shot.png", true);
    library
        .paths
        .update_entry("cap-1", r#"{"ocrText":"hello"}"#)
        .unwrap();
    let listed = library.paths.list().unwrap();
    assert_eq!(listed[0].metadata_json, r#"{"ocrText":"hello"}"#);
    assert_eq!(listed[0].file_path, saved.file_path);
    assert_eq!(listed[0].thumb_path, saved.thumb_path);

    assert!(library.paths.update_entry("missing", "{}").is_err());
    assert!(library.paths.update_entry("cap-1", "[1, 2]").is_err());
    assert!(library.paths.update_entry("cap-1", "not json").is_err());
    assert!(library.paths.update_entry("../cap-1", "{}").is_err());
}

#[test]
fn delete_entry_keeps_or_removes_the_media_file() {
    let library = TestLibrary::new();
    let kept = library.save_image("cap-1", "kept.png", true);
    let removed = library.save_image("cap-2", "removed.png", true);

    library.paths.delete_entry("cap-1", false).unwrap();
    library.paths.delete_entry("cap-2", true).unwrap();

    assert!(Path::new(kept.file_path.as_deref().unwrap()).is_file());
    assert!(!Path::new(removed.file_path.as_deref().unwrap()).exists());
    assert!(!Path::new(kept.thumb_path.as_deref().unwrap()).exists());
    assert!(!Path::new(removed.thumb_path.as_deref().unwrap()).exists());
    assert!(library.paths.list().unwrap().is_empty());
    // Deleting what is already gone is not an error.
    library.paths.delete_entry("cap-2", true).unwrap();
}

#[test]
fn reading_an_image_reports_a_missing_file() {
    let library = TestLibrary::new();
    let saved = library.save_image("cap-1", "shot.png", true);
    let file = saved.file_path.unwrap();
    assert_eq!(
        library.paths.image_bytes("cap-1").unwrap(),
        fs::read(&file).unwrap()
    );

    fs::remove_file(&file).unwrap();
    let missing = "Capture file no longer exists";
    assert_eq!(library.paths.image_bytes("cap-1").unwrap_err(), missing);
    assert_eq!(library.paths.image_bytes("unknown").unwrap_err(), missing);
    let listed = library.paths.list().unwrap();
    assert!(!listed[0].file_exists);
    assert_eq!(listed[0].file_path.as_deref(), Some(file.as_str()));
}

#[test]
fn video_is_copied_and_only_the_working_copy_is_removed() {
    let library = TestLibrary::new();
    let recordings = library.paths.app_data.join("recordings");
    fs::create_dir_all(&recordings).unwrap();
    let source = recordings.join("rec-1.mp4");
    fs::write(&source, b"not really a video").unwrap();

    let payload = |id: &str, source: &Path, remove_source: bool| LibrarySaveVideo {
        id: id.to_string(),
        filename: "clip.mp4".to_string(),
        subfolder: "recordings".to_string(),
        source_path: path_string(source),
        thumbnail_base64: Some(png_base64(800, 400, [10, 200, 10, 255])),
        metadata_json: "{}".to_string(),
        keep_file: true,
        remove_source,
    };
    let record = library
        .paths
        .save_video(payload("rec-1", &source, true))
        .unwrap();
    let copy = PathBuf::from(record.file_path.as_deref().unwrap());
    assert_eq!(
        copy,
        library
            .paths
            .default_dir
            .join("Videos")
            .join("recordings")
            .join("clip.mp4")
    );
    assert_eq!(fs::read(&copy).unwrap(), b"not really a video");
    assert!(!source.exists(), "the working copy is cleaned up");
    // The thumbnail is capped at 560 px wide.
    assert_eq!(thumb_image(&record).dimensions(), (560, 280));

    // A source inside the media folder is copied but not deleted.
    let again = library
        .paths
        .save_video(payload("rec-2", &copy, true))
        .unwrap();
    assert!(copy.is_file());
    assert!(again.file_path.unwrap().ends_with("clip-2.mp4"));

    // Saving an entry from its own file leaves that file intact.
    let same = library
        .paths
        .save_video(payload("rec-1", &copy, true))
        .unwrap();
    assert_eq!(same.file_path.as_deref(), Some(path_string(&copy).as_str()));
    assert_eq!(fs::read(&copy).unwrap(), b"not really a video");

    // Files outside the known folders are refused.
    let outside = library.root.join("outside.mp4");
    fs::write(&outside, b"x").unwrap();
    assert!(library
        .paths
        .save_video(payload("rec-3", &outside, false))
        .is_err());
}

#[test]
fn changing_the_folder_keeps_earlier_captures_readable() {
    let library = TestLibrary::new();
    let initial = library.paths.config_snapshot();
    assert!(!initial.is_custom);
    assert_eq!(initial.library_dir, initial.default_library_dir);

    let first_dir = library.root.join("first");
    let second_dir = library.root.join("second");
    let config = library
        .paths
        .set_folder(Some(path_string(&first_dir)))
        .unwrap();
    assert!(config.is_custom && first_dir.is_dir());
    assert_eq!(config.library_dir, path_string(&first_dir));
    let old = library.save_image("cap-1", "old.png", true);
    let old_file = old.file_path.clone().unwrap();
    assert!(Path::new(&old_file).starts_with(&first_dir));

    library
        .paths
        .set_folder(Some(path_string(&second_dir)))
        .unwrap();
    let new = library.save_image("cap-2", "new.png", true);
    assert!(Path::new(new.file_path.as_deref().unwrap()).starts_with(&second_dir));
    // Nothing was moved, and the earlier folder is still a valid source.
    assert!(Path::new(&old_file).is_file());
    assert!(library.paths.validated_source(&old_file).is_ok());
    assert!(library.paths.image_bytes("cap-1").is_ok());
    let raw = fs::read_to_string(library.paths.app_data.join("config.json")).unwrap();
    let stored: serde_json::Value = serde_json::from_str(&raw).unwrap();
    assert_eq!(stored["libraryDir"], path_string(&second_dir));
    assert_eq!(stored["knownDirs"], json!([path_string(&first_dir)]));

    let reset = library.paths.set_folder(None).unwrap();
    assert!(!reset.is_custom);
    assert_eq!(reset.library_dir, reset.default_library_dir);
    assert!(library.paths.default_dir.is_dir());
    assert!(library
        .paths
        .validated_source(new.file_path.as_deref().unwrap())
        .is_ok());

    assert!(library.paths.set_folder(Some("relative".into())).is_err());
    let outside = library.root.join("outside.png");
    fs::write(&outside, b"x").unwrap();
    assert!(library
        .paths
        .validated_source(&path_string(&outside))
        .is_err());
}

#[test]
fn unknown_config_keys_survive_a_folder_change() {
    let library = TestLibrary::new();
    fs::write(
        library.paths.app_data.join("config.json"),
        r#"{"libraryDir":null,"futureSetting":{"a":1}}"#,
    )
    .unwrap();
    library
        .paths
        .set_folder(Some(path_string(&library.root.join("custom"))))
        .unwrap();
    let raw = fs::read_to_string(library.paths.app_data.join("config.json")).unwrap();
    let stored: serde_json::Value = serde_json::from_str(&raw).unwrap();
    assert_eq!(stored["futureSetting"]["a"], 1);
    assert_eq!(stored["knownDirs"], json!([]));
}

#[test]
fn legacy_captures_are_imported_once() {
    let library = TestLibrary::new();
    let month = library
        .paths
        .app_data
        .join("local-captures")
        .join("2026-05");
    fs::create_dir_all(&month).unwrap();
    fs::write(month.join("a.png"), png_bytes(30, 30, [9, 9, 9, 255])).unwrap();
    fs::write(
        month.join("a.json"),
        json!({ "id": "100-abc", "capturedAt": "2026-05-01", "previewBase64": "AAAA" }).to_string(),
    )
    .unwrap();
    fs::write(month.join("b.mp4"), b"video").unwrap();
    fs::write(
        month.join("b.json"),
        json!({
            "id": "200-def",
            "mediaKind": "video",
            "previewBase64": png_base64(20, 10, [5, 5, 5, 255]),
        })
        .to_string(),
    )
    .unwrap();
    // One sidecar has no media next to it and the other has no usable id, so both are skipped.
    fs::write(month.join("c.json"), r#"{"id":"300-ghi"}"#).unwrap();
    fs::write(month.join("d.json"), r#"{"id":"../evil"}"#).unwrap();
    fs::write(month.join("d.png"), png_bytes(4, 4, [1, 1, 1, 255])).unwrap();

    assert_eq!(library.paths.import_legacy().unwrap(), 2);
    assert_eq!(library.paths.import_legacy().unwrap(), 0);

    let mut listed = library.paths.list().unwrap();
    listed.sort_by(|a, b| a.id.cmp(&b.id));
    assert_eq!(listed.len(), 2);
    assert_eq!(listed[0].id, "100-abc");
    assert_eq!(
        listed[0].file_path.as_deref(),
        Some(path_string(&month.join("a.png")).as_str())
    );
    assert!(listed[0].file_exists);
    assert_eq!(thumb_image(&listed[0]).dimensions(), (30, 30));
    let meta: serde_json::Value = serde_json::from_str(&listed[0].metadata_json).unwrap();
    assert_eq!(meta["capturedAt"], "2026-05-01");
    assert!(meta.get("previewBase64").is_none());
    // The video's thumbnail comes from its embedded preview.
    assert_eq!(listed[1].id, "200-def");
    assert_eq!(thumb_image(&listed[1]).dimensions(), (20, 10));
    // The media was not moved.
    assert!(month.join("a.png").is_file() && month.join("b.mp4").is_file());
}

#[test]
fn thumbnails_are_flattened_onto_black_and_never_upscaled() {
    let library = TestLibrary::new();
    let thumb = library.root.join("thumb.jpg");
    let image = RgbaImage::from_pixel(1120, 200, image::Rgba([255, 255, 255, 0]));
    write_library_thumb(&thumb, DynamicImage::ImageRgba8(image)).unwrap();
    let decoded = image::load_from_memory(&fs::read(&thumb).unwrap())
        .unwrap()
        .to_rgb8();
    assert_eq!(decoded.dimensions(), (560, 100));
    // Fully transparent white becomes black, not white.
    assert!(decoded.pixels().all(|pixel| pixel.0.iter().all(|&c| c < 8)));

    let small = RgbaImage::from_pixel(12, 8, image::Rgba([255, 255, 255, 255]));
    write_library_thumb(&thumb, DynamicImage::ImageRgba8(small)).unwrap();
    let decoded = image::load_from_memory(&fs::read(&thumb).unwrap()).unwrap();
    assert_eq!((decoded.width(), decoded.height()), (12, 8));
}

#[test]
fn names_from_the_frontend_are_sanitized() {
    assert_eq!(sanitized_library_subfolder(""), "captures");
    assert_eq!(sanitized_library_subfolder("../.."), "captures");
    assert_eq!(sanitized_library_subfolder("rec/or\\dings"), "recordings");
    assert_eq!(sanitized_library_subfolder(&"a".repeat(80)).len(), 32);

    let library = TestLibrary::new();
    let record = library
        .paths
        .save_image(LibrarySaveImage {
            id: "cap-1".to_string(),
            filename: "..\\..\\evil.exe".to_string(),
            subfolder: "..\\up".to_string(),
            png_base64: png_base64(4, 4, [0, 0, 0, 255]),
            metadata_json: String::new(),
            keep_file: true,
        })
        .unwrap();
    // The file stays inside the library, with the media extension.
    let file = PathBuf::from(record.file_path.unwrap());
    assert_eq!(
        file.parent().unwrap(),
        library.paths.default_dir.join("Images").join("up")
    );
    assert!(has_extension(&file, "png"));
    assert_eq!(record.metadata_json, "{}");
}
