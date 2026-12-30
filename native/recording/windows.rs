//! The Windows recorder, which encodes Windows Graphics Capture frames and WASAPI loopback audio
//! with `windows-capture`.

use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use image::{imageops, RgbaImage};
use crate::capture::Screen;
use std::{
    collections::VecDeque,
    fs,
    path::PathBuf,
    sync::{atomic::Ordering, mpsc, Arc},
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter};

use wasapi::{
    deinitialize, initialize_mta, DeviceEnumerator, Direction, SampleType, StreamMode, WaveFormat,
};
use windows_capture::capture::{Context, GraphicsCaptureApiHandler};
use windows_capture::encoder::{
    AudioSettingsBuilder, ContainerSettingsBuilder, VideoEncoder, VideoSettingsBuilder,
    VideoSettingsSubType,
};
use windows_capture::frame::Frame;
use windows_capture::graphics_capture_api::{GraphicsCaptureApi, InternalCaptureControl};
use windows_capture::monitor::Monitor;
use windows_capture::settings::{
    ColorFormat, CursorCaptureSettings, DirtyRegionSettings, DrawBorderSettings,
    MinimumUpdateIntervalSettings, SecondaryWindowSettings, Settings,
};

use super::{
    even_video_dimension, recording_output_path, video_recordings, VideoRecordingControl,
    VideoRecordingFinished, VideoRecordingProblem, VideoRecordingRequest, VideoRecordingSession,
};
use crate::capture::{
    crop_screen_region, encode_png, screen_by_id, screen_for_point, CaptureRegionRect,
    ScreenGeometry,
};
use crate::capture_files::pending_capture_id;
use crate::util::err;

/// Region of the display frame to keep.
#[derive(Clone, Copy)]
struct VideoCrop {
    x: u32,
    y: u32,
    width: u32,
    height: u32,
}

/// A recording request resolved against the current displays.
struct PreparedRecording {
    /// One-based index for `Monitor::from_index`.
    monitor_index: usize,
    width: u32,
    height: u32,
    display_width: u32,
    display_height: u32,
    scale_factor: f64,
    origin_x: i32,
    origin_y: i32,
    crop: VideoCrop,
    thumbnail_base64: Option<String>,
}

/// Settings passed to [`VideoRecorder`] when the capture session starts.
struct VideoRecorderFlags {
    output_path: PathBuf,
    width: u32,
    height: u32,
    crop: VideoCrop,
    duration_ms: u64,
    frame_rate: u32,
    include_audio: bool,
    control: Arc<VideoRecordingControl>,
    audio_rx: Option<mpsc::Receiver<Vec<u8>>>,
}

/// Capture handler that crops each frame and sends it, with any queued audio, to the encoder.
struct VideoRecorder {
    encoder: Option<VideoEncoder>,
    control: Arc<VideoRecordingControl>,
    crop: VideoCrop,
    duration: Duration,
    started: Instant,
    paused_started: Option<Instant>,
    paused_total: Duration,
    audio_rx: Option<mpsc::Receiver<Vec<u8>>>,
    scratch: Vec<u8>,
    encode_scratch: Vec<u8>,
    /// Target time between encoded frames.
    frame_interval: Duration,
    /// Recording time at which the next frame is due to be encoded.
    next_frame_due: Option<Duration>,
}

impl VideoRecorder {
    /// Recording time so far, excluding pauses.
    fn active_elapsed(&mut self) -> Duration {
        let now = Instant::now();
        if self.control.paused.load(Ordering::Relaxed) {
            if self.paused_started.is_none() {
                self.paused_started = Some(now);
            }
        } else if let Some(paused_started) = self.paused_started.take() {
            self.paused_total += now.saturating_duration_since(paused_started);
        }
        let paused_current = self
            .paused_started
            .map(|started| now.saturating_duration_since(started))
            .unwrap_or_default();
        now.saturating_duration_since(self.started)
            .saturating_sub(self.paused_total + paused_current)
    }

    /// Finalizes the file, or drops the encoder without finalizing when the recording was canceled,
    /// then stops the capture.
    fn finish(&mut self, capture_control: InternalCaptureControl) -> Result<(), String> {
        if !self.control.cancelled.load(Ordering::Relaxed) {
            if let Some(encoder) = self.encoder.take() {
                encoder.finish().map_err(err)?;
            }
        } else {
            self.encoder.take();
        }
        capture_control.stop();
        Ok(())
    }

