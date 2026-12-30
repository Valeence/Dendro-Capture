//! Compression of library captures, video edits (trim, volume, blur zones and text overlays) and
//! GIF export.
//!
//! Still images are re-encoded in process. Palette reduction and all video work run FFmpeg as a
//! separate executable, verified against the offline installation payload.

use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use image::{imageops, DynamicImage};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    fs,
    io::Read,
    path::{Path, PathBuf},
    process::Command,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, OnceLock,
    },
};
use tauri::{AppHandle, Emitter};

use crate::library::{
    is_library_image, library_entry_id, validated_capture_source_path, CompressCommit,
    LibraryPaths, LibraryRecord,
};
use crate::util::{err, has_extension, path_string, unique_stamp};

/// Cancel flags of running FFmpeg jobs, keyed by capture id.
static COMPRESS_CANCEL: OnceLock<Mutex<HashMap<String, Arc<AtomicBool>>>> = OnceLock::new();

fn running_jobs() -> &'static Mutex<HashMap<String, Arc<AtomicBool>>> {
    COMPRESS_CANCEL.get_or_init(Default::default)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CompressRequest {
    id: String,
    /// Images: `lossless` (same pixels, smaller PNG), `palette` (256-color PNG) or `jpeg`. Videos:
    /// `high`, `balanced` or `small` (H.264 quality presets).
    level: String,
    /// Longest side of the result in pixels. `None` keeps the original size.
    max_dimension: Option<u32>,
    /// Length of a video, used to report progress.
    duration_ms: Option<u64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CompressResult {
    temp_path: String,
    size: u64,
    original_size: u64,
    extension: String,
    width: u32,
    height: u32,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct VideoBlur {
    x: u32,
    y: u32,
    width: u32,
    height: u32,
    /// Start and end, in seconds on the original recording's timeline.
    start: f64,
    end: f64,
    /// Gaussian blur strength, in video pixels.
    sigma: f64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct VideoOverlay {
    /// Transparent PNG the size of the video frame, with text drawn by the frontend.
    png_base64: String,
    start: f64,
    end: f64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct VideoEditRequest {
    id: String,
    /// Range to keep, in seconds.
    start: f64,
    end: f64,
    /// Audio gain from 0 (silent) to 2, where 1 keeps the recorded level.
    volume: f64,
    /// Frame size of the video in pixels, used to clamp blur zones and scale overlays.
    frame_width: u32,
    frame_height: u32,
    #[serde(default)]
    blurs: Vec<VideoBlur>,
    #[serde(default)]
    overlays: Vec<VideoOverlay>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct VideoEditResult {
    temp_path: String,
    thumb_path: Option<String>,
    size: u64,
    original_size: u64,
    extension: String,
    width: u32,
    height: u32,
}

/// Payload of the `compress-progress` event.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct CompressProgress {
    id: String,
    progress: f64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GifExportResult {
    file_path: String,
}

/// Scales a size so its longest side fits within `max`, without enlarging it. With `even`, both
/// sides are rounded down to even numbers, which H.264 with 4:2:0 chroma subsampling requires.
fn fitted_size(width: u32, height: u32, max: Option<u32>, even: bool) -> (u32, u32) {
    let longest = width.max(height).max(1);
    let scale = match max {
        Some(max) if max > 0 && max < longest => f64::from(max) / f64::from(longest),
        _ => 1.0,
    };
    let fit = |value: u32| {
        let value = (f64::from(value) * scale).round().max(2.0) as u32;
        if even {
            value - value % 2
        } else {
            value
        }
    };
    (fit(width), fit(height))
}

/// Starts an FFmpeg command line that only logs errors and overwrites its output.
fn ffmpeg_command(app: &AppHandle) -> Result<Command, String> {
    let ffmpeg = ffmpeg_binary(app)
        .ok_or_else(|| "FFmpeg was not found, so this compression is not available".to_string())?;
    let mut command = Command::new(ffmpeg);
    command.args(["-hide_banner", "-v", "error", "-nostdin", "-y"]);
    hide_console_window(&mut command);
    Ok(command)
}

/// Keeps a console window from flashing up when this GUI process starts FFmpeg.
fn hide_console_window(command: &mut Command) {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(target_os = "windows"))]
    let _ = command;
}

/// Runs FFmpeg to completion. On failure, the error includes the last line FFmpeg printed.
fn run_ffmpeg(mut command: Command) -> Result<(), String> {
    let output = command
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .output()
        .map_err(|error| format!("Could not start FFmpeg: {error}"))?;
    if output.status.success() {
        Ok(())
    } else {
        let detail = String::from_utf8_lossy(&output.stderr);
        Err(format!(
            "FFmpeg could not compress this capture: {}",
            detail.lines().last().unwrap_or("unknown error")
        ))
    }
}

/// Re-encodes an image capture, scaled down to `max_dimension`. Returns the output path and its
/// size.
fn compress_image(
    app: &AppHandle,
    source: &Path,
    output_base: &Path,
    level: &str,
    max_dimension: Option<u32>,
) -> Result<(PathBuf, u32, u32), String> {
    let bytes = fs::read(source).map_err(err)?;
    let decoded = image::load_from_memory(&bytes).map_err(err)?;
    let (width, height) = fitted_size(decoded.width(), decoded.height(), max_dimension, false);
    let resized = if (width, height) != (decoded.width(), decoded.height()) {
        DynamicImage::ImageRgb8(imageops::resize(
            &decoded.to_rgb8(),
            width,
            height,
            imageops::FilterType::CatmullRom,
        ))
    } else {
        DynamicImage::ImageRgb8(decoded.to_rgb8())
    };
    match level {
        "lossless" | "palette" => {
            // Strongest deflate setting, with an adaptive filter chosen per row.
            let output = output_base.with_extension("png");
            use image::ImageEncoder;
            let mut encoded = Vec::new();
            image::codecs::png::PngEncoder::new_with_quality(
                &mut encoded,
                image::codecs::png::CompressionType::Best,
                image::codecs::png::FilterType::Adaptive,
            )
            .write_image(resized.as_bytes(), width, height, image::ColorType::Rgb8)
            .map_err(err)?;
            if level == "lossless" {
                fs::write(&output, encoded).map_err(err)?;
                return Ok((output, width, height));
            }
            // Reduces the image to 256 colors with light dithering. Flat interface areas and text
            // stay sharp, and the file usually shrinks by half or more.
            let input = output_base.with_extension("in.png");
            fs::write(&input, encoded).map_err(err)?;
            let mut command = ffmpeg_command(app)?;
            command
                .arg("-i")
                .arg(&input)
                .args([
                    "-vf",
                    "split[a][b];[a]palettegen=max_colors=256:stats_mode=full[p];[b][p]paletteuse=dither=sierra2_4a",
                    "-frames:v",
                    "1",
                    "-c:v",
                    "png",
                    "-pred",
                    "mixed",
                ])
                .arg(&output);
            let result = run_ffmpeg(command);
            let _ = fs::remove_file(&input);
            result?;
            Ok((output, width, height))
        }
        "jpeg" => {
            let output = output_base.with_extension("jpg");
            let mut encoded = Vec::new();
            image::codecs::jpeg::JpegEncoder::new_with_quality(&mut encoded, 82)
                .encode_image(&resized)
                .map_err(err)?;
            fs::write(&output, encoded).map_err(err)?;
            Ok((output, width, height))
        }
        other => Err(format!("Unknown image compression: {other}")),
    }
}

/// Re-encodes a recording as H.264 at the quality of `request.level`, scaled down to
/// `request.max_dimension`.
fn compress_video(
    app: &AppHandle,
    request: &CompressRequest,
    source: &Path,
    output_base: &Path,
    size: (u32, u32),
) -> Result<(PathBuf, u32, u32), String> {
    let (crf, audio) = match request.level.as_str() {
        "high" => ("23", "128k"),
        "balanced" => ("28", "96k"),
        "small" => ("32", "64k"),
        other => return Err(format!("Unknown video compression: {other}")),
    };
    let (width, height) = fitted_size(size.0, size.1, request.max_dimension, true);
    let output = output_base.with_extension("mp4");
    let mut command = ffmpeg_command(app)?;
    command.arg("-i").arg(source);
    if (width, height) != size {
        command.args(["-vf", &format!("scale={width}:{height}:flags=lanczos")]);
    }
    command.args([
        "-c:v",
        "libx264",
        "-preset",
        "medium",
        "-crf",
        crf,
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-b:a",
        audio,
        "-movflags",
        "+faststart",
    ]);
    run_ffmpeg_job(
        app,
        &request.id,
        command,
        &output,
        request.duration_ms.unwrap_or(0) as f64 / 1000.0,
        "Compression canceled",
        "FFmpeg could not compress this recording",
    )?;
    Ok((output, width, height))
}

/// Runs an FFmpeg job that writes `output`, emitting `compress-progress` events for `id` until it
/// finishes or is canceled through `library_compress_cancel`. The output is deleted when the job
/// fails or is canceled, and the error is `canceled`, or `failed` followed by FFmpeg's last error
/// line.
fn run_ffmpeg_job(
    app: &AppHandle,
    id: &str,
    mut command: Command,
    output: &Path,
    duration_seconds: f64,
    canceled: &str,
    failed: &str,
) -> Result<(), String> {
    let cancel = Arc::new(AtomicBool::new(false));
    if let Ok(mut running) = running_jobs().lock() {
        running.insert(id.to_string(), cancel.clone());
    }
    command
        .args(["-progress", "pipe:1", "-nostats"])
        .arg(output)
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            if let Ok(mut running) = running_jobs().lock() {
                running.remove(id);
            }
            return Err(format!("Could not start FFmpeg: {error}"));
        }
    };
    // Stderr is drained on its own thread so a full pipe cannot block FFmpeg.
    let errors = child.stderr.take().map(|stderr| {
        std::thread::spawn(move || {
            let mut text = String::new();
            let _ = std::io::BufReader::new(stderr).read_to_string(&mut text);
            text
        })
    });
    let duration_us = duration_seconds.max(0.001) * 1_000_000.0;
    if let Some(stdout) = child.stdout.take() {
        use std::io::BufRead;
        let mut last = 0.0;
        for line in std::io::BufReader::new(stdout)
            .lines()
            .map_while(Result::ok)
        {
            if cancel.load(Ordering::Relaxed) {
                let _ = child.kill();
                break;
            }
            // `out_time_ms` is in microseconds, despite its name.
            let value = line
                .strip_prefix("out_time_us=")
                .or_else(|| line.strip_prefix("out_time_ms="))
                .and_then(|value| value.trim().parse::<f64>().ok());
            if let Some(done) = value {
                let progress = (done / duration_us).clamp(0.0, 1.0);
                if progress - last >= 0.01 {
                    last = progress;
                    let _ = app.emit(
                        "compress-progress",
                        CompressProgress {
                            id: id.to_string(),
                            progress,
                        },
                    );
                }
            }
        }
    }
    let status = child.wait().map_err(err)?;
    let detail = errors
        .and_then(|reader| reader.join().ok())
        .unwrap_or_default();
    if let Ok(mut running) = running_jobs().lock() {
        running.remove(id);
    }
    if cancel.load(Ordering::Relaxed) {
        let _ = fs::remove_file(output);
        return Err(canceled.to_string());
    }
    if !status.success() {
        let _ = fs::remove_file(output);
        let reason = detail
            .lines()
            .rev()
            .find(|line| !line.trim().is_empty())
            .unwrap_or("");
        return Err(if reason.is_empty() {
            failed.to_string()
        } else {
            format!("{failed}: {reason}")
        });
    }
    Ok(())
}

/// Trims a recording, sets its volume and burns blur zones and text overlays into it in a single
/// FFmpeg pass. Times are given on the original timeline and converted to the trimmed one. As with
/// compression, the result is written to the compressor's folder and replaces nothing until it is
/// committed.
#[tauri::command]
pub(crate) async fn video_edit_render(
    app: AppHandle,
    request: VideoEditRequest,
) -> Result<VideoEditResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let paths = LibraryPaths::of(&app)?;
        let id = library_entry_id(&request.id)?.to_string();
        let entry = paths.existing_entry(&id)?;
        let source = entry
            .file_path
            .as_deref()
            .map(PathBuf::from)
            .filter(|path| path.is_file() && has_extension(path, "mp4"))
            .ok_or_else(|| "The video file is not on this computer any more".to_string())?;
        let original_size = fs::metadata(&source).map_err(err)?.len();
        let start = request.start.max(0.0);
        let duration = (request.end - start).max(0.1);
        let (frame_w, frame_h) = (request.frame_width.max(2), request.frame_height.max(2));
        let dir = paths.compress_dir()?;
        let stamp = unique_stamp();
        let output = dir.join(format!("{id}-edit-{stamp}.mp4"));

        let mut command = ffmpeg_command(&app)?;
        // Input seeking is frame-accurate when re-encoding, and makes the kept range start at 0.
        command
            .args(["-ss", &format!("{start:.3}"), "-t", &format!("{duration:.3}")])
            .arg("-i")
            .arg(&source);
        let mut overlays = Vec::new();
        for (index, overlay) in request.overlays.iter().enumerate() {
            let bytes = BASE64.decode(&overlay.png_base64).map_err(err)?;
            let picture = dir.join(format!("{id}-edit-{stamp}-text{index}.png"));
            fs::write(&picture, bytes).map_err(err)?;
            command.arg("-i").arg(&picture);
            overlays.push(picture);
        }
        // FFmpeg `enable` expression for an effect's time range on the trimmed timeline, or `None`
        // when the range is outside the kept part.
        let window = |from: f64, to: f64| {
            let a = (from - start).max(0.0);
            let b = (to - start).min(duration);
            (b > a + 0.01).then(|| format!("between(t,{a:.3},{b:.3})"))
        };
        let even = |value: u32| value - value % 2;
        let mut graph = Vec::new();
        let mut last = "0:v".to_string();
        let mut step = 0;
        for blur in &request.blurs {
            let Some(when) = window(blur.start, blur.end) else {
                continue;
            };
            let x = even(blur.x.min(frame_w - 2));
            let y = even(blur.y.min(frame_h - 2));
            let w = even(blur.width.min(frame_w - x)).max(2);
            let h = even(blur.height.min(frame_h - y)).max(2);
            let sigma = blur.sigma.clamp(1.0, 100.0);
            graph.push(format!(
                "[{last}]split[b{step}a][b{step}b];[b{step}b]crop={w}:{h}:{x}:{y},gblur=sigma={sigma:.1}:steps=2[b{step}c];[b{step}a][b{step}c]overlay={x}:{y}:enable='{when}'[v{step}]"
            ));
            last = format!("v{step}");
            step += 1;
        }
        for (index, overlay) in request.overlays.iter().enumerate() {
            let Some(when) = window(overlay.start, overlay.end) else {
                continue;
            };
            graph.push(format!(
                "[{}:v]scale={frame_w}:{frame_h}[t{step}];[{last}][t{step}]overlay=0:0:enable='{when}'[v{step}]",
                index + 1
            ));
            last = format!("v{step}");
            step += 1;
        }
        if graph.is_empty() {
            command.args(["-map", "0:v"]);
        } else {
            command.args(["-filter_complex", &graph.join(";"), "-map", &format!("[{last}]")]);
        }
        let volume = request.volume.clamp(0.0, 2.0);
        if volume <= 0.001 {
            command.arg("-an");
        } else {
            command.args(["-map", "0:a?", "-c:a", "aac", "-b:a", "160k"]);
            if (volume - 1.0).abs() > 0.001 {
                command.args(["-af", &format!("volume={volume:.3}")]);
            }
        }
        command.args([
            "-c:v", "libx264", "-preset", "medium", "-crf", "20", "-pix_fmt", "yuv420p",
            "-movflags", "+faststart",
        ]);
        let result = run_ffmpeg_job(
            &app,
            &id,
            command,
            &output,
            duration,
            "Editing canceled",
            "FFmpeg could not render this video",
        );
        for picture in overlays {
            let _ = fs::remove_file(picture);
        }
        result?;

        // The first frame of the result becomes the new thumbnail.
        let thumb = dir.join(format!("{id}-edit-{stamp}-thumb.png"));
        let mut grab = ffmpeg_command(&app)?;
        grab.arg("-i")
            .arg(&output)
            .args(["-frames:v", "1", "-vf", "scale=560:-2"])
            .arg(&thumb);
        let thumb_path = run_ffmpeg(grab).ok().map(|_| path_string(&thumb));

        Ok(VideoEditResult {
            temp_path: path_string(&output),
            thumb_path,
            size: fs::metadata(&output).map_err(err)?.len(),
            original_size,
            extension: "mp4".to_string(),
            width: frame_w,
            height: frame_h,
        })
    })
    .await
    .map_err(err)?
}

