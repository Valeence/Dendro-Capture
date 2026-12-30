//! Video recording of a display or an area, available on Windows.
//!
//! Frames come from Windows Graphics Capture and are encoded to H.264 MP4 by `windows-capture`;
//! system audio is recorded through WASAPI loopback. Each recording runs on its own thread and
//! reports how it ended through a `video-recording-*` event.

use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    fs,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex, OnceLock,
    },
};
use tauri::AppHandle;

use crate::capture::CaptureRegionRect;
use crate::capture_files::{app_data_root, pending_capture_id};
use crate::util::err;

#[cfg(target_os = "windows")]
mod windows;

/// Recordings in progress, keyed by capture id.
static VIDEO_RECORDINGS: OnceLock<Mutex<HashMap<String, Arc<VideoRecordingControl>>>> =
    OnceLock::new();

/// Parameters of a recording. `mode` is `fullscreen`, which records `monitor_id`, or an area mode,
/// which records `rect`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct VideoRecordingRequest {
    id: String,
    mode: String,
    monitor_id: Option<u32>,
    rect: Option<CaptureRegionRect>,
    duration_ms: u64,
    frame_rate: u32,
    include_audio: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct VideoRecordingSession {
    id: String,
}

/// Payload of the `video-recording-finished` event.
#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct VideoRecordingFinished {
    id: String,
    file_path: String,
    width: u32,
    height: u32,
    display_width: u32,
    display_height: u32,
    scale_factor: f64,
    origin_x: i32,
    origin_y: i32,
    duration_ms: u64,
    frame_rate: u32,
    has_audio: bool,
    thumbnail_base64: Option<String>,
}

/// Payload of the `video-recording-cancelled` and `video-recording-error` events.
#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct VideoRecordingProblem {
    id: String,
    message: String,
}

/// Flags shared by the commands that control a recording and the threads that run it.
struct VideoRecordingControl {
    paused: AtomicBool,
    stopped: AtomicBool,
    cancelled: AtomicBool,
    audio_muted: AtomicBool,
    /// Recorded time so far, excluding pauses.
    elapsed_ms: AtomicU64,
}

impl VideoRecordingControl {
    fn new() -> Self {
        Self {
            paused: AtomicBool::new(false),
            stopped: AtomicBool::new(false),
            cancelled: AtomicBool::new(false),
            audio_muted: AtomicBool::new(false),
            elapsed_ms: AtomicU64::new(0),
        }
    }
}

fn video_recordings() -> &'static Mutex<HashMap<String, Arc<VideoRecordingControl>>> {
    VIDEO_RECORDINGS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn get_video_recording_control(id: &str) -> Result<Arc<VideoRecordingControl>, String> {
    let id = pending_capture_id(id)?;
    let recordings = video_recordings().lock().map_err(err)?;
    recordings
        .get(id)
        .cloned()
        .ok_or_else(|| "Recording session was not found".to_string())
}

#[tauri::command]
pub(crate) fn set_video_recording_paused(id: String, paused: bool) -> Result<(), String> {
    let control = get_video_recording_control(&id)?;
    control.paused.store(paused, Ordering::Relaxed);
    Ok(())
}

#[tauri::command]
pub(crate) fn stop_video_recording(id: String) -> Result<(), String> {
    let control = get_video_recording_control(&id)?;
    control.stopped.store(true, Ordering::Relaxed);
    Ok(())
}

#[tauri::command]
pub(crate) fn cancel_video_recording(id: String) -> Result<(), String> {
    let control = get_video_recording_control(&id)?;
    control.cancelled.store(true, Ordering::Relaxed);
    Ok(())
}

#[tauri::command]
pub(crate) fn set_video_recording_audio_muted(id: String, muted: bool) -> Result<(), String> {
    let control = get_video_recording_control(&id)?;
    control.audio_muted.store(muted, Ordering::Relaxed);
    Ok(())
}

/// Working file of a recording in the app data folder, used until it is saved to the library.
fn recording_output_path(app: &AppHandle, id: &str) -> Result<PathBuf, String> {
    let id = pending_capture_id(id)?;
    let dir = app_data_root(app)?.join("recordings");
    fs::create_dir_all(&dir).map_err(err)?;
    Ok(dir.join(format!("{id}.mp4")))
}

/// Rounds a size down to an even number, at least 2, as the H.264 encoder requires.
fn even_video_dimension(value: u32) -> u32 {
    if value <= 2 {
        2
    } else if value.is_multiple_of(2) {
        value
    } else {
        value - 1
    }
}

/// Starts a recording and returns once its thread is running. The outcome arrives later as a
/// `video-recording-finished`, `video-recording-cancelled` or `video-recording-error` event.
#[tauri::command]
pub(crate) async fn start_video_recording(
    app: AppHandle,
    request: VideoRecordingRequest,
) -> Result<VideoRecordingSession, String> {
    crate::desktop::require_no_update(&app)?;
    #[cfg(target_os = "windows")]
    {
        windows::start(app, request)
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (app, request);
        Err("Video recording is currently available on Windows only".to_string())
    }
}
