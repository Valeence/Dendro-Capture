//! Still screen captures. This module lists displays, captures a whole display or an area, and
//! runs the native area selector on Windows.

use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use image::{imageops, DynamicImage, ImageOutputFormat, RgbaImage};
mod display;
pub(crate) use display::Screen;
use serde::{Deserialize, Serialize};
use std::{
    io::Cursor,
    sync::atomic::{AtomicBool, Ordering},
    time::Duration,
};

use crate::util::err;

#[cfg(target_os = "windows")]
mod area_selector;
#[cfg(target_os = "windows")]
mod screen_grab;

/// Error returned when the user cancels a selection. The frontend matches this exact text to tell a
/// cancel from a failure.
const AREA_CAPTURE_CANCELED: &str = "Area capture canceled";
/// Set while a selector is open. Only one can be open at a time.
static AREA_SELECTOR_ACTIVE: AtomicBool = AtomicBool::new(false);
/// Set by `cancel_area_selection` to close the open selector.
static AREA_SELECTOR_CANCEL: AtomicBool = AtomicBool::new(false);

/// A still capture, returned to the frontend as a base64 PNG.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CaptureResult {
    png_base64: String,
    width: u32,
    height: u32,
    /// Size of the grab before `quality_scale` was applied.
    display_width: u32,
    display_height: u32,
    scale_factor: f64,
    origin_x: i32,
    origin_y: i32,
    monitors: Vec<CaptureMonitor>,
}

/// A display, positioned relative to the top-left corner of the virtual desktop.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CaptureMonitor {
    id: u32,
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    scale_factor: f64,
    is_primary: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MonitorPreview {
    monitor: CaptureMonitor,
    png_base64: String,
    width: u32,
    height: u32,
}

/// A rectangle in screen coordinates.
#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CaptureRegionRect {
    pub(crate) x: i32,
    pub(crate) y: i32,
    pub(crate) width: u32,
    pub(crate) height: u32,
}

/// Position, size and scale of one display, as plain numbers so the capture math does not depend on
/// the platform handle in `Screen`.
#[derive(Debug, Clone, Copy)]
pub(crate) struct ScreenGeometry {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    scale_factor: f64,
}

impl ScreenGeometry {
    pub(crate) fn of(screen: &Screen) -> Self {
        let info = screen.display_info;
        Self {
            x: info.x,
            y: info.y,
            width: info.width,
            height: info.height,
            scale_factor: f64::from(info.scale_factor),
        }
    }
}

/// A grab of the display taken before the selector opened, in freeze mode.
struct FrozenFrame {
    image: RgbaImage,
    geometry: ScreenGeometry,
}

struct NativeSelectionResult {
    rect: CaptureRegionRect,
    /// The user asked for a delayed capture during the drag.
    delayed: bool,
    /// In freeze mode, the frame the selection was made on. The capture is cut from it instead of
    /// grabbing the screen again.
    frozen: Option<FrozenFrame>,
}

/// Top-left corner of the virtual desktop that spans all displays.
#[derive(Debug, Clone, Copy)]
struct VirtualDesktopBounds {
    origin_x: i32,
    origin_y: i32,
}

/// Encodes a capture as PNG, scaled by `quality_scale` (clamped to 0.25 to 1). Returns the PNG
/// bytes and the final size.
pub(crate) fn encode_png(
    mut image: RgbaImage,
    quality_scale: f64,
) -> Result<(Vec<u8>, u32, u32), String> {
    let scale = quality_scale.clamp(0.25, 1.0);
    if scale < 0.999 {
        let next_width = ((image.width() as f64) * scale).round().max(1.0) as u32;
        let next_height = ((image.height() as f64) * scale).round().max(1.0) as u32;
        image = imageops::resize(
            &image,
            next_width,
            next_height,
            imageops::FilterType::CatmullRom,
        );
    }
    let (width, height) = (image.width(), image.height());
    // Screen captures are opaque. Dropping the alpha channel makes the PNG about a quarter smaller
    // and faster to encode.
    let rgb = DynamicImage::ImageRgba8(image).into_rgb8();
    let mut out = Cursor::new(Vec::new());
    DynamicImage::ImageRgb8(rgb)
        .write_to(&mut out, ImageOutputFormat::Png)
        .map_err(err)?;
    Ok((out.into_inner(), width, height))
}