/// Compresses a capture into a separate file without touching the original. The frontend shows the
/// result, then commits or discards it.
#[tauri::command]
pub(crate) async fn library_compress(
    app: AppHandle,
    request: CompressRequest,
) -> Result<CompressResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let paths = LibraryPaths::of(&app)?;
        let id = library_entry_id(&request.id)?.to_string();
        let entry = paths.existing_entry(&id)?;
        let source = entry
            .file_path
            .as_deref()
            .map(PathBuf::from)
            .filter(|path| path.is_file())
            .ok_or_else(|| "Capture file no longer exists".to_string())?;
        let original_size = fs::metadata(&source).map_err(err)?.len();
        let output_base = paths.compress_dir()?.join(format!(
            "{id}-{}-{}-{}",
            request
                .level
                .chars()
                .filter(char::is_ascii_alphanumeric)
                .collect::<String>(),
            request.max_dimension.unwrap_or(0),
            unique_stamp()
        ));
        let (output, width, height) = if has_extension(&source, "mp4") {
            let meta = &entry.meta;
            let dimension =
                |key: &str| meta.get(key).and_then(|value| value.as_u64()).unwrap_or(0) as u32;
            compress_video(
                &app,
                &request,
                &source,
                &output_base,
                (dimension("width").max(2), dimension("height").max(2)),
            )?
        } else if is_library_image(&source) {
            compress_image(
                &app,
                &source,
                &output_base,
                &request.level,
                request.max_dimension,
            )?
        } else {
            return Err("This capture cannot be compressed".to_string());
        };
        let size = fs::metadata(&output).map_err(err)?.len();
        Ok(CompressResult {
            extension: output
                .extension()
                .and_then(|value| value.to_str())
                .unwrap_or_default()
                .to_string(),
            temp_path: path_string(&output),
            size,
            original_size,
            width,
            height,
        })
    })
    .await
    .map_err(err)?
}

