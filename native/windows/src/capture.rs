//! Window and screen capture.
//!
//! Windows are captured with PrintWindow(PW_RENDERFULLCONTENT), which renders the
//! window itself, so overlapping windows never leak into the image. If that yields a
//! blank frame (some GPU-composited apps), the visible screen area is copied instead.

use std::io::Cursor;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use base64::Engine;
use image::codecs::jpeg::JpegEncoder;
use image::imageops::FilterType;
use image::{ImageFormat, RgbImage};
use serde::Deserialize;
use serde_json::{Value, json};
use windows::Win32::Foundation::{HWND, RECT};
use windows::Win32::Graphics::Gdi::{
    BI_RGB, BITMAPINFO, BITMAPINFOHEADER, BitBlt, CAPTUREBLT, CreateCompatibleBitmap, CreateCompatibleDC,
    DIB_RGB_COLORS, DeleteDC, DeleteObject, GetDC, GetDIBits, HBITMAP, HDC, HGDIOBJ, MONITOR_DEFAULTTONEAREST,
    MonitorFromWindow, ReleaseDC, SRCCOPY, SelectObject,
};
use windows::Win32::Storage::Xps::{PRINT_WINDOW_FLAGS, PrintWindow};
use windows::Win32::UI::HiDpi::{GetDpiForMonitor, GetDpiForWindow, MDT_EFFECTIVE_DPI};
use windows::Win32::UI::WindowsAndMessaging::{
    GetSystemMetrics, GetWindowRect, IsIconic, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN,
    SM_YVIRTUALSCREEN,
};

use crate::rpc::{RpcError, parse};
use crate::windows_enum::{Rect, ensure_window, frame_rect};

const PW_RENDERFULLCONTENT: u32 = 2;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ScreenshotParams {
    #[serde(default)]
    hwnd: Option<i64>,
    /// Longest edge of the returned image, in pixels. The image is never upscaled.
    #[serde(default = "default_max_edge")]
    max_edge: u32,
    #[serde(default = "default_format")]
    format: String,
    #[serde(default = "default_quality")]
    quality: u8,
    #[serde(default)]
    region: Option<Rect>,
}

fn default_max_edge() -> u32 {
    1366
}
fn default_format() -> String {
    "jpeg".into()
}
fn default_quality() -> u8 {
    80
}

struct Bgra {
    width: i32,
    height: i32,
    pixels: Vec<u8>,
}

struct ScreenDc(HDC);

impl Drop for ScreenDc {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            unsafe {
                ReleaseDC(None, self.0);
            }
        }
    }
}

struct MemoryDc(HDC);

impl Drop for MemoryDc {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            unsafe {
                let _ = DeleteDC(self.0);
            }
        }
    }
}

struct OwnedBitmap(HBITMAP);

impl Drop for OwnedBitmap {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            unsafe {
                let _ = DeleteObject(HGDIOBJ(self.0.0));
            }
        }
    }
}

struct SelectedObject {
    dc: HDC,
    previous: HGDIOBJ,
    active: bool,
}

impl SelectedObject {
    fn restore(&mut self) {
        if self.active {
            unsafe {
                SelectObject(self.dc, self.previous);
            }
            self.active = false;
        }
    }
}

impl Drop for SelectedObject {
    fn drop(&mut self) {
        self.restore();
    }
}

pub(crate) fn checked_buffer_size(width: i32, height: i32, channels: usize) -> Result<usize, RpcError> {
    if width <= 0 || height <= 0 {
        return Err(RpcError::new("capture_failed", "The capture area is empty."));
    }
    let w = usize::try_from(width).map_err(|_| RpcError::new("capture_failed", "Invalid capture width."))?;
    let h = usize::try_from(height).map_err(|_| RpcError::new("capture_failed", "Invalid capture height."))?;
    w.checked_mul(h)
        .and_then(|pixels| pixels.checked_mul(channels))
        .ok_or_else(|| RpcError::new("capture_failed", "Capture dimensions overflow buffer size."))
}

