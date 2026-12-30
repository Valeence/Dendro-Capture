//! The native area selector on Windows.
//!
//! It has to work over games, which rules out two things an ordinary overlay relies on:
//!
//! - Taking focus. A fullscreen game minimizes when it loses focus, so no selector window is
//!   ever activated.
//! - Mouse messages. A game that reads the mouse through raw input can keep them from reaching
//!   other windows, so the mouse buttons and Escape are also polled. Both sources feed one state
//!   machine, [`Selection`].
//!
//! An input window covers the display and receives the clicks. In live mode it is invisible; in
//! freeze mode it shows a grab of the display taken before the selector opened. The selection
//! frame, the guide lines and the size badge are separate small layered windows above it.

use image::RgbaImage;
use std::{
    cell::{Cell, RefCell},
    mem::{size_of, zeroed},
    ptr::{null, null_mut},
    sync::atomic::Ordering,
    time::{Duration, Instant},
};

use windows_sys::w;
use windows_sys::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, POINT, RECT, SIZE, WPARAM};
use windows_sys::Win32::Graphics::Dwm::DwmFlush;
use windows_sys::Win32::Graphics::Gdi::{
    BeginPaint, CreateCompatibleDC, CreateFontW, CreateSolidBrush, DeleteDC, DeleteObject,
    DrawTextW, EndPaint, GetTextExtentPoint32W, InvalidateRect, SelectObject, SetBkMode,
    SetDIBitsToDevice, SetStretchBltMode, SetTextColor, StretchDIBits, UpdateWindow, BITMAPINFO,
    BITMAPINFOHEADER, BI_RGB, CLEARTYPE_QUALITY, CLIP_DEFAULT_PRECIS, DEFAULT_CHARSET,
    DEFAULT_PITCH, DIB_RGB_COLORS, DT_CENTER, DT_NOPREFIX, DT_SINGLELINE, DT_VCENTER, FW_SEMIBOLD,
    HALFTONE, HBRUSH, HDC, HFONT, HGDIOBJ, OUT_DEFAULT_PRECIS, PAINTSTRUCT, SRCCOPY, TRANSPARENT,
};
use windows_sys::Win32::Media::{timeBeginPeriod, timeEndPeriod};
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::UI::HiDpi::GetDpiForWindow;
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
    GetAsyncKeyState, ReleaseCapture, SetCapture, VK_ESCAPE, VK_LBUTTON, VK_RBUTTON,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    BeginDeferWindowPos, CreateWindowExW, DefWindowProcW, DeferWindowPos, DestroyWindow,
    DispatchMessageW, EndDeferWindowPos, GetClientRect, GetCursorPos, GetSystemMetrics,
    GetWindowLongPtrW, LoadCursorW, PeekMessageW, RegisterClassW, SetCursor,
    SetLayeredWindowAttributes, SetWindowLongPtrW, SetWindowPos, ShowWindow, TranslateMessage,
    CS_HREDRAW, CS_VREDRAW, GWLP_USERDATA, HCURSOR, HTTRANSPARENT, HWND_TOPMOST, IDC_CROSS,
    LWA_ALPHA, MA_NOACTIVATE, MSG, PM_REMOVE, SM_SWAPBUTTON, SWP_NOACTIVATE, SWP_NOMOVE,
    SWP_NOSIZE, SWP_NOZORDER, SW_HIDE, SW_SHOWNOACTIVATE, WM_ERASEBKGND, WM_LBUTTONDOWN,
    WM_LBUTTONUP, WM_MOUSEACTIVATE, WM_MOUSEMOVE, WM_NCHITTEST, WM_PAINT, WM_RBUTTONDOWN,
    WM_RBUTTONUP, WM_SETCURSOR, WNDCLASSW, WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
    WS_EX_TOPMOST, WS_EX_TRANSPARENT, WS_POPUP,
};

use super::{
    grab_screen, screen_for_point, CaptureRegionRect, FrozenFrame, NativeSelectionResult,
    ScreenGeometry, AREA_CAPTURE_CANCELED, AREA_SELECTOR_ACTIVE, AREA_SELECTOR_CANCEL,
};

const INPUT_CLASS: *const u16 = w!("DendroCaptureSelectorInput");
const LIGHT_CLASS: *const u16 = w!("DendroCaptureSelectorLight");
const DARK_CLASS: *const u16 = w!("DendroCaptureSelectorDark");
const BADGE_CLASS: *const u16 = w!("DendroCaptureSelectorBadge");
// Brand near-white #ECEBE6 and near-black #0B0B0A (COLORREF is 0x00BBGGRR). Drawn side by side, at
// least one of them contrasts with any background.
const CHROME_LIGHT: COLORREF = 0x00E6_EBEC;
const CHROME_DARK: COLORREF = 0x000A_0B0B;
const GUIDE_LIGHT_ALPHA: u8 = 190;
const GUIDE_DARK_ALPHA: u8 = 120;
/// Selections smaller than this on either side, in pixels, are treated as accidental and cancel.
const MIN_SELECTION: i32 = 8;

/// A rectangle as four integers. Selection bounds use `(left, top, right, bottom)`, and window
/// placements use `(x, y, width, height)`.
type Rect = (i32, i32, i32, i32);
type WindowProc = unsafe extern "system" fn(HWND, u32, WPARAM, LPARAM) -> LRESULT;

#[derive(Clone, Copy, PartialEq)]
enum Outcome {
    Selected,
    Canceled,
}

/// Selection state, in physical pixels relative to the monitor origin. Window messages and polling
/// drive it through the same transitions, and each transition is a no-op once the other source has
/// made it, so the first source to report an action wins.
struct Selection {
    width: i32,
    height: i32,
    cursor: (i32, i32),
    cursor_inside: bool,
    start: (i32, i32),
    armed: bool,
    dragging: bool,
    delayed: bool,
    outcome: Option<Outcome>,
}

impl Selection {
    fn new(width: i32, height: i32) -> Self {
        Self {
            width,
            height,
            cursor: (0, 0),
            cursor_inside: false,
            start: (0, 0),
            armed: false,
            dragging: false,
            delayed: false,
            outcome: None,
        }
    }

    fn contains(&self, x: i32, y: i32) -> bool {
        x >= 0 && y >= 0 && x < self.width && y < self.height
    }

    /// Clamps a point to the monitor. A cursor on the last row or column snaps to the far edge,
    /// because otherwise the outermost pixels could not be selected.
    fn edge(&self, x: i32, y: i32) -> (i32, i32) {
        let snap = |value: i32, size: i32| {
            if value >= size - 1 {
                size
            } else {
                value.max(0)
            }
        };
        (snap(x, self.width), snap(y, self.height))
    }