fn first_screen() -> Result<Screen, String> {
    Screen::all()
        .map_err(err)?
        .into_iter()
        .next()
        .ok_or_else(|| "No display was found".to_string())
}

/// The display with the given id.
pub(crate) fn screen_by_id(monitor_id: u32) -> Result<Screen, String> {
    Screen::all()
        .map_err(err)?
        .into_iter()
        .find(|screen| screen.display_info.id == monitor_id)
        .ok_or_else(|| "Selected display was not found".to_string())
}

/// The display containing a point. Falls back to the first display when no point is given or the
/// point is not on any display.
pub(crate) fn screen_for_point(x: Option<i32>, y: Option<i32>) -> Result<Screen, String> {
    match (x, y) {
        (Some(px), Some(py)) => match Screen::from_point(px, py) {
            Ok(screen) => Ok(screen),
            Err(_) => first_screen(),
        },
        _ => first_screen(),
    }
}

fn virtual_desktop_bounds(screens: &[Screen]) -> Result<VirtualDesktopBounds, String> {
    let first = screens
        .first()
        .ok_or_else(|| "No display was found".to_string())?
        .display_info;
    let mut min_x = first.x;
    let mut min_y = first.y;

    for screen in screens.iter().skip(1) {
        let info = screen.display_info;
        min_x = min_x.min(info.x);
        min_y = min_y.min(info.y);
    }

    Ok(VirtualDesktopBounds {
        origin_x: min_x,
        origin_y: min_y,
    })
}

impl CaptureMonitor {
    fn of(screen: &Screen, bounds: VirtualDesktopBounds) -> Self {
        let info = screen.display_info;
        Self {
            id: info.id,
            x: info.x - bounds.origin_x,
            y: info.y - bounds.origin_y,
            width: info.width,
            height: info.height,
            scale_factor: f64::from(info.scale_factor),
            is_primary: info.is_primary,
        }
    }
}

/// All displays, and the origin of the virtual desktop they form.
fn screens_layout() -> Result<(Vec<Screen>, VirtualDesktopBounds), String> {
    let screens = Screen::all().map_err(err)?;
    let bounds = virtual_desktop_bounds(&screens)?;
    Ok((screens, bounds))
}

/// Small previews of every display for the display picker. `max_width` is clamped to 80 to 420
/// pixels.
#[tauri::command]
pub(crate) async fn capture_monitor_previews(
    app: tauri::AppHandle,
    max_width: u32,
) -> Result<Vec<MonitorPreview>, String> {
    crate::desktop::require_no_update(&app)?;
    let (screens, bounds) = screens_layout()?;
    let max_width = max_width.clamp(80, 420);
    let mut previews = Vec::with_capacity(screens.len());

    for screen in screens {
        let image = screen.capture().map_err(err)?;
        let scale = max_width as f64 / image.width().max(1) as f64;
        let width = max_width;
        let height = ((image.height() as f64) * scale).round().max(1.0) as u32;
        let thumb = imageops::resize(&image, width, height, imageops::FilterType::Triangle);
        let (png, _, _) = encode_png(thumb, 1.0)?;
        previews.push(MonitorPreview {
            monitor: CaptureMonitor::of(&screen, bounds),
            png_base64: BASE64.encode(png),
            width,
            height,
        });
    }

    Ok(previews)
}

/// The display under a point, described as in `capture_monitor_previews`, so a shortcut can capture
/// or record the display under the pointer without opening the picker. Without a point, the primary
/// display is used.
#[tauri::command]
pub(crate) async fn monitor_at_point(
    x: Option<i32>,
    y: Option<i32>,
) -> Result<CaptureMonitor, String> {
    let (screens, bounds) = screens_layout()?;
    let screen = match (x, y) {
        (Some(_), Some(_)) => screen_for_point(x, y)?,
        _ => screens
            .iter()
            .find(|screen| screen.display_info.is_primary)
            .or(screens.first())
            .cloned()
            .ok_or_else(|| "No display was found".to_string())?,
    };
    Ok(CaptureMonitor::of(&screen, bounds))
}