    /// Sends queued audio to the encoder, or discards it while the audio is muted.
    fn drain_audio(&mut self) -> Result<(), String> {
        let Some(rx) = self.audio_rx.as_ref() else {
            return Ok(());
        };
        if self.control.audio_muted.load(Ordering::Relaxed) {
            while rx.try_recv().is_ok() {}
            return Ok(());
        }
        let Some(encoder) = self.encoder.as_mut() else {
            return Ok(());
        };
        while let Ok(chunk) = rx.try_recv() {
            encoder.send_audio_buffer(&chunk, 0).map_err(err)?;
        }
        Ok(())
    }

    fn discard_audio(&mut self) {
        if let Some(rx) = self.audio_rx.as_ref() {
            while rx.try_recv().is_ok() {}
        }
    }
}

/// Copies a BGRA frame into `output` with its rows in reverse order, since the encoder takes
/// bottom-up frames.
fn copy_bgra_top_down_to_bottom_up(
    source: &[u8],
    width: u32,
    height: u32,
    output: &mut Vec<u8>,
) -> Result<(), String> {
    let row_len = width as usize * 4;
    let frame_len = row_len
        .checked_mul(height as usize)
        .ok_or_else(|| "Captured video frame is too large".to_string())?;
    if source.len() < frame_len {
        return Err("Captured video frame buffer was shorter than expected".to_string());
    }
    output.resize(frame_len, 0);
    for y in 0..height as usize {
        let source_start = y * row_len;
        let output_start = (height as usize - 1 - y) * row_len;
        output[output_start..output_start + row_len]
            .copy_from_slice(&source[source_start..source_start + row_len]);
    }
    Ok(())
}

impl GraphicsCaptureApiHandler for VideoRecorder {
    type Flags = VideoRecorderFlags;
    type Error = String;

    fn new(ctx: Context<Self::Flags>) -> Result<Self, Self::Error> {
        let video_settings = VideoSettingsBuilder::new(ctx.flags.width, ctx.flags.height)
            .sub_type(VideoSettingsSubType::H264)
            .frame_rate(ctx.flags.frame_rate)
            .bitrate(12_000_000);
        let audio_settings = AudioSettingsBuilder::default().disabled(!ctx.flags.include_audio);
        let encoder = VideoEncoder::new(
            video_settings,
            audio_settings,
            ContainerSettingsBuilder::default(),
            &ctx.flags.output_path,
        )
        .map_err(err)?;

        Ok(Self {
            encoder: Some(encoder),
            control: ctx.flags.control,
            crop: ctx.flags.crop,
            duration: Duration::from_millis(ctx.flags.duration_ms),
            started: Instant::now(),
            paused_started: None,
            paused_total: Duration::ZERO,
            audio_rx: ctx.flags.audio_rx,
            scratch: Vec::new(),
            encode_scratch: Vec::new(),
            frame_interval: Duration::from_secs(1) / ctx.flags.frame_rate.max(1),
            next_frame_due: None,
        })
    }