    fn pointer_moved(&mut self, x: i32, y: i32) {
        self.cursor_inside = self.contains(x, y);
        self.cursor = self.edge(x, y);
    }

    /// Records that the primary button has been seen released. The capture hotkey can fire while a
    /// button is held, so a press only starts a selection after this.
    fn primary_seen_up(&mut self) {
        self.armed = true;
    }

    fn primary_pressed(&mut self, x: i32, y: i32) {
        if self.outcome.is_some() || self.dragging || !self.armed || !self.contains(x, y) {
            return;
        }
        self.pointer_moved(x, y);
        self.start = self.cursor;
        self.dragging = true;
    }

    fn primary_released(&mut self, x: i32, y: i32) {
        if self.outcome.is_some() || !self.dragging {
            return;
        }
        self.pointer_moved(x, y);
        self.dragging = false;
        let (left, top, right, bottom) = self.bounds();
        let too_small = right - left < MIN_SELECTION || bottom - top < MIN_SELECTION;
        self.outcome = Some(if too_small {
            Outcome::Canceled
        } else {
            Outcome::Selected
        });
    }

    /// During a drag, the secondary button arms the delayed capture. Otherwise it cancels.
    fn secondary_pressed(&mut self) {
        if self.outcome.is_some() {
            return;
        }
        if self.dragging {
            self.delayed = true;
        } else {
            self.outcome = Some(Outcome::Canceled);
        }
    }

    fn cancel(&mut self) {
        if self.outcome.is_none() {
            self.outcome = Some(Outcome::Canceled);
        }
    }

    fn bounds(&self) -> Rect {
        (
            self.start.0.min(self.cursor.0),
            self.start.1.min(self.cursor.1),
            self.start.0.max(self.cursor.0),
            self.start.1.max(self.cursor.1),
        )
    }
}

fn key_down(key: u16) -> bool {
    unsafe { GetAsyncKeyState(i32::from(key)) < 0 }
}

/// Edge detector over a polled key or button.
///
/// Only changes are reported, not the current state. Windows reports every key as released while a
/// more privileged window has the focus, and acting on that state would end a drag started through
/// window messages as soon as it began. With edges, polling can only release a button it has itself
/// seen go down, so a blind poll stays silent and the messages keep driving the selection.
///
/// The initial state is sampled on creation, so a key already held when the selector opens does not
/// read as a new press.
struct PolledKey {
    key: u16,
    down: bool,
}

impl PolledKey {
    fn new(key: u16) -> Self {
        Self {
            key,
            down: key_down(key),
        }
    }

    /// Returns `Some(true)` on a press, `Some(false)` on a release and `None` when nothing changed.
    fn poll(&mut self) -> Option<bool> {
        let down = key_down(self.key);
        if down == self.down {
            return None;
        }
        self.down = down;
        Some(down)
    }
}

enum PointerEvent {
    Moved(i32, i32),
    PrimaryDown(i32, i32),
    PrimaryUp(i32, i32),
    SecondaryDown,
    SecondaryUp,
}

/// The frozen frame in the BGRA layout GDI expects.
struct FrozenPixels {
    width: i32,
    height: i32,
    bgra: Vec<u8>,
}

/// State shared with the input window procedure through `GWLP_USERDATA`. The procedure only queues
/// events and the loop applies them, so the selection is not modified from inside a system call the
/// loop is making.
struct InputWindowData {
    events: RefCell<Vec<PointerEvent>>,
    /// Factors from client pixels to monitor pixels. Both are 1 unless the system resized the
    /// window after it was created.
    scale: Cell<(f64, f64)>,
    frozen: Option<FrozenPixels>,
}

/// State shared with the badge window procedure through `GWLP_USERDATA`.
struct BadgeData {
    text: RefCell<Vec<u16>>,
    font: HFONT,
}

/// Paints the frozen frame into the input window, stretched if the window size differs.
unsafe fn paint_frozen_frame(hwnd: HWND, frozen: &FrozenPixels) {
    let mut paint: PAINTSTRUCT = zeroed();
    let hdc = BeginPaint(hwnd, &mut paint);
    let mut info: BITMAPINFO = zeroed();
    info.bmiHeader = BITMAPINFOHEADER {
        biSize: size_of::<BITMAPINFOHEADER>() as u32,
        biWidth: frozen.width,
        // A negative height marks a top-down bitmap.
        biHeight: -frozen.height,
        biPlanes: 1,
        biBitCount: 32,
        biCompression: BI_RGB,
        ..zeroed()
    };
    let mut client: RECT = zeroed();
    GetClientRect(hwnd, &mut client);
    let bits = frozen.bgra.as_ptr().cast();
    if client.right == frozen.width && client.bottom == frozen.height {
        // The window has the frame's size, so pixels map one to one.
        SetDIBitsToDevice(
            hdc,
            0,
            0,
            frozen.width as u32,
            frozen.height as u32,
            0,
            0,
            0,
            frozen.height as u32,
            bits,
            &info,
            DIB_RGB_COLORS,
        );
    } else {
        SetStretchBltMode(hdc, HALFTONE);
        StretchDIBits(
            hdc,
            0,
            0,
            client.right,
            client.bottom,
            0,
            0,
            frozen.width,
            frozen.height,
            bits,
            &info,
            DIB_RGB_COLORS,
            SRCCOPY,
        );
    }
    EndPaint(hwnd, &paint);
}