/// Captures a whole display.
#[tauri::command]
pub(crate) async fn capture_display(
    app: tauri::AppHandle,
    monitor_id: u32,
    quality_scale: f64,
) -> Result<CaptureResult, String> {
    crate::desktop::require_no_update(&app)?;
    let screen = screen_by_id(monitor_id)?;
    let info = screen.display_info;
    let image = grab_screen(&screen)?;
    let display_width = image.width();
    let display_height = image.height();
    let (png, width, height) = encode_png(image, quality_scale)?;
    Ok(CaptureResult {
        png_base64: BASE64.encode(png),
        width,
        height,
        display_width,
        display_height,
        scale_factor: f64::from(info.scale_factor),
        origin_x: info.x,
        origin_y: info.y,
        monitors: Vec::new(),
    })
}

/// Grabs a whole display. Every still capture goes through this function.
///
/// GDI reads the desktop as composed by DWM, but a Direct3D app in exclusive fullscreen presents
/// directly to the display, and GDI then returns black or a stale frame. On Windows, DXGI Desktop
/// Duplication reads what the display actually shows and serves as a fallback.
fn grab_screen(screen: &Screen) -> Result<RgbaImage, String> {
    #[cfg(target_os = "windows")]
    {
        screen_grab::grab(screen)
    }
    #[cfg(not(target_os = "windows"))]
    {
        screen.capture().map_err(err)
    }
}

/// Cuts a screen-space rectangle out of a full grab of that display. The grab can have more pixels
/// than the display size the system reports, so the rectangle is scaled to the grab.
pub(crate) fn crop_screen_region(
    image: &RgbaImage,
    geometry: ScreenGeometry,
    rect: &CaptureRegionRect,
) -> RgbaImage {
    let scale_x = image.width() as f64 / f64::from(geometry.width.max(1));
    let scale_y = image.height() as f64 / f64::from(geometry.height.max(1));
    let x = (((rect.x - geometry.x) as f64) * scale_x)
        .round()
        .clamp(0.0, image.width().saturating_sub(1) as f64) as u32;
    let y = (((rect.y - geometry.y) as f64) * scale_y)
        .round()
        .clamp(0.0, image.height().saturating_sub(1) as f64) as u32;
    let width = ((f64::from(rect.width.max(1)) * scale_x).round().max(1.0) as u32)
        .min(image.width() - x)
        .max(1);
    let height = ((f64::from(rect.height.max(1)) * scale_y).round().max(1.0) as u32)
        .min(image.height() - y)
        .max(1);
    imageops::crop_imm(image, x, y, width, height).to_image()
}

/// Crops an area out of a display grab and encodes it as a capture.
fn area_capture_result(
    image: &RgbaImage,
    geometry: ScreenGeometry,
    rect: &CaptureRegionRect,
    quality_scale: f64,
) -> Result<CaptureResult, String> {
    let cropped = crop_screen_region(image, geometry, rect);
    let display_width = cropped.width();
    let display_height = cropped.height();
    let (png, width, height) = encode_png(cropped, quality_scale)?;
    Ok(CaptureResult {
        png_base64: BASE64.encode(png),
        width,
        height,
        display_width,
        display_height,
        scale_factor: geometry.scale_factor,
        origin_x: rect.x,
        origin_y: rect.y,
        monitors: Vec::new(),
    })
}

/// Grabs the display under the selected area and crops the area out of it.
fn finish_area_capture(
    rect: &CaptureRegionRect,
    quality_scale: f64,
) -> Result<CaptureResult, String> {
    let screen = screen_for_point(Some(rect.x), Some(rect.y))?;
    let image = grab_screen(&screen)?;
    area_capture_result(&image, ScreenGeometry::of(&screen), rect, quality_scale)
}