pub(crate) fn intersect_rect(a: Rect, b: Rect) -> Option<Rect> {
    let x1 = a.x.max(b.x);
    let y1 = a.y.max(b.y);
    let x2 = a.x.saturating_add(a.width).min(b.x.saturating_add(b.width));
    let y2 = a.y.saturating_add(a.height).min(b.y.saturating_add(b.height));
    let width = x2.saturating_sub(x1);
    let height = y2.saturating_sub(y1);
    (width > 0 && height > 0).then_some(Rect { x: x1, y: y1, width, height })
}

fn crop_pixels(image: &Bgra, dx: i32, dy: i32, width: i32, height: i32) -> Result<Bgra, RpcError> {
    let byte_len = checked_buffer_size(width, height, 4)?;
    let row_bytes = (width as usize)
        .checked_mul(4)
        .ok_or_else(|| RpcError::new("capture_failed", "Capture row size overflow."))?;
    let mut pixels = Vec::with_capacity(byte_len);
    for row in dy..dy + height {
        let start = ((row as usize) * (image.width as usize) + (dx as usize))
            .checked_mul(4)
            .ok_or_else(|| RpcError::new("capture_failed", "Capture offset overflow."))?;
        let end = start
            .checked_add(row_bytes)
            .ok_or_else(|| RpcError::new("capture_failed", "Capture slice overflow."))?;
        if end > image.pixels.len() {
            return Err(RpcError::new("capture_failed", "Crop bounds exceed captured image buffer."));
        }
        pixels.extend_from_slice(&image.pixels[start..end]);
    }
    Ok(Bgra { width, height, pixels })
}

fn crop_bgra_to_region(image: &Bgra, origin: Rect, region: Rect) -> Result<(Bgra, Rect), RpcError> {
    if region.width <= 0 || region.height <= 0 {
        return Err(RpcError::new("bad_params", "region width and height must be positive."));
    }
    if origin.width <= 0 || origin.height <= 0 || image.width <= 0 || image.height <= 0 {
        return Err(RpcError::new("capture_failed", "The capture area is empty."));
    }
    let clipped = intersect_rect(origin, region)
        .ok_or_else(|| RpcError::new("bad_params", "Requested region does not intersect the captured area."))?;
    let scale_x = image.width as f64 / origin.width as f64;
    let scale_y = image.height as f64 / origin.height as f64;
    let dx = (((clipped.x - origin.x) as f64) * scale_x).floor() as i32;
    let dy = (((clipped.y - origin.y) as f64) * scale_y).floor() as i32;
    let dx = dx.clamp(0, image.width - 1);
    let dy = dy.clamp(0, image.height - 1);
    let width = (((clipped.width as f64) * scale_x).round() as i32).clamp(1, image.width - dx);
    let height = (((clipped.height as f64) * scale_y).round() as i32).clamp(1, image.height - dy);
    let cropped = crop_pixels(image, dx, dy, width, height)?;
    Ok((cropped, clipped))
}

/// Copy an unselected bitmap out as top-down BGRA.
unsafe fn read_bitmap(dc: HDC, bitmap: HBITMAP, width: i32, height: i32) -> Result<Bgra, RpcError> {
    let byte_len = checked_buffer_size(width, height, 4)?;
    let mut info = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: width,
            biHeight: -height,
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        },
        ..Default::default()
    };
    let mut pixels = vec![0u8; byte_len];
    let lines = unsafe {
        GetDIBits(dc, bitmap, 0, height as u32, Some(pixels.as_mut_ptr() as *mut _), &mut info, DIB_RGB_COLORS)
    };
    if lines == 0 {
        return Err(RpcError::new("capture_failed", "Could not read the captured bitmap."));
    }
    Ok(Bgra { width, height, pixels })
}