/// Window procedure of the input window. Pointer messages are converted to monitor pixels and
/// queued for the selector loop.
unsafe extern "system" fn input_wnd_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    let data = (GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *const InputWindowData).as_ref();
    match msg {
        WM_SETCURSOR => {
            SetCursor(LoadCursorW(null_mut(), IDC_CROSS));
            1
        }
        // Clicks must not activate the selector. The app below would lose focus, and a fullscreen
        // game would minimize.
        WM_MOUSEACTIVATE => MA_NOACTIVATE as LRESULT,
        WM_ERASEBKGND => 1,
        WM_PAINT => match data.and_then(|data| data.frozen.as_ref()) {
            Some(frozen) => {
                paint_frozen_frame(hwnd, frozen);
                0
            }
            None => DefWindowProcW(hwnd, msg, wparam, lparam),
        },
        WM_MOUSEMOVE | WM_LBUTTONDOWN | WM_LBUTTONUP | WM_RBUTTONDOWN | WM_RBUTTONUP => {
            let Some(data) = data else {
                return 0;
            };
            let (scale_x, scale_y) = data.scale.get();
            let x = (f64::from((lparam as u32 & 0xffff) as i16) * scale_x).round() as i32;
            let y = (f64::from(((lparam as u32 >> 16) & 0xffff) as i16) * scale_y).round() as i32;
            // Messages report logical buttons, with any swapped-buttons setting already applied.
            let event = match msg {
                WM_LBUTTONDOWN => {
                    // Keeps receiving the drag when the cursor leaves the monitor.
                    SetCapture(hwnd);
                    PointerEvent::PrimaryDown(x, y)
                }
                WM_LBUTTONUP => {
                    ReleaseCapture();
                    PointerEvent::PrimaryUp(x, y)
                }
                WM_RBUTTONDOWN => PointerEvent::SecondaryDown,
                WM_RBUTTONUP => PointerEvent::SecondaryUp,
                _ => PointerEvent::Moved(x, y),
            };
            // The loop does not hold the queue across a system call, so this borrow succeeds.
            // `try_borrow_mut` is used because a panic must not unwind across this callback.
            if let Ok(mut events) = data.events.try_borrow_mut() {
                events.push(event);
            }
            0
        }
        _ => DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}

/// Window procedure of the frame strips and guide lines. The class brush paints them, and hit
/// testing passes clicks through to the input window.
unsafe extern "system" fn chrome_wnd_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match msg {
        WM_NCHITTEST => HTTRANSPARENT as LRESULT,
        _ => DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}

/// Window procedure of the size badge, which draws its text over the class brush background.
unsafe extern "system" fn badge_wnd_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match msg {
        WM_NCHITTEST => HTTRANSPARENT as LRESULT,
        WM_PAINT => {
            let data = (GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *const BadgeData).as_ref();
            let mut paint: PAINTSTRUCT = zeroed();
            // The class brush has already filled the background.
            let hdc = BeginPaint(hwnd, &mut paint);
            // The window paints before it has any text, and DrawTextW reads through its text
            // pointer even for a length of zero, so an empty Vec's dangling pointer must not reach
            // it. `try_borrow` is used because a panic must not unwind across this callback.
            let text = data.and_then(|data| data.text.try_borrow().ok());
            if let (Some(data), Some(text)) = (data, text.filter(|text| !text.is_empty())) {
                let mut client: RECT = zeroed();
                GetClientRect(hwnd, &mut client);
                let previous_font = SelectObject(hdc, data.font as HGDIOBJ);
                SetBkMode(hdc, TRANSPARENT as _);
                SetTextColor(hdc, CHROME_LIGHT);
                DrawTextW(
                    hdc,
                    text.as_ptr(),
                    text.len() as i32,
                    &mut client,
                    DT_CENTER | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX,
                );
                SelectObject(hdc, previous_font);
            }
            EndPaint(hwnd, &paint);
            0
        }
        _ => DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}

/// Registers the selector's window classes. Classes and their brushes last as long as the process,
/// so this happens once however many selections are made.
fn register_classes() {
    static REGISTER: std::sync::Once = std::sync::Once::new();
    REGISTER.call_once(|| unsafe {
        let instance = GetModuleHandleW(null());
        let register = |name: *const u16, wnd_proc: WindowProc, brush: HBRUSH, cursor: HCURSOR| {
            let class = WNDCLASSW {
                style: CS_HREDRAW | CS_VREDRAW,
                lpfnWndProc: Some(wnd_proc),
                hInstance: instance,
                lpszClassName: name,
                hbrBackground: brush,
                hCursor: cursor,
                ..zeroed()
            };
            RegisterClassW(&class);
        };
        register(
            INPUT_CLASS,
            input_wnd_proc,
            null_mut(),
            LoadCursorW(null_mut(), IDC_CROSS),
        );
        register(
            LIGHT_CLASS,
            chrome_wnd_proc,
            CreateSolidBrush(CHROME_LIGHT),
            null_mut(),
        );
        register(
            DARK_CLASS,
            chrome_wnd_proc,
            CreateSolidBrush(CHROME_DARK),
            null_mut(),
        );
        register(
            BADGE_CLASS,
            badge_wnd_proc,
            CreateSolidBrush(CHROME_DARK),
            null_mut(),
        );
    });
}

/// One piece of selection chrome, a topmost window that does not activate or take input. It is
/// owned by the input window, which keeps it above that window (it would otherwise be hidden behind
/// the frozen frame) and destroys it along with itself.
struct ChromeWindow {
    hwnd: HWND,
    shown: bool,
    placed: Rect,
}

impl ChromeWindow {
    unsafe fn create(class: *const u16, owner: HWND, alpha: u8) -> Self {
        let hwnd = CreateWindowExW(
            WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | WS_EX_TRANSPARENT | WS_EX_LAYERED,
            class,
            null(),
            WS_POPUP,
            0,
            0,
            1,
            1,
            owner,
            null_mut(),
            GetModuleHandleW(null()),
            null(),
        );
        if !hwnd.is_null() {
            SetLayeredWindowAttributes(hwnd, 0, alpha, LWA_ALPHA);
        }
        Self {
            hwnd,
            shown: false,
            placed: (0, 0, 1, 1),
        }
    }

    unsafe fn show(&mut self) {
        if !self.shown && !self.hwnd.is_null() {
            ShowWindow(self.hwnd, SW_SHOWNOACTIVATE);
            self.shown = true;
        }
    }

    unsafe fn hide(&mut self) {
        if self.shown {
            ShowWindow(self.hwnd, SW_HIDE);
            self.shown = false;
        }
    }

    unsafe fn destroy(&mut self) {
        if !self.hwnd.is_null() {
            DestroyWindow(self.hwnd);
            self.hwnd = null_mut();
            self.shown = false;
        }
    }
}