/// Opens the native area selector and blocks until the user selects an area or cancels.
#[cfg(target_os = "windows")]
fn native_select_region(
    cursor_x: Option<i32>,
    cursor_y: Option<i32>,
    delay_seconds: f64,
    freeze: bool,
) -> Result<NativeSelectionResult, String> {
    area_selector::select(cursor_x, cursor_y, delay_seconds, freeze)
}

#[cfg(not(target_os = "windows"))]
fn native_select_region(
    _cursor_x: Option<i32>,
    _cursor_y: Option<i32>,
    _delay_seconds: f64,
    _freeze: bool,
) -> Result<NativeSelectionResult, String> {
    Err("Native live area selection is only available on Windows".to_string())
}

/// Lets the user select an area and captures it. With `freeze`, the selection is made on a still
/// frame of the display, which is also what gets captured.
#[tauri::command]
pub(crate) async fn native_area_capture(
    app: tauri::AppHandle,
    cursor_x: Option<i32>,
    cursor_y: Option<i32>,
    quality_scale: f64,
    delayed_capture_seconds: f64,
    freeze: Option<bool>,
) -> Result<CaptureResult, String> {
    let delay = if delayed_capture_seconds.is_finite() {
        delayed_capture_seconds.clamp(0.0, 10.0)
    } else {
        0.0
    };
    let freeze = freeze.unwrap_or(false);
    // The selector's windows and message loop belong to the thread that creates them, and it blocks
    // until the user is done, so it runs on a blocking worker thread rather than an async worker or
    // the main thread.
    tauri::async_runtime::spawn_blocking(move || {
        crate::desktop::require_no_update(&app)?;
        let selection = native_select_region(cursor_x, cursor_y, delay, freeze)?;
        if let Some(frozen) = selection.frozen {
            return area_capture_result(
                &frozen.image,
                frozen.geometry,
                &selection.rect,
                quality_scale,
            );
        }
        if selection.delayed && delay > 0.0 {
            std::thread::sleep(Duration::from_millis((delay * 1000.0).round() as u64));
        }
        finish_area_capture(&selection.rect, quality_scale)
    })
    .await
    .map_err(err)?
}

/// Lets the user select an area and returns it without capturing, for area recordings.
#[tauri::command]
pub(crate) async fn select_area_region(
    app: tauri::AppHandle,
    cursor_x: Option<i32>,
    cursor_y: Option<i32>,
) -> Result<CaptureRegionRect, String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::desktop::require_no_update(&app)?;
        native_select_region(cursor_x, cursor_y, 0.0, false).map(|selection| selection.rect)
    })
    .await
    .map_err(err)?
}

/// Closes a running selection from outside, for a cancel shortcut owned by the frontend. The
/// selector polls Escape itself, but Windows hides key states from it while a more privileged
/// window has the focus.
#[tauri::command]
pub(crate) fn cancel_area_selection() {
    if AREA_SELECTOR_ACTIVE.load(Ordering::SeqCst) {
        AREA_SELECTOR_CANCEL.store(true, Ordering::SeqCst);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn crop_follows_the_grab_density() {
        let mut image = RgbaImage::from_pixel(200, 100, image::Rgba([0, 0, 0, 255]));
        image.put_pixel(120, 40, image::Rgba([255, 0, 0, 255]));
        // A grab twice as dense as the 100 x 50 monitor at (-100, 0).
        let geometry = ScreenGeometry {
            x: -100,
            y: 0,
            width: 100,
            height: 50,
            scale_factor: 2.0,
        };
        let rect = CaptureRegionRect {
            x: -40,
            y: 20,
            width: 10,
            height: 10,
        };
        let cropped = crop_screen_region(&image, geometry, &rect);
        assert_eq!(cropped.dimensions(), (20, 20));
        assert_eq!(cropped.get_pixel(0, 0).0, [255, 0, 0, 255]);

        // A rectangle reaching past the monitor is cut at its edge.
        let rect = CaptureRegionRect {
            x: -10,
            y: 45,
            width: 50,
            height: 50,
        };
        assert_eq!(
            crop_screen_region(&image, geometry, &rect).dimensions(),
            (20, 10)
        );
    }
}