/// Run `draw` against a fresh memory bitmap of the given size and return its pixels.
fn with_bitmap(width: i32, height: i32, draw: impl FnOnce(HDC, HDC) -> bool) -> Result<Bgra, RpcError> {
    let _ = checked_buffer_size(width, height, 4)?;
    unsafe {
        let screen = ScreenDc(GetDC(None));
        if screen.0.is_invalid() {
            return Err(RpcError::new("capture_failed", "Could not acquire the screen device context."));
        }
        let memory = MemoryDc(CreateCompatibleDC(Some(screen.0)));
        if memory.0.is_invalid() {
            return Err(RpcError::new("capture_failed", "Could not create a compatible memory device context."));
        }
        let bitmap = OwnedBitmap(CreateCompatibleBitmap(screen.0, width, height));
        if bitmap.0.is_invalid() {
            return Err(RpcError::new("capture_failed", "Could not allocate a compatible capture bitmap."));
        }
        let previous = SelectObject(memory.0, HGDIOBJ(bitmap.0.0));
        if previous.is_invalid() || previous.0 as isize == -1 {
            return Err(RpcError::new("capture_failed", "Could not select the capture bitmap into memory DC."));
        }
        let mut selected = SelectedObject { dc: memory.0, previous, active: true };
        let drawn = draw(memory.0, screen.0);
        // Win32 requires the bitmap to be unselected from its DC before calling GetDIBits.
        selected.restore();
        if !drawn {
            return Err(RpcError::new("capture_failed", "Windows could not render the window."));
        }
        read_bitmap(memory.0, bitmap.0, width, height)
    }
}

fn is_blank(image: &Bgra) -> bool {
    // Sample a grid; a fully black or fully transparent frame means nothing was rendered.
    let step = ((image.pixels.len() / 4) / 2048).max(1);
    image.pixels.chunks_exact(4).step_by(step).all(|px| px[0] == 0 && px[1] == 0 && px[2] == 0)
}

fn capture_screen_area(rect: Rect) -> Result<Bgra, RpcError> {
    with_bitmap(rect.width, rect.height, |memory, screen| unsafe {
        BitBlt(memory, 0, 0, rect.width, rect.height, Some(screen), rect.x, rect.y, SRCCOPY | CAPTUREBLT).is_ok()
    })
}

fn capture_window(hwnd: HWND) -> Result<(Bgra, Rect, &'static str, Option<&'static str>), RpcError> {
    if unsafe { IsIconic(hwnd) }.as_bool() {
        return Err(RpcError::new("window_minimized", "The window is minimized. Activate it before capturing."));
    }
    let mut outer = RECT::default();
    unsafe { GetWindowRect(hwnd, &mut outer)? };
    let outer: Rect = outer.into();
    let frame = frame_rect(hwnd);
    // A window that is not per-monitor DPI aware renders itself at its own (smaller)
    // DPI; Windows stretches it on screen. PrintWindow returns the unstretched pixels,
    // so measure the crop in the window's own scale.
    let ratio = render_ratio(hwnd);
    let scaled = |value: i32| (value as f64 * ratio).round() as i32;
    let full = with_bitmap(outer.width, outer.height, |memory, _| unsafe {
        PrintWindow(hwnd, memory, PRINT_WINDOW_FLAGS(PW_RENDERFULLCONTENT)).as_bool()
    });
    let fallback_reason = match full {
        Ok(full) => {
            if !is_blank(&full) {
                // Crop the invisible resize borders so pixels map onto the visible frame.
                let dx = scaled(frame.x - outer.x).clamp(0, full.width - 1);
                let dy = scaled(frame.y - outer.y).clamp(0, full.height - 1);
                let width = scaled(frame.width).clamp(1, full.width - dx);
                let height = scaled(frame.height).clamp(1, full.height - dy);
                let cropped = crop_pixels(&full, dx, dy, width, height)?;
                return Ok((cropped, frame, "window", None));
            }
            "blank_frame"
        }
        Err(_) => "print_window_failed",
    };
    Ok((capture_screen_area(frame)?, frame, "screen", Some(fallback_reason)))
}