/// Moves a group of chrome windows in one deferred transaction, so the compositor does not show a
/// frame with only some of its sides moved. An empty rectangle hides its window.
unsafe fn place_windows(windows: &mut [ChromeWindow], rects: &[Rect]) {
    let moved: Vec<usize> = (0..windows.len().min(rects.len()))
        .filter(|&index| {
            let (_, _, width, height) = rects[index];
            width > 0
                && height > 0
                && !windows[index].hwnd.is_null()
                && windows[index].placed != rects[index]
        })
        .collect();
    if !moved.is_empty() {
        let flags = SWP_NOACTIVATE | SWP_NOZORDER;
        let mut batch = BeginDeferWindowPos(moved.len() as i32);
        for &index in &moved {
            if batch.is_null() {
                break;
            }
            let (x, y, width, height) = rects[index];
            batch = DeferWindowPos(
                batch,
                windows[index].hwnd,
                null_mut(),
                x,
                y,
                width,
                height,
                flags,
            );
        }
        if batch.is_null() || EndDeferWindowPos(batch) == 0 {
            for &index in &moved {
                let (x, y, width, height) = rects[index];
                SetWindowPos(windows[index].hwnd, null_mut(), x, y, width, height, flags);
            }
        }
        for &index in &moved {
            windows[index].placed = rects[index];
        }
    }
    for (window, &(_, _, width, height)) in windows.iter_mut().zip(rects) {
        if width > 0 && height > 0 {
            window.show();
        } else {
            window.hide();
        }
    }
}

/// Chrome positions in screen coordinates for a selection given relative to the monitor. Kept apart
/// from the windows it positions so it can be unit tested.
#[derive(Clone, Copy)]
struct ChromeLayout {
    origin: (i32, i32),
    size: (i32, i32),
}

impl ChromeLayout {
    /// Two concentric one-pixel rings just outside the selection, near-white inside and near-black
    /// outside. They are kept inside the monitor so they do not spill onto a neighboring display.
    fn frame_rects(&self, (left, top, right, bottom): Rect) -> [Rect; 8] {
        let (origin_x, origin_y) = self.origin;
        let (width, height) = self.size;
        let ring = |inset: i32| -> [Rect; 4] {
            let left = origin_x + (left - 2).max(0) + inset;
            let top = origin_y + (top - 2).max(0) + inset;
            let right = origin_x + (right + 2).min(width) - inset;
            let bottom = origin_y + (bottom + 2).min(height) - inset;
            [
                (left, top, right - left, 1),
                (left, bottom - 1, right - left, 1),
                (left, top + 1, 1, bottom - top - 2),
                (right - 1, top + 1, 1, bottom - top - 2),
            ]
        };
        let dark = ring(0);
        let light = ring(1);
        [
            dark[0], dark[1], dark[2], dark[3], light[0], light[1], light[2], light[3],
        ]
    }

    /// Guide lines through the cursor across the whole monitor, shown until a drag starts. The dark
    /// line sits next to the light one, on whichever side keeps it on the monitor.
    fn guide_rects(&self, cursor: (i32, i32)) -> [Rect; 4] {
        let (origin_x, origin_y) = self.origin;
        let (width, height) = self.size;
        let x = cursor.0.clamp(0, (width - 1).max(0));
        let y = cursor.1.clamp(0, (height - 1).max(0));
        let dark_x = if x + 1 < width { x + 1 } else { x - 1 };
        let dark_y = if y + 1 < height { y + 1 } else { y - 1 };
        [
            (origin_x, origin_y + y, width, 1),
            (origin_x, origin_y + dark_y, width, 1),
            (origin_x + x, origin_y, 1, height),
            (origin_x + dark_x, origin_y, 1, height),
        ]
    }

    /// Places the size badge under the bottom-right corner, aligned with the frame. When that would
    /// leave the monitor it moves above the bottom edge, and it shifts sideways rather than cross a
    /// monitor border.
    fn badge_rect(
        &self,
        (_, _, right, bottom): Rect,
        (badge_width, badge_height): (i32, i32),
        gap: i32,
    ) -> Rect {
        let (origin_x, origin_y) = self.origin;
        let (width, height) = self.size;
        let mut y = bottom + 2 + gap;
        if y + badge_height > height {
            y = (bottom - gap - badge_height).max(0);
        }
        let x = (right + 2 - badge_width).clamp(0, (width - badge_width).max(0));
        (origin_x + x, origin_y + y, badge_width, badge_height)
    }
}

/// The windows that draw a selection, and the state used to lay out the size badge.
struct Chrome {
    layout: ChromeLayout,
    /// Four near-black strips around four near-white ones.
    frame: [ChromeWindow; 8],
    /// Light and dark horizontal lines, then light and dark vertical lines.
    guides: [ChromeWindow; 4],
    badge: [ChromeWindow; 1],
    badge_data: Box<BadgeData>,
    badge_text: String,
    badge_size: (i32, i32),
    measure_dc: HDC,
    measure_dc_font: HGDIOBJ,
    delay_label: Option<String>,
    padding: (i32, i32),
    gap: i32,
}

impl Chrome {
    unsafe fn create(owner: HWND, geometry: ScreenGeometry, delay_seconds: f64) -> Self {
        // Text and spacing follow the monitor's DPI. The lines stay one physical pixel wide so they
        // remain sharp.
        let dpi = match GetDpiForWindow(owner) {
            0 => 96,
            dpi => dpi,
        };
        let scale = f64::from(dpi) / 96.0;
        let scaled = |value: f64| (value * scale).round() as i32;
        let font = CreateFontW(
            -scaled(13.0),
            0,
            0,
            0,
            FW_SEMIBOLD as i32,
            0,
            0,
            0,
            DEFAULT_CHARSET as u32,
            OUT_DEFAULT_PRECIS as u32,
            CLIP_DEFAULT_PRECIS as u32,
            CLEARTYPE_QUALITY as u32,
            DEFAULT_PITCH as u32,
            w!("Segoe UI"),
        );
        let measure_dc = CreateCompatibleDC(null_mut());
        let measure_dc_font = SelectObject(measure_dc, font as HGDIOBJ);
        let badge_data = Box::new(BadgeData {
            text: RefCell::new(Vec::new()),
            font,
        });
        let badge = ChromeWindow::create(BADGE_CLASS, owner, 255);
        if !badge.hwnd.is_null() {
            SetWindowLongPtrW(
                badge.hwnd,
                GWLP_USERDATA,
                &*badge_data as *const BadgeData as isize,
            );
        }
        let delay_label = (delay_seconds > 0.0).then(|| {
            if (delay_seconds - delay_seconds.round()).abs() < 0.05 {
                format!("{}s", delay_seconds.round() as i64)
            } else {
                format!("{delay_seconds:.1}s")
            }
        });
        Self {
            layout: ChromeLayout {
                origin: (geometry.x, geometry.y),
                size: (geometry.width as i32, geometry.height as i32),
            },
            frame: [
                ChromeWindow::create(DARK_CLASS, owner, 255),
                ChromeWindow::create(DARK_CLASS, owner, 255),
                ChromeWindow::create(DARK_CLASS, owner, 255),
                ChromeWindow::create(DARK_CLASS, owner, 255),
                ChromeWindow::create(LIGHT_CLASS, owner, 255),
                ChromeWindow::create(LIGHT_CLASS, owner, 255),
                ChromeWindow::create(LIGHT_CLASS, owner, 255),
                ChromeWindow::create(LIGHT_CLASS, owner, 255),
            ],
            guides: [
                ChromeWindow::create(LIGHT_CLASS, owner, GUIDE_LIGHT_ALPHA),
                ChromeWindow::create(DARK_CLASS, owner, GUIDE_DARK_ALPHA),
                ChromeWindow::create(LIGHT_CLASS, owner, GUIDE_LIGHT_ALPHA),
                ChromeWindow::create(DARK_CLASS, owner, GUIDE_DARK_ALPHA),
            ],
            badge: [badge],
            badge_data,
            badge_text: String::new(),
            badge_size: (0, 0),
            measure_dc,
            measure_dc_font,
            delay_label,
            padding: (scaled(8.0), scaled(6.0)),
            gap: scaled(6.0),
        }
    }