    fn on_frame_arrived(
        &mut self,
        frame: &mut Frame,
        capture_control: InternalCaptureControl,
    ) -> Result<(), Self::Error> {
        let elapsed = self.active_elapsed();
        self.control
            .elapsed_ms
            .store(elapsed.as_millis() as u64, Ordering::Relaxed);

        if self.control.cancelled.load(Ordering::Relaxed)
            || self.control.stopped.load(Ordering::Relaxed)
            || elapsed >= self.duration
        {
            return self.finish(capture_control);
        }

        if self.control.paused.load(Ordering::Relaxed) {
            self.discard_audio();
            return Ok(());
        }

        // Windows builds without `MinUpdateInterval` deliver frames at the display's refresh
        // rate, so frames are also paced here. Audio stays queued and goes out with the next
        // encoded frame.
        if !pace_frame(elapsed, &mut self.next_frame_due, self.frame_interval) {
            return Ok(());
        }

        // The encoder takes timestamps in 100 ns units.
        let timestamp = (elapsed.as_secs_f64() * 10_000_000.0).round() as i64;
        let crop_end_x = self
            .crop
            .x
            .saturating_add(self.crop.width)
            .min(frame.width());
        let crop_end_y = self
            .crop
            .y
            .saturating_add(self.crop.height)
            .min(frame.height());
        if crop_end_x <= self.crop.x || crop_end_y <= self.crop.y {
            return Err("Selected video region is outside the captured display".to_string());
        }
        let buffer = frame
            .buffer_crop(self.crop.x, self.crop.y, crop_end_x, crop_end_y)
            .map_err(err)?;
        let bytes = buffer.as_nopadding_buffer(&mut self.scratch);
        copy_bgra_top_down_to_bottom_up(
            bytes,
            self.crop.width,
            self.crop.height,
            &mut self.encode_scratch,
        )?;
        if let Some(encoder) = self.encoder.as_mut() {
            encoder
                .send_frame_buffer(&self.encode_scratch, timestamp)
                .map_err(err)?;
        }
        self.drain_audio()?;
        Ok(())
    }

    fn on_closed(&mut self) -> Result<(), Self::Error> {
        Ok(())
    }
}

/// Decides whether a frame arriving at `elapsed` is encoded, and moves `next_due` along.
///
/// Deadlines follow a fixed grid of `interval`, so a display refreshing faster than the frame
/// rate averages out to the frame rate. A quarter interval of slack keeps frames that arrive
/// slightly early. After a gap (a still screen sends no frames) the grid restarts from the frame
/// that ends it.
fn pace_frame(elapsed: Duration, next_due: &mut Option<Duration>, interval: Duration) -> bool {
    match *next_due {
        Some(due) if elapsed + interval / 4 < due => false,
        Some(due) => {
            let next = due + interval;
            *next_due = Some(if next + interval < elapsed {
                elapsed + interval
            } else {
                next
            });
            true
        }
        None => {
            *next_due = Some(elapsed + interval);
            true
        }
    }
}

/// Optional Graphics Capture settings, each requested only when the running Windows build
/// supports it. `windows-capture` rejects a setting the system lacks, and the recording would not
/// start at all.
///
/// - Hiding the capture border needs Windows 11 or Windows Server 2022 (build 20348). On Windows
///   10 the system draws its yellow border around the display while recording.
/// - The minimum update interval needs Windows 11 24H2 (build 26100). Without it,
///   `on_frame_arrived` paces frames instead.
/// - Choosing whether the cursor is captured needs Windows 10 2004 (build 19041). Older builds
///   capture it by default.
struct CaptureOptions {
    cursor: CursorCaptureSettings,
    border: DrawBorderSettings,
    update_interval: MinimumUpdateIntervalSettings,
}

impl CaptureOptions {
    fn supported(frame_rate: u32) -> Self {
        // A failed check counts as unsupported: the default settings are always accepted.
        Self::with_support(
            GraphicsCaptureApi::is_cursor_settings_supported().unwrap_or(false),
            GraphicsCaptureApi::is_border_settings_supported().unwrap_or(false),
            GraphicsCaptureApi::is_minimum_update_interval_supported().unwrap_or(false),
            frame_rate,
        )
    }

    fn with_support(cursor: bool, border: bool, update_interval: bool, frame_rate: u32) -> Self {
        Self {
            cursor: if cursor {
                CursorCaptureSettings::WithCursor
            } else {
                CursorCaptureSettings::Default
            },
            border: if border {
                DrawBorderSettings::WithoutBorder
            } else {
                DrawBorderSettings::Default
            },
            update_interval: if update_interval {
                MinimumUpdateIntervalSettings::Custom(Duration::from_secs(1) / frame_rate.max(1))
            } else {
                MinimumUpdateIntervalSettings::Default
            },
        }
    }
}

