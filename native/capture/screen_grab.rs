//! Display grabs on Windows.
//!
//! GDI is used by default. DXGI Desktop Duplication backs it up when GDI returns a black frame,
//! and goes first while a Direct3D app runs in exclusive fullscreen, since GDI cannot read a
//! display such an app owns.

use image::{imageops, RgbaImage};
use screenshots::Screen;
use windows_capture::d3d11::StagingTexture;
use windows_capture::dxgi_duplication_api::{DxgiDuplicationApi, Error as DuplicationError};
use windows_capture::monitor::Monitor;
use windows_sys::Win32::Foundation::POINT;
use windows_sys::Win32::Graphics::Gdi::{MonitorFromPoint, MONITOR_DEFAULTTONULL};
use windows_sys::Win32::UI::Shell::QUNS_RUNNING_D3D_FULL_SCREEN;

use crate::system::user_notification_state;
use crate::util::err;

// DXGI_FORMAT values of the 8-bit formats a duplication can return.
const FORMAT_R8G8B8A8_UNORM: i32 = 28;
const FORMAT_R8G8B8A8_UNORM_SRGB: i32 = 29;
const FORMAT_B8G8R8A8_UNORM: i32 = 87;
const FORMAT_B8G8R8A8_UNORM_SRGB: i32 = 91;
// DXGI_MODE_ROTATION values, giving the clockwise rotation of the display.
const ROTATION_90: i32 = 2;
const ROTATION_180: i32 = 3;
const ROTATION_270: i32 = 4;

/// A duplicated frame, and whether it was entirely black.
struct DuplicatedFrame {
    image: RgbaImage,
    black: bool,
}

fn d3d_fullscreen_app_running() -> bool {
    user_notification_state() == Some(QUNS_RUNNING_D3D_FULL_SCREEN)
}

/// Whether an image is entirely black. A failed grab is exactly zero everywhere while a dark
/// picture is not, so sampling a coarse grid is enough. Alpha is ignored because some grabs return
/// an empty alpha channel.
fn image_is_black(image: &RgbaImage) -> bool {
    const STEP: usize = 16;
    let width = image.width() as usize;
    let raw = image.as_raw();
    (0..image.height() as usize).step_by(STEP).all(|y| {
        (0..width).step_by(STEP).all(|x| {
            let index = (y * width + x) * 4;
            raw[index] == 0 && raw[index + 1] == 0 && raw[index + 2] == 0
        })
    })
}

/// Size of a GDI grab of this display. A duplicated frame must have the same size, so callers do
/// not need to know which path produced their image.
fn gdi_capture_size(screen: &Screen) -> (u32, u32) {
    let info = screen.display_info;
    (
        ((info.width as f32) * info.scale_factor) as u32,
        ((info.height as f32) * info.scale_factor) as u32,
    )
}

/// Grabs a display through DXGI Desktop Duplication.
fn duplication_grab(screen: &Screen) -> Result<DuplicatedFrame, String> {
    let info = screen.display_info;
    // The duplication is opened on the monitor found at the center of this display. Monitor order
    // differs between APIs, so an index would not be reliable.
    let centre = POINT {
        x: info.x + (info.width / 2) as i32,
        y: info.y + (info.height / 2) as i32,
    };
    let handle = unsafe { MonitorFromPoint(centre, MONITOR_DEFAULTTONULL) };
    if handle.is_null() {
        return Err("Display was not found".to_string());
    }
    let mut duplication =
        DxgiDuplicationApi::new(Monitor::from_raw_hmonitor(handle)).map_err(err)?;
    let rotation = duplication.duplication_desc().Rotation.0;
    let expected_size = gdi_capture_size(screen);
    let mut staging: Option<StagingTexture> = None;
    let mut black_frame: Option<RgbaImage> = None;
    // The first frame can be empty on some systems, so a few are tried. A static desktop produces
    // no new frames, and the short timeouts keep that case from stalling the capture.
    for attempt in 0..4 {
        let timeout_ms = if attempt == 0 { 250 } else { 80 };
        let mut frame = match duplication.acquire_next_frame(timeout_ms) {
            Ok(frame) => frame,
            Err(DuplicationError::Timeout) => continue,
            Err(error) => {
                if black_frame.is_some() {
                    break;
                }
                return Err(error.to_string());
            }
        };
        // Checked before mapping, because the wrapper panics on formats it does not know.
        let format = frame.texture_desc().Format.0;
        let swap_red_blue = match format {
            FORMAT_B8G8R8A8_UNORM | FORMAT_B8G8R8A8_UNORM_SRGB => true,
            FORMAT_R8G8B8A8_UNORM | FORMAT_R8G8B8A8_UNORM_SRGB => false,
            _ => return Err("Display frame format is not supported".to_string()),
        };
        // The staging texture is owned here so the mapped pixels stay valid while they are read.
        let texture = match &mut staging {
            Some(texture) => texture,
            empty => empty.insert(
                StagingTexture::new(
                    frame.device(),
                    frame.width(),
                    frame.height(),
                    frame.texture_desc().Format,
                )
                .map_err(err)?,
            ),
        };
        let mut buffer = frame.buffer_with(texture).map_err(err)?;
        let width = buffer.width() as usize;
        let height = buffer.height() as usize;
        let pitch = buffer.row_pitch() as usize;
        let raw = buffer.as_raw_buffer();
        if width == 0
            || height == 0
            || pitch < width * 4
            || raw.len() < (height - 1) * pitch + width * 4
        {
            return Err("Display frame was malformed".to_string());
        }
        let mut pixels = vec![0_u8; width * height * 4];
        for (row, target) in pixels.chunks_exact_mut(width * 4).enumerate() {
            // Rows can be padded, so `pitch` is the actual distance between them.
            let source = &raw[row * pitch..row * pitch + width * 4];
            for (from, to) in source.chunks_exact(4).zip(target.chunks_exact_mut(4)) {
                if swap_red_blue {
                    to[0] = from[2];
                    to[2] = from[0];
                } else {
                    to[0] = from[0];
                    to[2] = from[2];
                }
                to[1] = from[1];
                to[3] = 255;
            }
        }
        let image = RgbaImage::from_raw(width as u32, height as u32, pixels)
            .ok_or_else(|| "Display frame was malformed".to_string())?;
        // Frames arrive in the panel's native orientation.
        let image = match rotation {
            ROTATION_90 => imageops::rotate90(&image),
            ROTATION_180 => imageops::rotate180(&image),
            ROTATION_270 => imageops::rotate270(&image),
            _ => image,
        };
        if image.dimensions() != expected_size {
            return Err("Display frame size did not match the display".to_string());
        }
        if !image_is_black(&image) {
            return Ok(DuplicatedFrame {
                image,
                black: false,
            });
        }
        black_frame = Some(image);
    }
    black_frame
        .map(|image| DuplicatedFrame { image, black: true })
        .ok_or_else(|| "No display frame arrived".to_string())
}