    unsafe fn show_badge(&mut self, bounds: Rect, delayed: bool) {
        // InvalidateRect on a null window would repaint the whole desktop.
        if self.badge[0].hwnd.is_null() {
            return;
        }
        let (left, top, right, bottom) = bounds;
        let mut text = format!("{} \u{d7} {}", right - left, bottom - top);
        if let Some(label) = self.delay_label.as_deref().filter(|_| delayed) {
            text.push_str("  \u{b7}  ");
            text.push_str(label);
        }
        if text != self.badge_text {
            let wide: Vec<u16> = text.encode_utf16().collect();
            let mut extent: SIZE = zeroed();
            GetTextExtentPoint32W(
                self.measure_dc,
                wide.as_ptr(),
                wide.len() as i32,
                &mut extent,
            );
            self.badge_size = (
                extent.cx + 2 * self.padding.0,
                extent.cy + 2 * self.padding.1,
            );
            *self.badge_data.text.borrow_mut() = wide;
            self.badge_text = text;
            InvalidateRect(self.badge[0].hwnd, null(), 1);
        }
        let rect = [self.layout.badge_rect(bounds, self.badge_size, self.gap)];
        place_windows(&mut self.badge, &rect);
        UpdateWindow(self.badge[0].hwnd);
    }

    /// Shows the frame and badge during a drag, and the guide lines before it starts.
    unsafe fn update(&mut self, selection: &Selection) {
        const HIDDEN: Rect = (0, 0, 0, 0);
        if selection.dragging {
            place_windows(&mut self.guides, &[HIDDEN; 4]);
            let bounds = selection.bounds();
            let frame = self.layout.frame_rects(bounds);
            place_windows(&mut self.frame, &frame);
            self.show_badge(bounds, selection.delayed);
        } else {
            place_windows(&mut self.frame, &[HIDDEN; 8]);
            place_windows(&mut self.badge, &[HIDDEN; 1]);
            let guides = if selection.cursor_inside {
                self.layout.guide_rects(selection.cursor)
            } else {
                [HIDDEN; 4]
            };
            place_windows(&mut self.guides, &guides);
        }
    }

    unsafe fn hide(&mut self) {
        let windows = self
            .frame
            .iter_mut()
            .chain(self.guides.iter_mut())
            .chain(self.badge.iter_mut());
        for window in windows {
            window.hide();
        }
    }

    unsafe fn destroy(&mut self) {
        let windows = self
            .frame
            .iter_mut()
            .chain(self.guides.iter_mut())
            .chain(self.badge.iter_mut());
        for window in windows {
            window.destroy();
        }
        SelectObject(self.measure_dc, self.measure_dc_font);
        DeleteDC(self.measure_dc);
        DeleteObject(self.badge_data.font as HGDIOBJ);
    }
}

/// Dispatches every pending message for the windows of this thread.
unsafe fn pump_messages() {
    let mut message: MSG = zeroed();
    while PeekMessageW(&mut message, null_mut(), 0, 0, PM_REMOVE) != 0 {
        TranslateMessage(&message);
        DispatchMessageW(&message);
    }
}

/// Raises the system timer resolution to 1 ms while alive. At the default 15.6 ms, the loop's 2 ms
/// sleep would make the selection visibly lag the cursor.
struct TimerResolution;

impl TimerResolution {
    fn raise() -> Self {
        unsafe { timeBeginPeriod(1) };
        Self
    }
}

impl Drop for TimerResolution {
    fn drop(&mut self) {
        unsafe { timeEndPeriod(1) };
    }
}

/// Destroys the input window, and with it the chrome it owns, however the selector exits. A
/// leftover selector window would keep swallowing every click on its monitor.
struct InputWindow(HWND);

impl Drop for InputWindow {
    fn drop(&mut self) {
        unsafe { DestroyWindow(self.0) };
    }
}

/// Clears [`AREA_SELECTOR_ACTIVE`] when the selector exits, including on early returns.
struct ActiveSelector;

impl Drop for ActiveSelector {
    fn drop(&mut self) {
        AREA_SELECTOR_ACTIVE.store(false, Ordering::SeqCst);
    }
}

fn frozen_pixels(image: &RgbaImage) -> FrozenPixels {
    // GDI expects BGRA.
    let mut bgra = image.as_raw().clone();
    for pixel in bgra.chunks_exact_mut(4) {
        pixel.swap(0, 2);
    }
    FrozenPixels {
        width: image.width() as i32,
        height: image.height() as i32,
        bgra,
    }
}