/// Resolves the display and crop of a request, and takes the thumbnail sent with the finished
/// recording.
fn prepare_request(request: &VideoRecordingRequest) -> Result<PreparedRecording, String> {
    let screens = Screen::all().map_err(err)?;
    if screens.is_empty() {
        return Err("No display was found".to_string());
    }

    let (screen_index, rect) = if request.mode == "fullscreen" {
        let monitor_id = request.monitor_id.unwrap_or(screens[0].display_info.id);
        let index = screens
            .iter()
            .position(|screen| screen.display_info.id == monitor_id)
            .ok_or_else(|| "Selected display was not found".to_string())?;
        (index, None)
    } else {
        let rect = request
            .rect
            .clone()
            .ok_or_else(|| "Video area is missing".to_string())?;
        let index = screens
            .iter()
            .position(|screen| {
                let info = screen.display_info;
                rect.x >= info.x
                    && rect.y >= info.y
                    && rect.x < info.x + info.width as i32
                    && rect.y < info.y + info.height as i32
            })
            .unwrap_or(0);
        (index, Some(rect))
    };

    let info = screens[screen_index].display_info;
    let full_width = even_video_dimension(info.width);
    let full_height = even_video_dimension(info.height);
    let (crop, origin_x, origin_y, display_width, display_height, thumbnail_base64) =
        if let Some(rect) = rect {
            let x = (rect.x - info.x).max(0) as u32;
            let y = (rect.y - info.y).max(0) as u32;
            let width = even_video_dimension(rect.width.min(info.width.saturating_sub(x)).max(2));
            let height =
                even_video_dimension(rect.height.min(info.height.saturating_sub(y)).max(2));
            (
                VideoCrop {
                    x,
                    y,
                    width,
                    height,
                },
                rect.x,
                rect.y,
                width,
                height,
                capture_area_thumbnail(rect, 420).ok(),
            )
        } else {
            (
                VideoCrop {
                    x: 0,
                    y: 0,
                    width: full_width,
                    height: full_height,
                },
                info.x,
                info.y,
                full_width,
                full_height,
                capture_display_thumbnail(info.id, 420).ok(),
            )
        };

    Ok(PreparedRecording {
        monitor_index: screen_index + 1,
        width: crop.width,
        height: crop.height,
        display_width,
        display_height,
        scale_factor: f64::from(info.scale_factor),
        origin_x,
        origin_y,
        crop,
        thumbnail_base64,
    })
}

/// Records system audio through WASAPI loopback on its own thread until the recording stops. Audio
/// is sent as 16-bit 48 kHz stereo chunks of 4096 frames, and dropped while paused or when the
/// encoder falls behind.
fn spawn_audio_loopback(
    tx: mpsc::SyncSender<Vec<u8>>,
    control: Arc<VideoRecordingControl>,
) -> std::thread::JoinHandle<Result<(), String>> {
    std::thread::Builder::new()
        .name("DendroCapture WASAPI loopback".to_string())
        .spawn(move || {
            initialize_mta().ok().map_err(err)?;
            let result = (|| -> Result<(), String> {
                let enumerator = DeviceEnumerator::new().map_err(err)?;
                let device = enumerator
                    .get_default_device(&Direction::Render)
                    .map_err(err)?;
                let mut audio_client = device.get_iaudioclient().map_err(err)?;
                let desired_format = WaveFormat::new(16, 16, &SampleType::Int, 48_000, 2, None);
                let block_align = desired_format.get_blockalign() as usize;
                let (_, min_time) = audio_client.get_device_period().map_err(err)?;
                let mode = StreamMode::EventsShared {
                    autoconvert: true,
                    buffer_duration_hns: min_time,
                };
                audio_client
                    .initialize_client(&desired_format, &Direction::Capture, &mode)
                    .map_err(err)?;
                let event = audio_client.set_get_eventhandle().map_err(err)?;
                let buffer_frame_count = audio_client.get_buffer_size().map_err(err)?;
                let capture_client = audio_client.get_audiocaptureclient().map_err(err)?;
                let mut sample_queue = VecDeque::<u8>::with_capacity(
                    100 * block_align * (1024 + 2 * buffer_frame_count as usize),
                );
                let chunk_frames = 4096_usize;
                let chunk_len = block_align * chunk_frames;
                audio_client.start_stream().map_err(err)?;

                while !control.cancelled.load(Ordering::Relaxed)
                    && !control.stopped.load(Ordering::Relaxed)
                {
                    capture_client
                        .read_from_device_to_deque(&mut sample_queue)
                        .map_err(err)?;
                    if control.paused.load(Ordering::Relaxed) {
                        sample_queue.clear();
                    }
                    while sample_queue.len() >= chunk_len {
                        let mut chunk = vec![0_u8; chunk_len];
                        for value in chunk.iter_mut() {
                            *value = sample_queue.pop_front().unwrap_or_default();
                        }
                        if !control.paused.load(Ordering::Relaxed) {
                            let _ = tx.try_send(chunk);
                        }
                    }
                    let _ = event.wait_for_event(250);
                }
                audio_client.stop_stream().map_err(err)?;
                Ok(())
            })();
            deinitialize();
            result
        })
        .unwrap_or_else(|error| {
            std::thread::spawn(move || Err(format!("Could not start audio capture: {error}")))
        })
}