/// Window DPI over monitor DPI: 1.0 for DPI-aware windows, below 1.0 for windows that
/// Windows bitmap-stretches.
fn render_ratio(hwnd: HWND) -> f64 {
    unsafe {
        let window_dpi = GetDpiForWindow(hwnd);
        let monitor = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
        let (mut dpi_x, mut dpi_y) = (0u32, 0u32);
        if window_dpi == 0 || GetDpiForMonitor(monitor, MDT_EFFECTIVE_DPI, &mut dpi_x, &mut dpi_y).is_err() || dpi_x == 0
        {
            return 1.0;
        }
        (window_dpi as f64 / dpi_x as f64).min(1.0)
    }
}

fn encode(
    image: Bgra,
    max_edge: u32,
    format: &str,
    quality: u8,
) -> Result<(String, u32, u32, &'static str, usize), RpcError> {
    let rgb_len = checked_buffer_size(image.width, image.height, 3)?;
    let width = image.width as u32;
    let height = image.height as u32;
    let mut rgb_buf = vec![0u8; rgb_len];
    for (dst, src) in rgb_buf.chunks_exact_mut(3).zip(image.pixels.chunks_exact(4)) {
        dst[0] = src[2];
        dst[1] = src[1];
        dst[2] = src[0];
    }
    let mut rgb = RgbImage::from_raw(width, height, rgb_buf)
        .ok_or_else(|| RpcError::new("encode_failed", "Captured buffer size mismatch."))?;
    let longest = rgb.width().max(rgb.height());
    if longest > max_edge && max_edge > 0 {
        let scale = max_edge as f64 / longest as f64;
        let width = ((rgb.width() as f64 * scale).round() as u32).max(1);
        let height = ((rgb.height() as f64 * scale).round() as u32).max(1);
        rgb = image::imageops::resize(&rgb, width, height, FilterType::Triangle);
    }
    let mut bytes = Vec::with_capacity(64 * 1024);
    let mime = match format {
        "png" => {
            rgb.write_to(&mut Cursor::new(&mut bytes), ImageFormat::Png)
                .map_err(|error| RpcError::new("encode_failed", error.to_string()))?;
            "image/png"
        }
        _ => {
            JpegEncoder::new_with_quality(&mut bytes, quality.clamp(30, 95))
                .encode_image(&rgb)
                .map_err(|error| RpcError::new("encode_failed", error.to_string()))?;
            "image/jpeg"
        }
    };
    let byte_len = bytes.len();
    Ok((base64::engine::general_purpose::STANDARD.encode(&bytes), rgb.width(), rgb.height(), mime, byte_len))
}

fn epoch_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64
}