/// Runs the selector on the calling thread until the user selects an area or cancels. Returns the
/// area in screen coordinates and whether a delayed capture was requested.
unsafe fn run(
    geometry: ScreenGeometry,
    frozen: Option<&RgbaImage>,
    delay_seconds: f64,
) -> Result<(CaptureRegionRect, bool), String> {
    register_classes();
    let width = geometry.width as i32;
    let height = geometry.height as i32;
    let input_data = Box::new(InputWindowData {
        events: RefCell::new(Vec::new()),
        scale: Cell::new((1.0, 1.0)),
        frozen: frozen.map(frozen_pixels),
    });
    // In live mode the window has alpha 1, which is invisible but, unlike full transparency, still
    // receives clicks. In freeze mode it paints the grabbed frame and is opaque.
    let layered = if frozen.is_none() { WS_EX_LAYERED } else { 0 };
    let input = CreateWindowExW(
        WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | layered,
        INPUT_CLASS,
        null(),
        WS_POPUP,
        geometry.x,
        geometry.y,
        width,
        height,
        null_mut(),
        null_mut(),
        GetModuleHandleW(null()),
        null(),
    );
    if input.is_null() {
        return Err("Could not open native capture selector".to_string());
    }
    let input_window = InputWindow(input);
    SetWindowLongPtrW(
        input,
        GWLP_USERDATA,
        &*input_data as *const InputWindowData as isize,
    );
    if frozen.is_none() {
        SetLayeredWindowAttributes(input, 0, 1, LWA_ALPHA);
    }
    let mut chrome = Chrome::create(input, geometry, delay_seconds);
    ShowWindow(input, SW_SHOWNOACTIVATE);
    UpdateWindow(input);
    let mut client: RECT = zeroed();
    if GetClientRect(input, &mut client) != 0 {
        input_data.scale.set((
            f64::from(width) / f64::from((client.right - client.left).max(1)),
            f64::from(height) / f64::from((client.bottom - client.top).max(1)),
        ));
    }

    // Polling reads the physical buttons, so a swapped-buttons setting is applied here.
    let (primary_key, secondary_key) = if GetSystemMetrics(SM_SWAPBUTTON) != 0 {
        (VK_RBUTTON, VK_LBUTTON)
    } else {
        (VK_LBUTTON, VK_RBUTTON)
    };
    let mut primary = PolledKey::new(primary_key);
    let mut secondary = PolledKey::new(secondary_key);
    let mut escape = PolledKey::new(VK_ESCAPE);
    let mut selection = Selection::new(width, height);
    if !primary.down {
        selection.primary_seen_up();
    }
    // Set while a secondary press delivered to the input window has not been matched by its
    // release yet.
    let mut secondary_held_here = false;
    let mut raised_at = Instant::now();
    let timer = TimerResolution::raise();

    while selection.outcome.is_none() {
        pump_messages();
        let events = std::mem::take(&mut *input_data.events.borrow_mut());
        for event in events {
            match event {
                PointerEvent::Moved(x, y) => selection.pointer_moved(x, y),
                PointerEvent::PrimaryDown(x, y) => {
                    // A press message is always a new press.
                    selection.primary_seen_up();
                    selection.primary_pressed(x, y);
                }
                PointerEvent::PrimaryUp(x, y) => selection.primary_released(x, y),
                PointerEvent::SecondaryDown => {
                    secondary_held_here = true;
                    selection.secondary_pressed();
                }
                PointerEvent::SecondaryUp => secondary_held_here = false,
            }
        }

        let mut point: POINT = zeroed();
        let pointer =
            (GetCursorPos(&mut point) != 0).then_some((point.x - geometry.x, point.y - geometry.y));
        if let Some((x, y)) = pointer {
            selection.pointer_moved(x, y);
        }
        match (primary.poll(), pointer) {
            (Some(true), Some((x, y))) => selection.primary_pressed(x, y),
            (Some(false), Some((x, y))) => selection.primary_released(x, y),
            (Some(false), None) => {
                let (x, y) = selection.cursor;
                selection.primary_released(x, y);
            }
            _ => {}
        }
        if !primary.down {
            selection.primary_seen_up();
        }
        if secondary.poll() == Some(true) {
            selection.secondary_pressed();
        }
        if escape.poll() == Some(true) || AREA_SELECTOR_CANCEL.load(Ordering::SeqCst) {
            selection.cancel();
        }
        if selection.outcome.is_some() {
            break;
        }

        chrome.update(&selection);
        if raised_at.elapsed() >= Duration::from_millis(250) {
            // A game can put its own topmost window back above the selector. Raising the input
            // window also raises the chrome it owns.
            SetWindowPos(
                input,
                HWND_TOPMOST,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
            );
            raised_at = Instant::now();
        }
        std::thread::sleep(Duration::from_millis(2));
    }

    ReleaseCapture();
    chrome.hide();
    // A secondary press that reached the selector has to be released on it too, because the release
    // would open a context menu in the window underneath. The wait is bounded in case the release
    // never arrives.
    let release_deadline = Instant::now() + Duration::from_secs(2);
    while secondary_held_here && Instant::now() < release_deadline {
        pump_messages();
        let events = std::mem::take(&mut *input_data.events.borrow_mut());
        if events
            .iter()
            .any(|event| matches!(event, PointerEvent::SecondaryUp))
        {
            secondary_held_here = false;
        } else {
            std::thread::sleep(Duration::from_millis(2));
        }
    }
    drop(timer);
    ShowWindow(input, SW_HIDE);
    chrome.destroy();
    drop(input_window);
    // DWM needs a frame or two to take the selector off the screen. A grab taken sooner would
    // include the frame and badge.
    DwmFlush();
    DwmFlush();

    if selection.outcome != Some(Outcome::Selected) {
        return Err(AREA_CAPTURE_CANCELED.to_string());
    }
    let (left, top, right, bottom) = selection.bounds();
    Ok((
        CaptureRegionRect {
            x: geometry.x + left,
            y: geometry.y + top,
            width: (right - left).max(1) as u32,
            height: (bottom - top).max(1) as u32,
        },
        selection.delayed,
    ))
}