/// Starts a recording on its own thread. The duration is clamped to 1 to 120 seconds and the frame
/// rate to 1 to 30 fps.
pub(super) fn start(
    app: AppHandle,
    request: VideoRecordingRequest,
) -> Result<VideoRecordingSession, String> {
    let active_session = dendro_system::suite::ActiveSession::enter()
        .ok_or("Enregistrement indisponible pendant le redémarrage du PC.")?;
    let id = pending_capture_id(&request.id)?.to_string();
    let duration_ms = request.duration_ms.clamp(1_000, 120_000);
    let frame_rate = request.frame_rate.clamp(1, 30);
    let prepared = prepare_request(&request)?;
    let output_path = recording_output_path(&app, &id)?;
    let _ = fs::remove_file(&output_path);
    let control = Arc::new(VideoRecordingControl::new());

    {
        let mut recordings = video_recordings().lock().map_err(err)?;
        if recordings.contains_key(&id) {
            return Err("Recording session already exists".to_string());
        }
        recordings.insert(id.clone(), control.clone());
    }

    let (audio_tx, audio_rx, audio_handle) = if request.include_audio {
        let (tx, rx) = mpsc::sync_channel::<Vec<u8>>(8);
        let handle = spawn_audio_loopback(tx.clone(), control.clone());
        (Some(tx), Some(rx), Some(handle))
    } else {
        (None, None, None)
    };
    // The audio thread holds the only sender, so the channel closes when it exits.
    drop(audio_tx);

    let app_for_thread = app.clone();
    let id_for_thread = id.clone();
    let output_for_thread = output_path.clone();
    let include_audio = request.include_audio;
    let finished = VideoRecordingFinished {
        id: id.clone(),
        file_path: output_path.to_string_lossy().to_string(),
        width: prepared.width,
        height: prepared.height,
        display_width: prepared.display_width,
        display_height: prepared.display_height,
        scale_factor: prepared.scale_factor,
        origin_x: prepared.origin_x,
        origin_y: prepared.origin_y,
        duration_ms,
        frame_rate,
        has_audio: include_audio,
        thumbnail_base64: prepared.thumbnail_base64.clone(),
    };

    std::thread::Builder::new()
        .name("DendroCapture video recorder".to_string())
        .spawn(move || {
            let _session = active_session;
            let result = (|| -> Result<(), String> {
                let monitor = Monitor::from_index(prepared.monitor_index).map_err(err)?;
                let options = CaptureOptions::supported(frame_rate);
                let settings = Settings::new(
                    monitor,
                    options.cursor,
                    options.border,
                    SecondaryWindowSettings::Default,
                    options.update_interval,
                    DirtyRegionSettings::Default,
                    ColorFormat::Bgra8,
                    VideoRecorderFlags {
                        output_path: output_for_thread.clone(),
                        width: prepared.width,
                        height: prepared.height,
                        crop: prepared.crop,
                        duration_ms,
                        frame_rate,
                        include_audio,
                        control: control.clone(),
                        audio_rx,
                    },
                );
                VideoRecorder::start(settings).map_err(err)
            })();

            // Stops the audio thread however the capture ended.
            control.stopped.store(true, Ordering::Relaxed);
            if let Some(handle) = audio_handle {
                let _ = handle.join();
            }
            if control.cancelled.load(Ordering::Relaxed) {
                let _ = fs::remove_file(&output_for_thread);
                let _ = app_for_thread.emit(
                    "video-recording-cancelled",
                    VideoRecordingProblem {
                        id: id_for_thread.clone(),
                        message: "Recording cancelled".to_string(),
                    },
                );
            } else if let Err(error) = result {
                let _ = fs::remove_file(&output_for_thread);
                let _ = app_for_thread.emit(
                    "video-recording-error",
                    VideoRecordingProblem {
                        id: id_for_thread.clone(),
                        message: error,
                    },
                );
            } else {
                let mut finished = finished;
                finished.duration_ms = control.elapsed_ms.load(Ordering::Relaxed).max(1);
                let _ = app_for_thread.emit("video-recording-finished", finished);
            }
            if let Ok(mut recordings) = video_recordings().lock() {
                recordings.remove(&id_for_thread);
            }
        })
        .map_err(|error| format!("Could not start video recording: {error}"))?;
    Ok(VideoRecordingSession { id })
}