pub fn screenshot(params: Value) -> Result<Value, RpcError> {
    let params: ScreenshotParams = parse(params)?;
    let capture_started = Instant::now();
    let (image, origin, source, fallback_reason) = match params.hwnd {
        Some(hwnd) => {
            let (image, frame, source, fallback_reason) = capture_window(ensure_window(hwnd)?)?;
            match params.region {
                Some(region) => {
                    let (cropped, clipped) = crop_bgra_to_region(&image, frame, region)?;
                    (cropped, clipped, source, fallback_reason)
                }
                None => (image, frame, source, fallback_reason),
            }
        }
        None => {
            let virtual_screen = unsafe {
                Rect {
                    x: GetSystemMetrics(SM_XVIRTUALSCREEN),
                    y: GetSystemMetrics(SM_YVIRTUALSCREEN),
                    width: GetSystemMetrics(SM_CXVIRTUALSCREEN),
                    height: GetSystemMetrics(SM_CYVIRTUALSCREEN),
                }
            };
            let rect = match params.region {
                Some(region) => {
                    if region.width <= 0 || region.height <= 0 {
                        return Err(RpcError::new("bad_params", "region width and height must be positive."));
                    }
                    intersect_rect(virtual_screen, region).ok_or_else(|| {
                        RpcError::new("bad_params", "Requested region does not intersect the virtual screen.")
                    })?
                }
                None => virtual_screen,
            };
            (capture_screen_area(rect)?, rect, "screen", None)
        }
    };
    let capture_ms = capture_started.elapsed().as_millis() as u64;
    let captured_at_ms = epoch_ms();
    let encode_started = Instant::now();
    let (data, width, height, mime, bytes) = encode(image, params.max_edge, &params.format, params.quality)?;
    let encode_ms = encode_started.elapsed().as_millis() as u64;

    let mut result = json!({
        "data": data,
        "mimeType": mime,
        "width": width,
        "height": height,
        // Screen pixels per image pixel: screen = origin + image * scale.
        "scale": origin.width as f64 / width as f64,
        "origin": origin,
        "source": source,
        "capturedAtMs": captured_at_ms,
        "captureMs": capture_ms,
        "encodeMs": encode_ms,
        "bytes": bytes,
    });
    if let Some(reason) = fallback_reason {
        result["fallbackReason"] = json!(reason);
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checked_buffer_size_handles_valid_empty_and_overflow() {
        assert_eq!(checked_buffer_size(1920, 1080, 4).unwrap(), 1920 * 1080 * 4);
        assert_eq!(checked_buffer_size(100, 50, 3).unwrap(), 15_000);
        assert!(checked_buffer_size(0, 100, 4).is_err());
        assert!(checked_buffer_size(-10, 100, 4).is_err());
        assert!(checked_buffer_size(i32::MAX, i32::MAX, usize::MAX).is_err());
    }

    #[test]
    fn intersect_rect_handles_overlap_disjoint_and_negative_monitors() {
        let screen = Rect { x: -1920, y: 0, width: 3840, height: 1080 };
        let region = Rect { x: -2000, y: 100, width: 500, height: 200 };
        assert_eq!(intersect_rect(screen, region), Some(Rect { x: -1920, y: 100, width: 420, height: 200 }));

        let disjoint = Rect { x: 5000, y: 0, width: 100, height: 100 };
        assert_eq!(intersect_rect(screen, disjoint), None);
    }

    #[test]
    fn crop_bgra_to_region_preserves_pixels_and_dpi_scaling() {
        // 4x4 image where pixel (x, y) has B=x, G=y, R=x+y, A=255
        let mut pixels = Vec::with_capacity(4 * 4 * 4);
        for y in 0..4u8 {
            for x in 0..4u8 {
                pixels.extend_from_slice(&[x, y, x + y, 255]);
            }
        }
        let img = Bgra { width: 4, height: 4, pixels };
        // Window frame is 8x8 screen pixels (2x DPI stretched from 4x4 image) at (100, 200).
        let origin = Rect { x: 100, y: 200, width: 8, height: 8 };
        let region = Rect { x: 102, y: 204, width: 4, height: 4 };
        let (cropped, clipped) = crop_bgra_to_region(&img, origin, region).unwrap();
        assert_eq!(clipped, region);
        assert_eq!(cropped.width, 2);
        assert_eq!(cropped.height, 2);
        // Screen (102, 204) maps to image pixel (1, 2).
        assert_eq!(&cropped.pixels[0..4], &[1, 2, 3, 255]);
        assert_eq!(&cropped.pixels[4..8], &[2, 2, 4, 255]);
        assert_eq!(&cropped.pixels[8..12], &[1, 3, 4, 255]);
        assert_eq!(&cropped.pixels[12..16], &[2, 3, 5, 255]);

        // Invalid dimensions rejected with bad_params
        let bad = crop_bgra_to_region(&img, origin, Rect { x: 100, y: 200, width: 0, height: 4 }).err().unwrap();
        assert_eq!(bad.code, "bad_params");
    }
}