/// Opens the selector on the display under the cursor and waits for the result.
pub(super) fn select(
    cursor_x: Option<i32>,
    cursor_y: Option<i32>,
    delay_seconds: f64,
    freeze: bool,
) -> Result<NativeSelectionResult, String> {
    // Only one selector runs at a time. A second request, such as the hotkey pressed twice, returns
    // the cancel error so the frontend ignores it.
    if AREA_SELECTOR_ACTIVE.swap(true, Ordering::SeqCst) {
        return Err(AREA_CAPTURE_CANCELED.to_string());
    }
    let _active = ActiveSelector;
    AREA_SELECTOR_CANCEL.store(false, Ordering::SeqCst);

    let screen = screen_for_point(cursor_x, cursor_y)?;
    let geometry = ScreenGeometry::of(&screen);
    // Freeze mode grabs the display before any selector window exists. The picture is fixed from
    // then on, so the capture delay does not apply.
    let image = if freeze {
        Some(grab_screen(&screen)?)
    } else {
        None
    };
    let delay_seconds = if freeze { 0.0 } else { delay_seconds };
    let (rect, delayed) = unsafe { run(geometry, image.as_ref(), delay_seconds) }?;
    Ok(NativeSelectionResult {
        rect,
        delayed: delayed && !freeze,
        frozen: image.map(|image| FrozenFrame { image, geometry }),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn armed(width: i32, height: i32) -> Selection {
        let mut selection = Selection::new(width, height);
        selection.primary_seen_up();
        selection
    }

    #[test]
    fn press_drag_release_selects_the_dragged_rectangle() {
        let mut selection = armed(1920, 1080);
        selection.pointer_moved(300, 200);
        selection.primary_pressed(300, 200);
        assert!(selection.dragging);
        selection.pointer_moved(100, 500);
        assert_eq!(selection.bounds(), (100, 200, 300, 500));
        selection.primary_released(100, 500);
        assert!(selection.outcome == Some(Outcome::Selected));
        assert_eq!(selection.bounds(), (100, 200, 300, 500));
    }

    #[test]
    fn the_second_source_to_report_an_action_changes_nothing() {
        let mut selection = armed(1920, 1080);
        // The message arrives first, and polling reports the same press a few pixels later.
        selection.primary_pressed(300, 200);
        selection.primary_pressed(304, 203);
        assert_eq!(selection.start, (300, 200));
        selection.pointer_moved(500, 400);
        selection.primary_released(500, 400);
        selection.primary_released(900, 900);
        selection.secondary_pressed();
        selection.cancel();
        assert!(selection.outcome == Some(Outcome::Selected));
        assert_eq!(selection.bounds(), (300, 200, 500, 400));
        assert!(!selection.delayed);
    }

    #[test]
    fn a_button_held_when_the_selector_opens_starts_nothing() {
        let mut selection = Selection::new(1920, 1080);
        selection.primary_pressed(300, 200);
        assert!(!selection.dragging);
        // Its release does not end a drag either.
        selection.primary_released(300, 200);
        assert!(selection.outcome.is_none());
        selection.primary_seen_up();
        selection.primary_pressed(300, 200);
        assert!(selection.dragging);
    }

    #[test]
    fn a_slip_of_the_hand_cancels() {
        let mut selection = armed(1920, 1080);
        selection.primary_pressed(300, 200);
        selection.primary_released(307, 400);
        assert!(selection.outcome == Some(Outcome::Canceled));
    }

    #[test]
    fn secondary_button_cancels_or_arms_the_delay() {
        let mut idle = armed(1920, 1080);
        idle.secondary_pressed();
        assert!(idle.outcome == Some(Outcome::Canceled));

        let mut dragging = armed(1920, 1080);
        dragging.primary_pressed(10, 10);
        dragging.secondary_pressed();
        dragging.secondary_pressed();
        assert!(dragging.delayed && dragging.outcome.is_none());
        dragging.primary_released(200, 200);
        assert!(dragging.outcome == Some(Outcome::Selected) && dragging.delayed);
    }

    #[test]
    fn selection_is_clamped_and_reaches_the_monitor_edges() {
        let mut selection = armed(1920, 1080);
        // A press on another monitor is ignored.
        selection.primary_pressed(-5, 10);
        selection.primary_pressed(1920, 10);
        assert!(!selection.dragging);
        selection.primary_pressed(0, 0);
        // The cursor leaves the monitor during the drag.
        selection.primary_released(2500, 1079);
        assert_eq!(selection.bounds(), (0, 0, 1920, 1080));

        let mut selection = armed(1920, 1080);
        selection.primary_pressed(400, 400);
        selection.primary_released(-300, -20);
        assert_eq!(selection.bounds(), (0, 0, 400, 400));
    }

    #[test]
    fn chrome_stays_on_the_monitor() {
        // A monitor to the left of the primary one.
        let layout = ChromeLayout {
            origin: (-1920, 0),
            size: (1920, 1080),
        };
        let on_monitor = |(x, y, width, height): Rect| {
            x >= -1920 && y >= 0 && x + width <= 0 && y + height <= 1080
        };
        // Away from the edges, the dark ring is two pixels out and the light ring one pixel out.
        let rects = layout.frame_rects((100, 100, 300, 200));
        assert_eq!(rects[0], (-1920 + 98, 98, 204, 1));
        assert_eq!(rects[1], (-1920 + 98, 201, 204, 1));
        assert_eq!(rects[2], (-1920 + 98, 99, 1, 102));
        assert_eq!(rects[3], (-1920 + 301, 99, 1, 102));
        assert_eq!(rects[4], (-1920 + 99, 99, 202, 1));
        assert_eq!(rects[7], (-1920 + 300, 100, 1, 100));
        // A full-monitor selection keeps every strip inside the monitor.
        for rect in layout.frame_rects((0, 0, 1920, 1080)) {
            assert!(on_monitor(rect) && rect.2 > 0 && rect.3 > 0);
        }
        for cursor in [(0, 0), (700, 300), (1920, 1080)] {
            assert!(layout.guide_rects(cursor).into_iter().all(on_monitor));
        }

        // The badge sits under the corner, moves above the bottom edge when needed, and stays
        // within the monitor.
        assert_eq!(
            layout.badge_rect((100, 100, 300, 200), (90, 24), 6),
            (-1920 + 212, 208, 90, 24)
        );
        assert_eq!(
            layout.badge_rect((100, 100, 300, 1075), (90, 24), 6),
            (-1920 + 212, 1045, 90, 24)
        );
        assert!(on_monitor(layout.badge_rect((0, 0, 20, 1080), (90, 24), 6)));
        assert!(on_monitor(layout.badge_rect(
            (1800, 0, 1920, 30),
            (90, 24),
            6
        )));
    }

    // Manual check, run with `cargo test -- --ignored selector`. It opens the real selector on the
    // desktop for a few seconds without input, then inspects the screen to verify that the chrome
    // is drawn in the right place, that it is gone before a capture would be taken, and that freeze
    // mode shows the grabbed frame.
    #[test]
    #[ignore = "opens selector windows on the real desktop"]
    fn selector_windows_open_paint_and_close() {
        use crate::capture::screen_grab::duplicated_image;
        use crate::capture::{cancel_area_selection, first_screen};
        use windows_sys::Win32::UI::HiDpi::{
            SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
        };
        use windows_sys::Win32::UI::WindowsAndMessaging::{GetWindowRect, IsWindowVisible};
        // Ends the process after 30 seconds so a failure cannot leave the desktop covered.
        std::thread::spawn(|| {
            std::thread::sleep(Duration::from_secs(30));
            std::process::exit(3);
        });
        // The app gets this from its manifest, which a test binary does not have.
        unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };

        let is_colour = |pixel: [u8; 4], colour: COLORREF| {
            let wanted = [colour as u8, (colour >> 8) as u8, (colour >> 16) as u8];
            (0..3).all(|channel| pixel[channel].abs_diff(wanted[channel]) <= 8)
        };
        // The share of a coarse sample on which two grabs agree.
        let agreement = |a: &RgbaImage, b: &RgbaImage| {
            let (mut close, mut total) = (0_u32, 0_u32);
            for y in (0..a.height()).step_by(19) {
                for x in (0..a.width()).step_by(19) {
                    total += 1;
                    let (p, q) = (a.get_pixel(x, y), b.get_pixel(x, y));
                    if (0..3).all(|channel| p[channel].abs_diff(q[channel]) <= 16) {
                        close += 1;
                    }
                }
            }
            f64::from(close) / f64::from(total.max(1))
        };

        // The chrome alone, driven by a simulated drag from (40, 60) to (340, 260).
        let screen = first_screen().unwrap();
        let geometry = ScreenGeometry::of(&screen);
        unsafe {
            register_classes();
            let mut chrome = Chrome::create(null_mut(), geometry, 3.0);
            let mut selection = armed(geometry.width as i32, geometry.height as i32);
            selection.pointer_moved(40, 60);
            chrome.update(&selection);
            pump_messages();
            assert!(chrome
                .guides
                .iter()
                .all(|guide| IsWindowVisible(guide.hwnd) != 0));

            selection.primary_pressed(40, 60);
            selection.pointer_moved(340, 260);
            selection.secondary_pressed();
            chrome.update(&selection);
            for _ in 0..40 {
                pump_messages();
                std::thread::sleep(Duration::from_millis(5));
            }
            assert!(chrome
                .guides
                .iter()
                .all(|guide| IsWindowVisible(guide.hwnd) == 0));
            assert!(chrome
                .frame
                .iter()
                .all(|strip| IsWindowVisible(strip.hwnd) != 0));
            assert!(IsWindowVisible(chrome.badge[0].hwnd) != 0);
            assert_eq!(chrome.badge_text, "300 \u{d7} 200  \u{b7}  3s");
            let mut placed: RECT = zeroed();
            GetWindowRect(chrome.frame[0].hwnd, &mut placed);
            assert_eq!(
                (placed.left, placed.top, placed.right, placed.bottom),
                (
                    geometry.x + 38,
                    geometry.y + 58,
                    geometry.x + 342,
                    geometry.y + 59
                )
            );
            let (badge_x, badge_y, badge_width, badge_height) = chrome.badge[0].placed;
            println!(
                "badge: {badge_width}x{badge_height} \"{}\"",
                chrome.badge_text
            );
            assert!(badge_width > 40 && badge_height > 10);

            // The screen should show the dark ring two pixels outside the selection, the light ring
            // one pixel outside, the selection itself unchanged, and the badge.
            let badge_corner = (
                (badge_x - geometry.x + 2) as u32,
                (badge_y - geometry.y + 2) as u32,
            );
            let shown = duplicated_image(&screen).unwrap();
            let gdi = screen.capture().unwrap();
            for (name, image) in [("duplication", &shown), ("gdi", &gdi)] {
                println!(
                    "{name} sees: dark ring {:?}, light ring {:?}, inside {:?}, badge {:?}",
                    image.get_pixel(38, 58).0,
                    image.get_pixel(39, 59).0,
                    image.get_pixel(40, 60).0,
                    image.get_pixel(badge_corner.0, badge_corner.1).0,
                );
            }
            for (x, y) in [(38, 58), (200, 58), (38, 150), (341, 150), (200, 261)] {
                assert!(
                    is_colour(shown.get_pixel(x, y).0, CHROME_DARK),
                    "dark ring at {x},{y}"
                );
            }
            for (x, y) in [(39, 59), (200, 59), (39, 150), (340, 150), (200, 260)] {
                assert!(
                    is_colour(shown.get_pixel(x, y).0, CHROME_LIGHT),
                    "light ring at {x},{y}"
                );
            }
            assert!(is_colour(
                shown.get_pixel(badge_corner.0, badge_corner.1).0,
                CHROME_DARK
            ));
            // The badge has text, so some of its pixels are near-white.
            let badge_has_text = (0..badge_width as u32).any(|dx| {
                (0..badge_height as u32).any(|dy| {
                    let pixel = shown.get_pixel(
                        (badge_x - geometry.x) as u32 + dx,
                        (badge_y - geometry.y) as u32 + dy,
                    );
                    is_colour(pixel.0, CHROME_LIGHT)
                })
            });
            assert!(badge_has_text);

            // After hiding and flushing as the selector does, the chrome is gone from the next
            // grab.
            chrome.hide();
            DwmFlush();
            DwmFlush();
            let after = screen.capture().unwrap();
            let still_there = is_colour(after.get_pixel(38, 58).0, CHROME_DARK)
                && is_colour(after.get_pixel(39, 59).0, CHROME_LIGHT)
                && is_colour(after.get_pixel(200, 58).0, CHROME_DARK)
                && is_colour(after.get_pixel(200, 59).0, CHROME_LIGHT);
            assert!(
                !still_there,
                "the chrome was still on screen after the flush"
            );
            chrome.destroy();
        }

        // The whole selector, live and then frozen, closed from another thread. While it is open
        // the screen should still show the desktop, in live mode because the window is invisible
        // and in freeze mode because it shows the grabbed frame.
        for freeze in [false, true] {
            let before = duplicated_image(&screen).unwrap();
            let watcher = std::thread::spawn(|| {
                std::thread::sleep(Duration::from_millis(300));
                assert!(AREA_SELECTOR_ACTIVE.load(Ordering::SeqCst));
                let during = duplicated_image(&first_screen().unwrap());
                cancel_area_selection();
                during
            });
            let started = Instant::now();
            let result = select(None, None, 3.0, freeze);
            println!(
                "freeze {freeze}: selector closed after {:?}",
                started.elapsed()
            );
            assert_eq!(result.err().as_deref(), Some(AREA_CAPTURE_CANCELED));
            assert!(!AREA_SELECTOR_ACTIVE.load(Ordering::SeqCst));
            let during = watcher.join().unwrap().unwrap();
            let agreeing = agreement(&before, &during);
            println!("freeze {freeze}: screen agrees with the desktop on {agreeing:.4} of samples");
            assert!(agreeing > 0.9);
        }
    }
}