/// Thumbnail of the recorded area, taken when the recording starts.
fn capture_area_thumbnail(rect: CaptureRegionRect, max_width: u32) -> Result<String, String> {
    let screen = screen_for_point(Some(rect.x), Some(rect.y))?;
    let image = screen.capture().map_err(err)?;
    let cropped = crop_screen_region(&image, ScreenGeometry::of(&screen), &rect);
    thumbnail_base64(cropped, max_width)
}

/// Thumbnail of the recorded display, taken when the recording starts.
fn capture_display_thumbnail(monitor_id: u32, max_width: u32) -> Result<String, String> {
    let image = screen_by_id(monitor_id)?.capture().map_err(err)?;
    thumbnail_base64(image, max_width)
}

/// Scales an image down to `max_width` (never up) and encodes it as a base64 PNG.
fn thumbnail_base64(image: RgbaImage, max_width: u32) -> Result<String, String> {
    let scale = (max_width as f64 / image.width().max(1) as f64).min(1.0);
    let thumb = if scale < 0.999 {
        imageops::resize(
            &image,
            ((image.width() as f64) * scale).round().max(1.0) as u32,
            ((image.height() as f64) * scale).round().max(1.0) as u32,
            imageops::FilterType::Triangle,
        )
    } else {
        image
    };
    let (png, _, _) = encode_png(thumb, 1.0)?;
    Ok(BASE64.encode(png))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unsupported_capture_options_fall_back_to_the_defaults() {
        let options = CaptureOptions::with_support(false, false, false, 30);
        assert!(options.cursor == CursorCaptureSettings::Default);
        assert!(options.border == DrawBorderSettings::Default);
        assert!(options.update_interval == MinimumUpdateIntervalSettings::Default);

        let options = CaptureOptions::with_support(true, true, true, 30);
        assert!(options.cursor == CursorCaptureSettings::WithCursor);
        assert!(options.border == DrawBorderSettings::WithoutBorder);
        assert!(
            options.update_interval
                == MinimumUpdateIntervalSettings::Custom(Duration::from_secs(1) / 30)
        );
    }

    /// Frames kept out of one second of a display refreshing `hz` times per second.
    fn kept_per_second(hz: u32) -> u32 {
        let interval = Duration::from_secs(1) / 30;
        let mut next_due = None;
        (0..hz)
            .filter(|&index| {
                pace_frame(Duration::from_secs(1) * index / hz, &mut next_due, interval)
            })
            .count() as u32
    }

    #[test]
    fn frames_are_paced_to_the_frame_rate() {
        for hz in [30, 60, 75, 120, 144, 165, 240] {
            let kept = kept_per_second(hz);
            assert!((29..=31).contains(&kept), "{hz} Hz: kept {kept} frames");
        }
    }

    #[test]
    fn pacing_restarts_after_a_still_screen() {
        let interval = Duration::from_secs(1) / 30;
        let ms = Duration::from_millis;
        let mut next_due = None;
        assert!(pace_frame(ms(0), &mut next_due, interval));
        assert!(!pace_frame(ms(10), &mut next_due, interval));
        // Nothing for two seconds, then frames at 60 Hz again: the first one is kept, and the
        // following ones are not all kept to catch up on the missed deadlines.
        assert!(pace_frame(ms(2000), &mut next_due, interval));
        assert!(!pace_frame(ms(2017), &mut next_due, interval));
        assert!(pace_frame(ms(2034), &mut next_due, interval));
    }
}