/// Cancels a running compression or video edit.
#[tauri::command]
pub(crate) fn library_compress_cancel(id: String) {
    if let Ok(running) = running_jobs().lock() {
        if let Some(cancel) = running.get(&id) {
            cancel.store(true, Ordering::Relaxed);
        }
    }
}

/// Applies a compression or edit result to the library.
#[tauri::command]
pub(crate) async fn library_compress_commit(
    app: AppHandle,
    request: CompressCommit,
) -> Result<LibraryRecord, String> {
    LibraryPaths::of(&app)?.commit_compressed(request)
}

/// Deletes a compression or edit result that the user did not keep.
#[tauri::command]
pub(crate) async fn library_compress_discard(
    app: AppHandle,
    temp_path: String,
    thumb_path: Option<String>,
) -> Result<(), String> {
    let paths = LibraryPaths::of(&app)?;
    for path in std::iter::once(temp_path).chain(thumb_path) {
        if let Ok(file) = paths.compressed_file(&path) {
            let _ = fs::remove_file(file);
        }
    }
    Ok(())
}

/// Le moteur vidéo est installé uniquement avec le module Capture.
/// Ne jamais exécuter un autre ffmpeg présent dans le répertoire courant.
fn ffmpeg_binary(app: &AppHandle) -> Option<PathBuf> {
    let state = crate::desktop::state(app);
    let path = state.store.lock().ok()?.capsule()?;
    crate::modules::Store::check_codec(&path).then_some(path)
}

