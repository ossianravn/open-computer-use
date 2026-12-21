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

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
struct ScreenshotAnnotation {
    index: u32,
    rect: Rect,
    #[serde(default)]
    role: Option<String>,
}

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
    #[serde(default)]
    annotations: Vec<ScreenshotAnnotation>,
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

const WHITE: [u8; 3] = [255, 255, 255];
const DIGIT_SCALE: i32 = 2;
const DIGIT_WIDTH: i32 = 5 * DIGIT_SCALE;
const DIGIT_HEIGHT: i32 = 7 * DIGIT_SCALE;
const DIGIT_SPACING: i32 = 2;
const BADGE_PADDING: i32 = 4;
const BADGE_BORDER: i32 = 1;

/// 5x7 bitmap font for ASCII digits '0'..='9' (bit 4 is leftmost pixel, bit 0 is rightmost).
const DIGIT_GLYPHS: [[u8; 7]; 10] = [
    // 0
    [0b01110, 0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b01110],
    // 1
    [0b00100, 0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110],
    // 2
    [0b01110, 0b10001, 0b00001, 0b00110, 0b01000, 0b10000, 0b11111],
    // 3
    [0b01110, 0b10001, 0b00001, 0b00110, 0b00001, 0b10001, 0b01110],
    // 4
    [0b00010, 0b00110, 0b01010, 0b10010, 0b11111, 0b00010, 0b00010],
    // 5
    [0b11111, 0b10000, 0b11110, 0b00001, 0b00001, 0b10001, 0b01110],
    // 6
    [0b01110, 0b10000, 0b10000, 0b11110, 0b10001, 0b10001, 0b01110],
    // 7
    [0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b01000, 0b01000],
    // 8
    [0b01110, 0b10001, 0b10001, 0b01110, 0b10001, 0b10001, 0b01110],
    // 9
    [0b01110, 0b10001, 0b10001, 0b01111, 0b00001, 0b00001, 0b01110],
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct BadgeRect {
    x0: i32,
    y0: i32,
    x1: i32,
    y1: i32,
}

impl BadgeRect {
    fn new(x: i32, y: i32, width: i32, height: i32) -> Self {
        Self { x0: x, y0: y, x1: x + width, y1: y + height }
    }

    fn overlaps(self, other: Self) -> bool {
        self.x0 < other.x1 && self.x1 > other.x0 && self.y0 < other.y1 && self.y1 > other.y0
    }
}

fn annotation_color(role: Option<&str>) -> [u8; 3] {
    match role.unwrap_or_default().to_ascii_lowercase().as_str() {
        "button" | "hyperlink" | "splitbutton" => [217, 56, 58],
        "edit" | "combobox" | "document" => [29, 111, 214],
        "checkbox" | "radiobutton" | "tabitem" | "slider" | "spinner" => [26, 143, 78],
        _ => [217, 119, 6],
    }
}

fn fill_rect(rgb: &mut RgbImage, x0: i32, y0: i32, x1: i32, y1: i32, color: [u8; 3]) {
    let img_w = rgb.width() as i32;
    let img_h = rgb.height() as i32;
    let min_x = x0.clamp(0, img_w);
    let min_y = y0.clamp(0, img_h);
    let max_x = x1.clamp(0, img_w);
    let max_y = y1.clamp(0, img_h);
    if min_x >= max_x || min_y >= max_y {
        return;
    }
    let pixel = image::Rgb(color);
    for y in min_y..max_y {
        for x in min_x..max_x {
            rgb.put_pixel(x as u32, y as u32, pixel);
        }
    }
}

fn stroke_rect(rgb: &mut RgbImage, x0: i32, y0: i32, x1: i32, y1: i32, thickness: i32, color: [u8; 3]) {
    let t = thickness.max(1);
    fill_rect(rgb, x0, y0, x1, (y0 + t).min(y1), color);
    fill_rect(rgb, x0, (y1 - t).max(y0), x1, y1, color);
    fill_rect(rgb, x0, y0, (x0 + t).min(x1), y1, color);
    fill_rect(rgb, (x1 - t).max(x0), y0, x1, y1, color);
}

fn badge_dimensions(label: &str) -> (i32, i32) {
    let count = label.len().max(1) as i32;
    let text_w = count * DIGIT_WIDTH + (count - 1) * DIGIT_SPACING;
    let width = text_w + (BADGE_PADDING + BADGE_BORDER) * 2;
    let height = DIGIT_HEIGHT + (BADGE_PADDING + BADGE_BORDER) * 2;
    (width, height)
}

fn place_badge(
    el_x0: i32,
    el_y0: i32,
    el_x1: i32,
    el_y1: i32,
    bw: i32,
    bh: i32,
    img_w: i32,
    img_h: i32,
    placed: &[BadgeRect],
) -> BadgeRect {
    let clamp = |x: i32, y: i32| {
        let cx = x.clamp(0, (img_w - bw).max(0));
        let cy = y.clamp(0, (img_h - bh).max(0));
        BadgeRect::new(cx, cy, bw, bh)
    };
    let is_free = |cand: BadgeRect| placed.iter().all(|prev| !cand.overlaps(*prev));

    // 1. Preferred: top-left of the element box.
    let default = clamp(el_x0, el_y0);
    if is_free(default) {
        return default;
    }

    // 2. Shift right across the top of the element box while staying inside it.
    let mut x = default.x0;
    while let Some(blocker) = placed.iter().find(|prev| clamp(x, default.y0).overlaps(**prev)) {
        let next_x = blocker.x1 + 2;
        if next_x <= x || next_x + bw > el_x1 {
            break;
        }
        x = next_x;
        let cand = clamp(x, default.y0);
        if is_free(cand) {
            return cand;
        }
    }

    // 3. Shift down along the left side of the element box while staying inside it.
    let mut y = default.y0;
    while let Some(blocker) = placed.iter().find(|prev| clamp(default.x0, y).overlaps(**prev)) {
        let next_y = blocker.y1 + 2;
        if next_y <= y || next_y + bh > el_y1 {
            break;
        }
        y = next_y;
        let cand = clamp(default.x0, y);
        if is_free(cand) {
            return cand;
        }
    }

    // 4. Other corners inside the element box.
    for (cx, cy) in [(el_x1 - bw, el_y0), (el_x0, el_y1 - bh), (el_x1 - bw, el_y1 - bh)] {
        if cx >= el_x0 && cy >= el_y0 && cx + bw <= el_x1 && cy + bh <= el_y1 {
            let cand = clamp(cx, cy);
            if is_free(cand) {
                return cand;
            }
        }
    }

    // 5. Compact-control fallback: nudge just past the blocking badge or around the element.
    if let Some(blocker) = placed.iter().find(|prev| default.overlaps(**prev)) {
        for (cx, cy) in [(blocker.x1 + 2, default.y0), (default.x0, blocker.y1 + 2)] {
            let cand = clamp(cx, cy);
            if is_free(cand) {
                return cand;
            }
        }
    }
    let step_x = bw + 2;
    let step_y = bh + 2;
    for (cx, cy) in [
        (el_x0 + step_x, el_y0),
        (el_x0, el_y0 + step_y),
        (el_x0, el_y0 - step_y),
        (el_x0 - step_x, el_y0),
        (el_x0 + step_x, el_y0 + step_y),
    ] {
        let cand = clamp(cx, cy);
        if is_free(cand) {
            return cand;
        }
    }

    default
}

fn draw_badge(rgb: &mut RgbImage, rect: BadgeRect, color: [u8; 3], label: &str) {
    // 1 px white outer pill border (1 px corner notch for crisp rounded silhouette).
    fill_rect(rgb, rect.x0 + 1, rect.y0, rect.x1 - 1, rect.y1, WHITE);
    fill_rect(rgb, rect.x0, rect.y0 + 1, rect.x1, rect.y1 - 1, WHITE);
    // Solid role-colored interior.
    fill_rect(rgb, rect.x0 + BADGE_BORDER, rect.y0 + BADGE_BORDER, rect.x1 - BADGE_BORDER, rect.y1 - BADGE_BORDER, color);

    // Crisp white 5x7 bitmap digits at 2x scale.
    let text_x = rect.x0 + BADGE_BORDER + BADGE_PADDING;
    let text_y = rect.y0 + BADGE_BORDER + BADGE_PADDING;
    for (idx, byte) in label.bytes().enumerate() {
        if !byte.is_ascii_digit() {
            continue;
        }
        let glyph = DIGIT_GLYPHS[(byte - b'0') as usize];
        let gx = text_x + (idx as i32) * (DIGIT_WIDTH + DIGIT_SPACING);
        for (row, &bits) in glyph.iter().enumerate() {
            let py = text_y + (row as i32) * DIGIT_SCALE;
            for col in 0..5 {
                if (bits & (1 << (4 - col))) != 0 {
                    let px = gx + col * DIGIT_SCALE;
                    fill_rect(rgb, px, py, px + DIGIT_SCALE, py + DIGIT_SCALE, WHITE);
                }
            }
        }
    }
}

fn render_annotations(rgb: &mut RgbImage, origin: Rect, annotations: &[ScreenshotAnnotation]) -> usize {
    let img_w = rgb.width() as i32;
    let img_h = rgb.height() as i32;
    if img_w <= 0 || img_h <= 0 || origin.width <= 0 || origin.height <= 0 || annotations.is_empty() {
        return 0;
    }

    let scale_x = rgb.width() as f64 / origin.width as f64;
    let scale_y = rgb.height() as f64 / origin.height as f64;

    struct PreparedAnnotation {
        label: String,
        color: [u8; 3],
        x0: i32,
        y0: i32,
        x1: i32,
        y1: i32,
    }

    let mut prepared = Vec::with_capacity(annotations.len());
    for annotation in annotations {
        if annotation.rect.width <= 0 || annotation.rect.height <= 0 {
            continue;
        }
        let Some(clipped) = intersect_rect(origin, annotation.rect) else {
            continue;
        };
        let rel_x = i64::from(clipped.x) - i64::from(origin.x);
        let rel_y = i64::from(clipped.y) - i64::from(origin.y);
        let x0 = (((rel_x as f64) * scale_x).floor() as i32).clamp(0, img_w - 1);
        let y0 = (((rel_y as f64) * scale_y).floor() as i32).clamp(0, img_h - 1);
        let x1 = ((((rel_x + i64::from(clipped.width)) as f64) * scale_x).ceil() as i32).clamp(x0 + 1, img_w);
        let y1 = ((((rel_y + i64::from(clipped.height)) as f64) * scale_y).ceil() as i32).clamp(y0 + 1, img_h);

        prepared.push(PreparedAnnotation {
            label: annotation.index.to_string(),
            color: annotation_color(annotation.role.as_deref()),
            x0,
            y0,
            x1,
            y1,
        });
    }

    // Pass 1: draw 2 px element outlines first so outlines never slice through badge digits.
    for item in &prepared {
        stroke_rect(rgb, item.x0, item.y0, item.x1, item.y1, 2, item.color);
    }

    // Pass 2: place and draw numbered pill badges with overlap avoidance.
    let mut placed_badges = Vec::with_capacity(prepared.len());
    for item in &prepared {
        let (bw, bh) = badge_dimensions(&item.label);
        let badge_rect = place_badge(item.x0, item.y0, item.x1, item.y1, bw, bh, img_w, img_h, &placed_badges);
        draw_badge(rgb, badge_rect, item.color, &item.label);
        placed_badges.push(badge_rect);
    }

    prepared.len()
}

struct EncodedScreenshot {
    data: String,
    width: u32,
    height: u32,
    mime: &'static str,
    bytes: usize,
    annotated_count: usize,
}

fn encode(
    image: Bgra,
    origin: Rect,
    max_edge: u32,
    format: &str,
    quality: u8,
    annotations: &[ScreenshotAnnotation],
) -> Result<EncodedScreenshot, RpcError> {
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
    let annotated_count = if annotations.is_empty() { 0 } else { render_annotations(&mut rgb, origin, annotations) };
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
    Ok(EncodedScreenshot {
        data: base64::engine::general_purpose::STANDARD.encode(&bytes),
        width: rgb.width(),
        height: rgb.height(),
        mime,
        bytes: byte_len,
        annotated_count,
    })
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
    let encoded = encode(image, origin, params.max_edge, &params.format, params.quality, &params.annotations)?;
    let encode_ms = encode_started.elapsed().as_millis() as u64;

    let mut result = json!({
        "data": encoded.data,
        "mimeType": encoded.mime,
        "width": encoded.width,
        "height": encoded.height,
        // Screen pixels per image pixel: screen = origin + image * scale.
        "scale": origin.width as f64 / encoded.width as f64,
        "origin": origin,
        "source": source,
        "capturedAtMs": captured_at_ms,
        "captureMs": capture_ms,
        "encodeMs": encode_ms,
        "bytes": encoded.bytes,
    });
    if let Some(reason) = fallback_reason {
        result["fallbackReason"] = json!(reason);
    }
    if encoded.annotated_count > 0 {
        result["annotatedCount"] = json!(encoded.annotated_count);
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

    #[test]
    fn render_annotations_draws_outline_and_badge_pixels_by_role() {
        let mut rgb = RgbImage::from_pixel(200, 120, image::Rgb([16, 16, 16]));
        // Origin is 400x240 at (100, 50) -> 0.5x scale into 200x120 image.
        let origin = Rect { x: 100, y: 50, width: 400, height: 240 };
        let annotations = vec![
            ScreenshotAnnotation {
                index: 7,
                rect: Rect { x: 140, y: 90, width: 160, height: 80 }, // maps to (20..100, 20..60)
                role: Some("Button".into()),
            },
            ScreenshotAnnotation {
                index: 12,
                rect: Rect { x: 340, y: 110, width: 120, height: 80 }, // maps to (120..180, 30..70)
                role: Some("Edit".into()),
            },
            ScreenshotAnnotation {
                index: 3,
                rect: Rect { x: 140, y: 210, width: 100, height: 60 }, // maps to (20..70, 80..110)
                role: Some("CheckBox".into()),
            },
            ScreenshotAnnotation {
                index: 99,
                rect: Rect { x: 340, y: 210, width: 100, height: 60 }, // maps to (120..170, 80..110)
                role: Some("MenuItem".into()),
            },
        ];

        let count = render_annotations(&mut rgb, origin, &annotations);
        assert_eq!(count, 4);

        // Button outline (crimson) on bottom-right edge of (20..100, 20..60), away from badge.
        assert_eq!(rgb.get_pixel(99, 59).0, [217, 56, 58]);
        assert_eq!(rgb.get_pixel(98, 58).0, [217, 56, 58]);
        // Interior away from badge stays untouched.
        assert_eq!(rgb.get_pixel(90, 50).0, [16, 16, 16]);
        // Button badge top white border at (21, 20), solid fill at (22, 22), and digit '7' top bar (row 0 = all 1s) at (25, 25).
        assert_eq!(rgb.get_pixel(21, 20).0, WHITE);
        assert_eq!(rgb.get_pixel(22, 22).0, [217, 56, 58]);
        assert_eq!(rgb.get_pixel(25, 25).0, WHITE);

        // Edit (royal blue), CheckBox (emerald), MenuItem (amber) outlines verified.
        assert_eq!(rgb.get_pixel(179, 69).0, [29, 111, 214]);
        assert_eq!(rgb.get_pixel(69, 109).0, [26, 143, 78]);
        assert_eq!(rgb.get_pixel(169, 109).0, [217, 119, 6]);
    }

    #[test]
    fn render_annotations_skips_out_of_bounds_and_zero_size() {
        let mut rgb = RgbImage::from_pixel(100, 100, image::Rgb([20, 30, 40]));
        let baseline = rgb.clone();
        let origin = Rect { x: 0, y: 0, width: 100, height: 100 };
        let annotations = vec![
            ScreenshotAnnotation {
                index: 1,
                rect: Rect { x: 10, y: 10, width: 0, height: 20 },
                role: Some("Button".into()),
            },
            ScreenshotAnnotation {
                index: 2,
                rect: Rect { x: 10, y: 10, width: 20, height: -5 },
                role: Some("Edit".into()),
            },
            ScreenshotAnnotation {
                index: 3,
                rect: Rect { x: 150, y: 150, width: 40, height: 40 },
                role: None,
            },
            ScreenshotAnnotation {
                index: 4,
                rect: Rect { x: -50, y: -50, width: 50, height: 50 },
                role: Some("MenuItem".into()),
            },
        ];

        assert_eq!(render_annotations(&mut rgb, origin, &annotations), 0);
        assert_eq!(rgb.as_raw(), baseline.as_raw());
    }

    #[test]
    fn render_annotations_shifts_overlapping_badges_and_clamps_in_small_images() {
        let (bw, bh) = badge_dimensions("1");
        let first = place_badge(10, 10, 110, 80, bw, bh, 120, 100, &[]);
        assert_eq!(first, BadgeRect::new(10, 10, bw, bh));

        // Second annotation at the exact same element box must shift right without overlapping.
        let second = place_badge(10, 10, 110, 80, bw, bh, 120, 100, &[first]);
        assert!(!first.overlaps(second));
        assert!(second.x0 >= first.x1);
        assert!(second.x1 <= 110 && second.y1 <= 80);

        // Tall narrow element shifts down when shifting right does not fit inside the element box.
        let narrow_first = place_badge(10, 10, 35, 90, bw, bh, 120, 100, &[]);
        let narrow_second = place_badge(10, 10, 35, 90, bw, bh, 120, 100, &[narrow_first]);
        assert!(!narrow_first.overlaps(narrow_second));
        assert!(narrow_second.y0 >= narrow_first.y1);

        // Render overlapping annotations into a tiny 14x14 image (smaller than a 20x24 badge) without panicking.
        let mut tiny = RgbImage::from_pixel(14, 14, image::Rgb([0, 0, 0]));
        let origin = Rect { x: 0, y: 0, width: 14, height: 14 };
        let annotations = vec![
            ScreenshotAnnotation {
                index: 1,
                rect: Rect { x: 0, y: 0, width: 14, height: 14 },
                role: Some("Button".into()),
            },
            ScreenshotAnnotation {
                index: 234,
                rect: Rect { x: 2, y: 2, width: 12, height: 12 },
                role: Some("Slider".into()),
            },
        ];
        assert_eq!(render_annotations(&mut tiny, origin, &annotations), 2);
        // Verify clamped pixels were actually written inside the 14x14 image.
        assert!(tiny.pixels().any(|px| px.0 != [0, 0, 0]));
    }

    #[test]
    fn encode_with_annotations_produces_valid_png_and_jpeg_base64() {
        let width = 160;
        let height = 120;
        let pixels = vec![40u8; (width * height * 4) as usize];
        let origin = Rect { x: 0, y: 0, width, height };
        let annotations = vec![
            ScreenshotAnnotation {
                index: 1,
                rect: Rect { x: 10, y: 10, width: 60, height: 40 },
                role: Some("Button".into()),
            },
            ScreenshotAnnotation {
                index: 25,
                rect: Rect { x: 80, y: 50, width: 70, height: 50 },
                role: Some("Edit".into()),
            },
        ];

        // PNG with downscale (max_edge = 80 -> 80x60)
        let png = encode(Bgra { width, height, pixels: pixels.clone() }, origin, 80, "png", 80, &annotations).unwrap();
        assert_eq!(png.mime, "image/png");
        assert_eq!((png.width, png.height), (80, 60));
        assert_eq!(png.annotated_count, 2);
        let png_bytes = base64::engine::general_purpose::STANDARD.decode(&png.data).unwrap();
        assert_eq!(png_bytes.len(), png.bytes);
        let decoded_png = image::load_from_memory_with_format(&png_bytes, ImageFormat::Png).unwrap();
        assert_eq!((decoded_png.width(), decoded_png.height()), (80, 60));

        // JPEG without downscale
        let jpeg = encode(Bgra { width, height, pixels: pixels.clone() }, origin, 1366, "jpeg", 85, &annotations)
            .unwrap();
        assert_eq!(jpeg.mime, "image/jpeg");
        assert_eq!((jpeg.width, jpeg.height), (160, 120));
        assert_eq!(jpeg.annotated_count, 2);
        let jpeg_bytes = base64::engine::general_purpose::STANDARD.decode(&jpeg.data).unwrap();
        assert_eq!(jpeg_bytes.len(), jpeg.bytes);
        let decoded_jpeg = image::load_from_memory_with_format(&jpeg_bytes, ImageFormat::Jpeg).unwrap();
        assert_eq!((decoded_jpeg.width(), decoded_jpeg.height()), (160, 120));

        // Without annotations, annotated_count is 0
        let plain = encode(Bgra { width, height, pixels }, origin, 1366, "png", 80, &[]).unwrap();
        assert_eq!(plain.annotated_count, 0);
    }
}