/// Runs the duplication path, treating errors and panics (the wrapper has a few) as a missing frame
/// so the capture falls back to GDI.
fn try_duplication_grab(screen: &Screen) -> Option<DuplicatedFrame> {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        duplication_grab(screen).ok()
    }))
    .ok()
    .flatten()
}

/// Grabs a display through GDI or Desktop Duplication, whichever shows its content.
pub(super) fn grab(screen: &Screen) -> Result<RgbaImage, String> {
    if d3d_fullscreen_app_running() {
        // GDI cannot read a display owned by an exclusive-fullscreen app, so the duplication goes
        // first.
        return match try_duplication_grab(screen) {
            Some(frame) if !frame.black => Ok(frame.image),
            duplicated => match screen.capture() {
                Ok(image) => Ok(image),
                Err(error) => duplicated
                    .map(|frame| frame.image)
                    .ok_or_else(|| error.to_string()),
            },
        };
    }
    let gdi = screen.capture();
    if matches!(&gdi, Ok(image) if !image_is_black(image)) {
        return gdi.map_err(err);
    }
    // The screen may really be black, so the GDI result is only replaced by a duplicated frame that
    // is not.
    match try_duplication_grab(screen) {
        Some(frame) if !frame.black => Ok(frame.image),
        _ => gdi.map_err(err),
    }
}

/// Grabs through Desktop Duplication only. Used by the selector's manual test to see what is on
/// screen, layered windows included.
#[cfg(test)]
pub(super) fn duplicated_image(screen: &Screen) -> Option<RgbaImage> {
    duplication_grab(screen).ok().map(|frame| frame.image)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    #[test]
    fn black_detection_ignores_alpha_and_finds_content() {
        let mut image = RgbaImage::from_pixel(64, 48, image::Rgba([0, 0, 0, 0]));
        assert!(image_is_black(&image));
        for pixel in image.pixels_mut() {
            pixel[3] = 255;
        }
        assert!(image_is_black(&image));
        // Content anywhere on the sampling grid is enough.
        image.put_pixel(32, 16, image::Rgba([0, 3, 0, 255]));
        assert!(!image_is_black(&image));
    }

    // Manual check, run with `cargo test -- --ignored duplication`. It needs a real desktop and
    // compares both capture paths on it.
    #[test]
    #[ignore = "captures the real desktop"]
    fn duplication_frame_matches_the_gdi_grab() {
        use windows_sys::Win32::UI::HiDpi::{
            SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
        };
        // The app gets this from its manifest, which a test binary does not have.
        unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
        for screen in Screen::all().unwrap() {
            let gdi = screen.capture().unwrap();
            let started = Instant::now();
            let duplicated = duplication_grab(&screen).unwrap();
            let elapsed = started.elapsed();
            assert_eq!(duplicated.image.dimensions(), gdi.dimensions());
            // Both grabs show the same desktop a moment apart. Most of a coarse sample should
            // agree; otherwise the color channels are mixed up.
            let (mut close, mut total) = (0_u32, 0_u32);
            for y in (0..gdi.height()).step_by(23) {
                for x in (0..gdi.width()).step_by(23) {
                    let a = gdi.get_pixel(x, y);
                    let b = duplicated.image.get_pixel(x, y);
                    total += 1;
                    if (0..3).all(|c| a[c].abs_diff(b[c]) <= 24) {
                        close += 1;
                    }
                }
            }
            println!(
                "display {}: {}x{}, duplication black: {}, agreeing samples: {close}/{total}, took {elapsed:?}",
                screen.display_info.id,
                gdi.width(),
                gdi.height(),
                duplicated.black,
            );
            if !image_is_black(&gdi) {
                assert!(!duplicated.black);
                assert!(close * 2 > total, "the two grabs disagree");
            }
        }
    }
}
