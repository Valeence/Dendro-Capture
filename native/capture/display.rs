//! Monitor information for the picker, recorder and still capture paths.
//! XCap reports physical coordinates and physical sizes on Windows.
use image::RgbaImage;
use xcap::{Monitor, XCapResult};

#[derive(Debug, Clone, Copy)]
pub(crate) struct DisplayInfo {
    pub id: u32,
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub scale_factor: f32,
    pub is_primary: bool,
}

#[derive(Debug, Clone)]
pub(crate) struct Screen {
    monitor: Monitor,
    pub display_info: DisplayInfo,
}

impl Screen {
    fn new(monitor: Monitor) -> XCapResult<Self> {
        let display_info = DisplayInfo {
            id: monitor.id()?,
            x: monitor.x()?,
            y: monitor.y()?,
            width: monitor.width()?,
            height: monitor.height()?,
            scale_factor: monitor.scale_factor()?,
            is_primary: monitor.is_primary()?,
        };
        Ok(Self {
            monitor,
            display_info,
        })
    }

    pub(crate) fn all() -> XCapResult<Vec<Self>> {
        Monitor::all()?.into_iter().map(Self::new).collect()
    }

    pub(super) fn from_point(x: i32, y: i32) -> XCapResult<Self> {
        Self::new(Monitor::from_point(x, y)?)
    }

    pub(crate) fn capture(&self) -> Result<RgbaImage, String> {
        let frame = self.monitor.capture_image().map_err(crate::util::err)?;
        let (width, height) = frame.dimensions();
        if width == 0 || height == 0 {
            return Err("The display has no usable image".to_string());
        }
        // Move the RGBA buffer between the two image crate versions without copying.
        RgbaImage::from_raw(width, height, frame.into_raw())
            .ok_or_else(|| "Unexpected display buffer size".to_string())
    }
}