/// Converts a recording of up to 15 seconds into a GIF next to it, at 12 fps with a generated
/// palette.
#[tauri::command]
pub(crate) async fn export_video_gif(
    app: AppHandle,
    source_path: String,
    duration_ms: u64,
) -> Result<GifExportResult, String> {
    if duration_ms > 15_000 {
        return Err("GIF export is only available for videos up to 15 seconds".to_string());
    }
    let source = validated_capture_source_path(&app, &source_path)?;
    if source.extension().and_then(|ext| ext.to_str()) != Some("mp4") {
        return Err("GIF export expects a local MP4 recording".to_string());
    }
    let output = source.with_extension("gif");
    let ffmpeg = ffmpeg_binary(&app).ok_or_else(|| {
        "FFmpeg is missing or damaged. Restart Dendro App to repair the Capture module.".to_string()
    })?;
    let mut command = Command::new(ffmpeg);
    hide_console_window(&mut command);
    let status = command
        .args(["-hide_banner", "-v", "error", "-nostdin"])
        .arg("-y")
        .arg("-i")
        .arg(&source)
        .arg("-vf")
        .arg("fps=12,scale=iw:-1:flags=lanczos,split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse")
        .arg(&output)
        .status()
        .map_err(|error| format!("Could not start FFmpeg: {error}"))?;
    if !status.success() {
        return Err("FFmpeg could not export this recording as GIF".to_string());
    }
    Ok(GifExportResult {
        file_path: output.to_string_lossy().to_string(),
    })
}
