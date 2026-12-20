//! Physical input through SendInput: mouse, wheel, drag, text, key chords and clipboard.
//!
//! Physical input methods hold a cross-session named Windows mutex (`PhysicalInputLease`),
//! guard every held key/button/cursor with RAII Drop handlers, cooperatively recheck the
//! Esc/user-activity guard and foreground window, and verify occlusion strictly so sibling
//! or background windows never receive misdirected clicks or keystrokes.

use std::sync::OnceLock;
use std::thread::sleep;
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{Value, json};
use windows::Win32::Foundation::{
    CloseHandle, GlobalFree, HANDLE, HGLOBAL, HWND, LPARAM, POINT, WAIT_ABANDONED, WAIT_OBJECT_0, WAIT_TIMEOUT, WPARAM,
};
use windows::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, GetClipboardData, IsClipboardFormatAvailable, OpenClipboard, SetClipboardData,
};
use windows::Win32::System::Memory::{GMEM_MOVEABLE, GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock};
use windows::Win32::System::Ole::CF_UNICODETEXT;
use windows::Win32::System::Threading::{CreateMutexW, ReleaseMutex, WaitForSingleObject};
use windows::Win32::UI::Input::KeyboardAndMouse::*;
use windows::Win32::UI::WindowsAndMessaging::{
    GA_ROOT, GetAncestor, GetCursorPos, GetForegroundWindow, GetWindowThreadProcessId, IsWindow, SMTO_ABORTIFHUNG,
    SendMessageTimeoutW, SetCursorPos, WM_NULL, WindowFromPoint,
};
use windows::core::PCWSTR;

use crate::rpc::{RpcError, parse};
use crate::windows_enum::{bring_to_front, ensure_window, hwnd_from, hwnd_value, is_owned_by, is_transient_popup};

const PHYSICAL_INPUT_MUTEX: &str = "Local\\open-cu-physical-input-v1";
const DEFAULT_MUTEX_TIMEOUT: Duration = Duration::from_secs(30);

/// Cross-session mutual exclusion for physical input so concurrent MCP/CLI helpers do not
/// fight over the pointer, modifiers, or foreground focus.
struct PhysicalInputLease {
    handle: HANDLE,
    queue_wait_ms: u64,
    #[cfg(test)]
    recovered_abandoned: bool,
}

impl PhysicalInputLease {
    fn acquire() -> Result<Self, RpcError> {
        Self::acquire_named(PHYSICAL_INPUT_MUTEX, DEFAULT_MUTEX_TIMEOUT)
    }

    fn acquire_named(name: &str, timeout: Duration) -> Result<Self, RpcError> {
        crate::guard::check_stop_with_delivery("not_started", json!({}))?;
        let wide: Vec<u16> = name.encode_utf16().chain(std::iter::once(0)).collect();
        let handle = unsafe { CreateMutexW(None, false, PCWSTR(wide.as_ptr())) }.map_err(|err| {
            RpcError::with_details(
                "windows_error",
                format!("Could not open physical input mutex: {err}"),
                json!({ "delivery": "not_started" }),
            )
        })?;
        let started = Instant::now();
        loop {
            let wait = unsafe { WaitForSingleObject(handle, 50) };
            if wait == WAIT_OBJECT_0 || wait == WAIT_ABANDONED {
                if wait == WAIT_ABANDONED {
                    eprintln!("ocu-win: recovered abandoned physical input mutex");
                }
                return Ok(Self {
                    handle,
                    queue_wait_ms: started.elapsed().as_millis() as u64,
                    #[cfg(test)]
                    recovered_abandoned: wait == WAIT_ABANDONED,
                });
            }
            if wait == WAIT_TIMEOUT {
                if let Err(err) = crate::guard::check_stop_with_delivery("not_started", json!({})) {
                    unsafe {
                        let _ = CloseHandle(handle);
                    }
                    return Err(err);
                }
                if started.elapsed() >= timeout {
                    unsafe {
                        let _ = CloseHandle(handle);
                    }
                    return Err(RpcError::with_details(
                        "timeout",
                        "Timed out waiting for another open-cu session to finish physical input.",
                        json!({ "delivery": "not_started" }),
                    ));
                }
                continue;
            }
            unsafe {
                let _ = CloseHandle(handle);
            }
            return Err(RpcError::with_details(
                "windows_error",
                format!("Waiting for physical input mutex failed ({:#x}).", wait.0),
                json!({ "delivery": "not_started" }),
            ));
        }
    }
}

impl Drop for PhysicalInputLease {
    fn drop(&mut self) {
        unsafe {
            let _ = ReleaseMutex(self.handle);
            let _ = CloseHandle(self.handle);
        }
    }
}

/// RAII guard that releases any held virtual keys in reverse order on drop.
struct HeldKeys {
    keys: Vec<VIRTUAL_KEY>,
}

impl HeldKeys {
    fn new() -> Self {
        Self { keys: Vec::new() }
    }

    fn press_all(&mut self, vks: &[VIRTUAL_KEY]) -> Result<(), RpcError> {
        for &vk in vks {
            send(&[key(vk, false)])?;
            self.keys.push(vk);
        }
        Ok(())
    }

    fn release_all(&mut self) -> Result<(), RpcError> {
        if self.keys.is_empty() {
            return Ok(());
        }
        let up: Vec<INPUT> = self.keys.iter().rev().map(|&vk| key(vk, true)).collect();
        self.keys.clear();
        send(&up)
    }
}

impl Drop for HeldKeys {
    fn drop(&mut self) {
        if !self.keys.is_empty() {
            let up: Vec<INPUT> = self.keys.iter().rev().map(|&vk| key(vk, true)).collect();
            let _ = send(&up);
            self.keys.clear();
        }
    }
}

/// RAII guard that releases a pressed mouse button on drop.
struct HeldButton {
    up_flag: Option<MOUSE_EVENT_FLAGS>,
}

impl HeldButton {
    fn press(down: MOUSE_EVENT_FLAGS, up: MOUSE_EVENT_FLAGS) -> Result<Self, RpcError> {
        send(&[mouse(down, 0)])?;
        Ok(Self { up_flag: Some(up) })
    }

    fn release(&mut self) -> Result<(), RpcError> {
        if let Some(up) = self.up_flag.take() {
            send(&[mouse(up, 0)])?;
        }
        Ok(())
    }
}

impl Drop for HeldButton {
    fn drop(&mut self) {
        if let Some(up) = self.up_flag.take() {
            let _ = send(&[mouse(up, 0)]);
        }
    }
}

/// RAII guard that restores the cursor to its previous position on drop when requested.
struct CursorRestore {
    origin: Option<POINT>,
    delay_ms: u64,
}

impl CursorRestore {
    fn new(enabled: bool, delay_ms: u64) -> Self {
        Self { origin: if enabled { cursor() } else { None }, delay_ms }
    }
}

impl Drop for CursorRestore {
    fn drop(&mut self) {
        if let Some(origin) = self.origin.take() {
            if self.delay_ms > 0 && !crate::guard::stop_requested() {
                sleep(Duration::from_millis(self.delay_ms));
            }
            unsafe {
                let _ = SetCursorPos(origin.x, origin.y);
            }
        }
    }
}

fn sleep_interruptible(duration: Duration) -> bool {
    let deadline = Instant::now() + duration;
    loop {
        if crate::guard::stop_requested() {
            return false;
        }
        let now = Instant::now();
        if now >= deadline {
            return true;
        }
        sleep((deadline - now).min(Duration::from_millis(10)));
    }
}

fn send(inputs: &[INPUT]) -> Result<(), RpcError> {
    if inputs.is_empty() {
        return Ok(());
    }
    let sent = unsafe { SendInput(inputs, std::mem::size_of::<INPUT>() as i32) };
    if sent as usize != inputs.len() {
        // UIPI blocks input into windows of higher integrity (elevated apps).
        return Err(RpcError::new(
            "input_blocked",
            "Windows blocked the synthetic input. The target app may be running as administrator.",
        ));
    }
    Ok(())
}

fn mouse(flags: MOUSE_EVENT_FLAGS, data: i32) -> INPUT {
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 { mi: MOUSEINPUT { dwFlags: flags, mouseData: data as u32, ..Default::default() } },
    }
}

fn key(vk: VIRTUAL_KEY, up: bool) -> INPUT {
    let scan = unsafe { MapVirtualKeyW(vk.0 as u32, MAPVK_VK_TO_VSC) } as u16;
    let mut flags = if up { KEYEVENTF_KEYUP } else { KEYBD_EVENT_FLAGS(0) };
    if is_extended(vk) {
        flags |= KEYEVENTF_EXTENDEDKEY;
    }
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 { ki: KEYBDINPUT { wVk: vk, wScan: scan, dwFlags: flags, ..Default::default() } },
    }
}

fn unicode(unit: u16, up: bool) -> INPUT {
    let flags = if up { KEYEVENTF_UNICODE | KEYEVENTF_KEYUP } else { KEYEVENTF_UNICODE };
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 { ki: KEYBDINPUT { wVk: VIRTUAL_KEY(0), wScan: unit, dwFlags: flags, ..Default::default() } },
    }
}

fn is_extended(vk: VIRTUAL_KEY) -> bool {
    matches!(
        vk,
        VK_LEFT
            | VK_RIGHT
            | VK_UP
            | VK_DOWN
            | VK_INSERT
            | VK_DELETE
            | VK_HOME
            | VK_END
            | VK_PRIOR
            | VK_NEXT
            | VK_RCONTROL
            | VK_RMENU
            | VK_LWIN
            | VK_RWIN
            | VK_APPS
            | VK_DIVIDE
            | VK_NUMLOCK
            | VK_SNAPSHOT
    )
}

#[derive(Deserialize, Clone, Copy)]
pub struct Point {
    pub x: i32,
    pub y: i32,
}

/// Activate the target window for keyboard input and verify it (or an owned dialog) is
/// actually foreground before sending keystrokes.
fn prepare_keyboard_target(hwnd: Option<i64>) -> Result<(bool, Option<HWND>), RpcError> {
    crate::guard::check_with_delivery("not_started", json!({}))?;
    let Some(hwnd) = hwnd else { return Ok((false, None)) };
    let handle = ensure_window(hwnd)?;
    let _ = bring_to_front(handle);
    let fg = unsafe { GetForegroundWindow() };
    if fg != handle && !is_owned_by(fg, handle) {
        return Err(RpcError::with_details(
            "activation_failed",
            format!(
                "Could not bring window {hwnd} to the foreground (active window is {}). Refusing to send keyboard input to another window.",
                hwnd_value(fg)
            ),
            json!({ "delivery": "not_started", "activeHwnd": hwnd_value(fg) }),
        ));
    }
    Ok((true, Some(handle)))
}

fn verify_foreground(target: Option<HWND>, delivery: &str, details: Value) -> Result<(), RpcError> {
    let Some(target) = target else { return Ok(()) };
    let fg = unsafe { GetForegroundWindow() };
    if fg == target || is_owned_by(fg, target) {
        return Ok(());
    }
    let mut map = match details {
        Value::Object(map) => map,
        _ => serde_json::Map::new(),
    };
    map.insert("delivery".to_string(), json!(delivery));
    map.insert("activeHwnd".to_string(), json!(hwnd_value(fg)));
    Err(RpcError::with_details(
        "activation_failed",
        format!(
            "Window {} lost foreground focus during input (active window is {}).",
            hwnd_value(target),
            hwnd_value(fg)
        ),
        Value::Object(map),
    ))
}

/// Activate the target window for pointer input and verify every supplied point lands on
/// `target`, a window owned by `target`, the helper's click-through overlay, or a
/// same-PID transient popup (menu/dropdown). Normal same-PID sibling windows are rejected.
fn prepare_pointer_target(hwnd: Option<i64>, points: &[Point], allow_other: bool) -> Result<bool, RpcError> {
    crate::guard::check_with_delivery("not_started", json!({}))?;
    let Some(hwnd) = hwnd else { return Ok(false) };
    let handle = ensure_window(hwnd)?;
    let foreground = bring_to_front(handle);
    if !allow_other {
        let mut target_pid = 0u32;
        unsafe { GetWindowThreadProcessId(handle, Some(&mut target_pid)) };
        let own_pid = std::process::id();
        for &point in points {
            unsafe {
                let hit = WindowFromPoint(POINT { x: point.x, y: point.y });
                let root = GetAncestor(hit, GA_ROOT);
                let hit_window = if root.is_invalid() { hit } else { root };
                let mut hit_pid = 0u32;
                GetWindowThreadProcessId(hit_window, Some(&mut hit_pid));
                let allowed = hit_window == handle
                    || is_owned_by(hit, handle)
                    || hit_pid == own_pid
                    || (hit_pid != 0 && hit_pid == target_pid && is_transient_popup(hit));
                if !allowed {
                    return Err(RpcError::with_details(
                        "point_occluded",
                        format!(
                            "The point ({}, {}) is covered by another window ({}). Bring the target forward or choose a visible point.",
                            point.x,
                            point.y,
                            hwnd_value(hit_window)
                        ),
                        json!({
                            "delivery": "not_started",
                            "occludingHwnd": hwnd_value(hit_window),
                            "x": point.x,
                            "y": point.y,
                        }),
                    ));
                }
            }
        }
    }
    Ok(foreground)
}

fn button_flags(button: &str) -> Result<(MOUSE_EVENT_FLAGS, MOUSE_EVENT_FLAGS), RpcError> {
    match button {
        "left" => Ok((MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP)),
        "right" => Ok((MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP)),
        "middle" => Ok((MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP)),
        other => Err(RpcError::new("bad_params", format!("Unknown mouse button {other}"))),
    }
}

fn cursor() -> Option<POINT> {
    let mut point = POINT::default();
    unsafe { GetCursorPos(&mut point) }.ok().map(|_| point)
}

fn resolve_modifiers(names: &[String]) -> Result<Vec<VIRTUAL_KEY>, RpcError> {
    names.iter().map(|name| modifier(name).ok_or_else(|| unknown_key(name))).collect()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ClickParams {
    x: i32,
    y: i32,
    #[serde(default)]
    hwnd: Option<i64>,
    #[serde(default = "left")]
    button: String,
    #[serde(default = "one")]
    count: u32,
    #[serde(default)]
    modifiers: Vec<String>,
    #[serde(default = "yes")]
    restore_cursor: bool,
    #[serde(default)]
    allow_other_window: bool,
}

fn left() -> String {
    "left".into()
}
fn one() -> u32 {
    1
}
fn yes() -> bool {
    true
}

pub fn click(params: Value) -> Result<Value, RpcError> {
    let params: ClickParams = parse(params)?;
    let (down, up) = button_flags(&params.button)?;
    let mod_vks = resolve_modifiers(&params.modifiers)?;
    let started = Instant::now();
    let lease = PhysicalInputLease::acquire()?;
    let point = Point { x: params.x, y: params.y };
    let foreground = prepare_pointer_target(params.hwnd, &[point], params.allow_other_window)?;
    let _cursor = CursorRestore::new(params.restore_cursor, 30);
    unsafe { SetCursorPos(point.x, point.y)? };
    let total_clicks = params.count.clamp(1, 3);
    let mut completed_clicks = 0u32;
    let _ = sleep_interruptible(Duration::from_millis(15));
    crate::guard::check_with_delivery(
        "not_started",
        json!({ "completedClicks": 0, "totalClicks": total_clicks }),
    )?;
    let mut held = HeldKeys::new();
    held.press_all(&mod_vks)?;
    for index in 0..total_clicks {
        let delivery = if completed_clicks == 0 { "not_started" } else { "partial" };
        crate::guard::check_with_delivery(
            delivery,
            json!({ "completedClicks": completed_clicks, "totalClicks": total_clicks }),
        )?;
        if index > 0 {
            let _ = sleep_interruptible(Duration::from_millis(40));
            crate::guard::check_with_delivery(
                "partial",
                json!({ "completedClicks": completed_clicks, "totalClicks": total_clicks }),
            )?;
        }
        send(&[mouse(down, 0), mouse(up, 0)])?;
        completed_clicks += 1;
    }
    held.release_all()?;
    drop(_cursor);
    Ok(json!({
        "ok": true,
        "foreground": foreground,
        "delivery": "completed",
        "elapsedMs": started.elapsed().as_millis() as u64,
        "queueWaitMs": lease.queue_wait_ms,
    }))
}

#[derive(Deserialize)]
struct MoveParams {
    x: i32,
    y: i32,
    #[serde(default)]
    hwnd: Option<i64>,
}

pub fn move_mouse(params: Value) -> Result<Value, RpcError> {
    let params: MoveParams = parse(params)?;
    let started = Instant::now();
    let lease = PhysicalInputLease::acquire()?;
    prepare_pointer_target(params.hwnd, &[], true)?;
    unsafe { SetCursorPos(params.x, params.y)? };
    Ok(json!({
        "ok": true,
        "delivery": "completed",
        "elapsedMs": started.elapsed().as_millis() as u64,
        "queueWaitMs": lease.queue_wait_ms,
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DragParams {
    from: Point,
    to: Point,
    #[serde(default)]
    hwnd: Option<i64>,
    #[serde(default = "left")]
    button: String,
    #[serde(default = "steps")]
    steps: u32,
    #[serde(default)]
    allow_other_window: bool,
}

fn steps() -> u32 {
    12
}

pub fn drag(params: Value) -> Result<Value, RpcError> {
    let params: DragParams = parse(params)?;
    let (down, up) = button_flags(&params.button)?;
    let started = Instant::now();
    let lease = PhysicalInputLease::acquire()?;
    // Validate BOTH start and end points against occlusion before moving or pressing.
    let foreground = prepare_pointer_target(params.hwnd, &[params.from, params.to], params.allow_other_window)?;
    let total_steps = params.steps.clamp(2, 100);
    unsafe { SetCursorPos(params.from.x, params.from.y)? };
    let _ = sleep_interruptible(Duration::from_millis(20));
    crate::guard::check_with_delivery("not_started", json!({ "completedSteps": 0, "totalSteps": total_steps }))?;
    let mut held_button = HeldButton::press(down, up)?;
    let mut completed_steps = 0u32;
    let _ = sleep_interruptible(Duration::from_millis(40));
    for step in 1..=total_steps {
        crate::guard::check_with_delivery(
            "partial",
            json!({ "completedSteps": completed_steps, "totalSteps": total_steps }),
        )?;
        let t = step as f64 / total_steps as f64;
        let x = params.from.x as f64 + (params.to.x - params.from.x) as f64 * t;
        let y = params.from.y as f64 + (params.to.y - params.from.y) as f64 * t;
        unsafe { SetCursorPos(x.round() as i32, y.round() as i32)? };
        send(&[mouse(MOUSEEVENTF_MOVE, 0)])?;
        completed_steps += 1;
        let _ = sleep_interruptible(Duration::from_millis(12));
    }
    held_button.release()?;
    Ok(json!({
        "ok": true,
        "foreground": foreground,
        "delivery": "completed",
        "elapsedMs": started.elapsed().as_millis() as u64,
        "queueWaitMs": lease.queue_wait_ms,
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ScrollParams {
    x: i32,
    y: i32,
    #[serde(default)]
    dx: i32,
    #[serde(default)]
    dy: i32,
    #[serde(default)]
    hwnd: Option<i64>,
    #[serde(default = "yes")]
    restore_cursor: bool,
    #[serde(default)]
    allow_other_window: bool,
}

/// Scroll with the wheel at a point. dy > 0 scrolls down, dx > 0 scrolls right; one unit
/// is one wheel notch.
pub fn scroll(params: Value) -> Result<Value, RpcError> {
    let params: ScrollParams = parse(params)?;
    let started = Instant::now();
    let lease = PhysicalInputLease::acquire()?;
    let point = Point { x: params.x, y: params.y };
    prepare_pointer_target(params.hwnd, &[point], params.allow_other_window)?;
    let _cursor = CursorRestore::new(params.restore_cursor, 0);
    unsafe { SetCursorPos(point.x, point.y)? };
    let _ = sleep_interruptible(Duration::from_millis(15));
    let notch = 120; // WHEEL_DELTA
    let dy_steps = params.dy.unsigned_abs().min(100);
    let dx_steps = params.dx.unsigned_abs().min(100);
    let total_steps = dy_steps + dx_steps;
    let mut completed_steps = 0u32;
    for _ in 0..dy_steps {
        let delivery = if completed_steps == 0 { "not_started" } else { "partial" };
        crate::guard::check_with_delivery(
            delivery,
            json!({ "completedSteps": completed_steps, "totalSteps": total_steps }),
        )?;
        send(&[mouse(MOUSEEVENTF_WHEEL, if params.dy > 0 { -notch } else { notch })])?;
        completed_steps += 1;
        let _ = sleep_interruptible(Duration::from_millis(8));
    }
    for _ in 0..dx_steps {
        let delivery = if completed_steps == 0 { "not_started" } else { "partial" };
        crate::guard::check_with_delivery(
            delivery,
            json!({ "completedSteps": completed_steps, "totalSteps": total_steps }),
        )?;
        send(&[mouse(MOUSEEVENTF_HWHEEL, if params.dx > 0 { notch } else { -notch })])?;
        completed_steps += 1;
        let _ = sleep_interruptible(Duration::from_millis(8));
    }
    drop(_cursor);
    Ok(json!({
        "ok": true,
        "delivery": "completed",
        "elapsedMs": started.elapsed().as_millis() as u64,
        "queueWaitMs": lease.queue_wait_ms,
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TypeParams {
    text: String,
    #[serde(default)]
    hwnd: Option<i64>,
    #[serde(default)]
    max_duration_ms: Option<u64>,
}

/// Part of a text, typed with one keyboard state.
enum Segment {
    /// Plain key presses typed while `modifiers` are held (Shift, AltGr).
    Keys { modifiers: Vec<VIRTUAL_KEY>, presses: Vec<INPUT>, units: usize, text: String },
    /// One character the layout cannot type, sent as a Unicode packet.
    Packet { inputs: Vec<INPUT>, units: usize, text: String },
    /// Enter or Tab: may move focus or submit, so the text can change in other ways.
    Special { inputs: Vec<INPUT> },
}

/// The key and modifiers that type `unit` on a keyboard layout, like a person would.
/// None when the layout has no plain key for it (emoji, other scripts, dead keys
/// such as ^ or ´, which would combine with the next character).
fn layout_key(unit: u16, layout: HKL, caps_lock: bool) -> Option<(VIRTUAL_KEY, Vec<VIRTUAL_KEY>)> {
    let scan = unsafe { VkKeyScanExW(unit, layout) };
    if scan == -1 {
        return None;
    }
    let vk = VIRTUAL_KEY((scan as u16) & 0xff);
    let state = ((scan as u16) >> 8) & 0xff;
    if state & !0x7 != 0 {
        return None;
    }
    if unsafe { MapVirtualKeyExW(vk.0 as u32, MAPVK_VK_TO_CHAR, Some(layout)) } & 0x8000_0000 != 0 {
        return None;
    }
    let mut shift = state & 1 != 0;
    if caps_lock && char::from_u32(unit as u32).is_some_and(char::is_alphabetic) {
        shift = !shift;
    }
    let mut modifiers = Vec::new();
    if shift {
        modifiers.push(VK_SHIFT);
    }
    match state & 6 {
        // AltGr: the right Alt key. Windows adds the implied Ctrl itself; a separate
        // Ctrl+Alt reads as a shortcut in many apps.
        6 => modifiers.push(VK_RMENU),
        2 => modifiers.push(VK_CONTROL),
        4 => modifiers.push(VK_MENU),
        _ => {}
    }
    Some((vk, modifiers))
}

fn plan(text: &str, layout: HKL, caps_lock: bool) -> Vec<Segment> {
    let units: Vec<u16> = text.encode_utf16().collect();
    let mut segments: Vec<Segment> = Vec::new();
    let mut index = 0;
    while index < units.len() {
        let unit = units[index];
        index += 1;
        match unit {
            0x0D => {} // \r: \n already produces Enter
            0x0A => segments.push(Segment::Special { inputs: vec![key(VK_RETURN, false), key(VK_RETURN, true)] }),
            0x09 => segments.push(Segment::Special { inputs: vec![key(VK_TAB, false), key(VK_TAB, true)] }),
            _ => match layout_key(unit, layout, caps_lock) {
                Some((vk, modifiers)) => {
                    let ch = char::from_u32(unit as u32).unwrap_or('\u{FFFD}');
                    if let Some(Segment::Keys { modifiers: held, presses, units, text }) = segments.last_mut() {
                        if *held == modifiers {
                            presses.extend([key(vk, false), key(vk, true)]);
                            *units += 1;
                            text.push(ch);
                            continue;
                        }
                    }
                    let mut seg_text = String::new();
                    seg_text.push(ch);
                    segments.push(Segment::Keys {
                        modifiers,
                        presses: vec![key(vk, false), key(vk, true)],
                        units: 1,
                        text: seg_text,
                    });
                }
                None => {
                    let mut inputs = vec![unicode(unit, false)];
                    let mut count = 1;
                    let mut seg_units = vec![unit];
                    if (0xD800..=0xDBFF).contains(&unit) && index < units.len() {
                        let low = units[index];
                        inputs.extend([unicode(low, false), unicode(low, true)]);
                        seg_units.push(low);
                        index += 1;
                        count = 2;
                    }
                    inputs.push(unicode(unit, true));
                    let seg_text = String::from_utf16_lossy(&seg_units);
                    segments.push(Segment::Packet { inputs, units: count, text: seg_text });
                }
            },
        }
    }
    segments
}

/// Flow control: wait until the window's thread is back at its message loop. A sent
/// message is handled only when the thread finishes what it is doing, so input is never
/// sent much faster than the app can process it. Apps that fall behind drop or garble
/// keys (see `type_text`).
fn catch_up(window: HWND) {
    unsafe {
        let _ = SendMessageTimeoutW(window, WM_NULL, WPARAM(0), LPARAM(0), SMTO_ABORTIFHUNG, 500, None);
    }
}

static KEY_DELAY_MS: OnceLock<u64> = OnceLock::new();

fn key_delay_ms() -> u64 {
    *KEY_DELAY_MS.get_or_init(|| std::env::var("OCU_KEY_DELAY_MS").ok().and_then(|v| v.parse().ok()).unwrap_or(5))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WaitOutcome {
    Verified,
    Unverified,
    Unavailable,
    Stopped,
}

/// Wait until the focused element's text reflects `units` newly typed UTF-16 units or
/// actual content replacement (including same-length selection replacement).
///
/// - When `start` is `None` (e.g. password field or control without ValuePattern), does a
///   brief 25 ms settle instead of stalling 1.5 s and returns `WaitOutcome::Unavailable`.
/// - Polls `stop_requested()` every <=10 ms so held Shift/AltGr releases immediately on Esc.
fn wait_applied(
    value_reader: &mut impl FnMut() -> Option<String>,
    start: Option<&str>,
    units: usize,
    expected_text: Option<&str>,
    deadline: Option<Instant>,
    stop_requested: impl Fn() -> bool,
) -> WaitOutcome {
    let Some(before) = start else {
        let settle_end = Instant::now() + Duration::from_millis(25);
        loop {
            if stop_requested() {
                return WaitOutcome::Stopped;
            }
            let now = Instant::now();
            if now >= settle_end || deadline.is_some_and(|d| now >= d) {
                return WaitOutcome::Unavailable;
            }
            sleep((settle_end - now).min(Duration::from_millis(10)));
        }
    };

    let before_units = before.encode_utf16().count();
    let expected_units = before_units + units;
    let before_matches = expected_text.filter(|t| !t.is_empty()).map(|t| before.matches(t).count());
    let begun = Instant::now();
    let timeout = Duration::from_millis(1000 + 40 * units as u64);
    let mut last = before.to_string();
    let mut since = Instant::now();

    loop {
        if stop_requested() {
            return WaitOutcome::Stopped;
        }
        let Some(current) = value_reader() else {
            return WaitOutcome::Unverified;
        };
        if current != before {
            let cur_units = current.encode_utf16().count();
            if cur_units == expected_units {
                return WaitOutcome::Verified;
            }
            if let (Some(needle), Some(prior_count)) = (expected_text.filter(|t| !t.is_empty()), before_matches) {
                if current.matches(needle).count() > prior_count {
                    return WaitOutcome::Verified;
                }
            }
            if current != last {
                last = current;
                since = Instant::now();
            } else if since.elapsed() >= Duration::from_millis(80) {
                return WaitOutcome::Verified;
            }
        }
        if begun.elapsed() > timeout || deadline.is_some_and(|d| Instant::now() >= d) {
            return WaitOutcome::Unverified;
        }
        sleep(Duration::from_millis(10));
    }
}

/// Type text into the focused element.
///
/// Characters go out as real key presses through the target's keyboard layout, grouped
/// by the modifiers they need. Between groups, while Shift/AltGr is still held, the helper
/// verifies against the focused element's actual text value (passed via `value_reader`) so
/// same-length selection replacements confirm immediately and unreadable fields never stall.
pub fn type_text(params: Value, mut value_reader: impl FnMut() -> Option<String>) -> Result<Value, RpcError> {
    let params: TypeParams = parse(params)?;
    let started = Instant::now();
    let lease = PhysicalInputLease::acquire()?;
    let (foreground, target_hwnd) = prepare_keyboard_target(params.hwnd)?;
    let deadline = params.max_duration_ms.map(|ms| started + Duration::from_millis(ms.max(1)));

    let window = unsafe { GetForegroundWindow() };
    let layout = unsafe { GetKeyboardLayout(GetWindowThreadProcessId(window, None)) };
    let caps_lock = unsafe { GetKeyState(VK_CAPITAL.0 as i32) } & 1 != 0;
    let segments = plan(&params.text, layout, caps_lock);
    let total_chars = params.text.chars().count();

    // Start only once the app is idle (it may still be busy, e.g. answering a big
    // accessibility read).
    catch_up(window);

    let mut packets = 0usize;
    let mut unconfirmed = 0usize;
    let mut completed_chars = 0usize;
    let mut any_verified = false;
    let mut any_unavailable = false;

    for segment in segments {
        let delivery = if completed_chars == 0 { "not_started" } else { "partial" };
        let progress = json!({ "completedChars": completed_chars, "totalChars": total_chars });
        if deadline.is_some_and(|d| Instant::now() >= d) {
            return Err(RpcError::with_details(
                "timeout",
                "Typing exceeded maxDurationMs before finishing.",
                json!({ "delivery": delivery, "completedChars": completed_chars, "totalChars": total_chars }),
            ));
        }
        crate::guard::check_with_delivery(delivery, progress.clone())?;
        verify_foreground(target_hwnd, delivery, progress)?;

        let start = value_reader();
        match segment {
            Segment::Keys { modifiers, presses, units, text } => {
                let mut held = HeldKeys::new();
                held.press_all(&modifiers)?;
                if !modifiers.is_empty() && !sleep_interruptible(Duration::from_millis(key_delay_ms())) {
                    drop(held);
                    return crate::guard::check_stop_with_delivery(
                        if completed_chars == 0 { "not_started" } else { "partial" },
                        json!({ "completedChars": completed_chars, "totalChars": total_chars }),
                    )
                    .map(|_| json!({}));
                }

                for press in presses.chunks(2) {
                    let delivery = if completed_chars == 0 { "not_started" } else { "partial" };
                    let progress = json!({ "completedChars": completed_chars, "totalChars": total_chars });
                    if deadline.is_some_and(|d| Instant::now() >= d) {
                        drop(held);
                        return Err(RpcError::with_details(
                            "timeout",
                            "Typing exceeded maxDurationMs before finishing.",
                            json!({
                                "delivery": delivery,
                                "completedChars": completed_chars,
                                "totalChars": total_chars
                            }),
                        ));
                    }
                    crate::guard::check_with_delivery(delivery, progress.clone())?;
                    verify_foreground(target_hwnd, delivery, progress)?;
                    send(press)?;
                    completed_chars += 1;
                    let _ = sleep_interruptible(Duration::from_millis(key_delay_ms()));
                    catch_up(window);
                }

                let outcome = wait_applied(
                    &mut value_reader,
                    start.as_deref(),
                    units,
                    Some(&text),
                    deadline,
                    crate::guard::stop_requested,
                );
                // Always release modifiers promptly before inspecting wait outcome.
                let release_res = held.release_all();
                if outcome == WaitOutcome::Stopped {
                    return Err(RpcError::with_details(
                        "stopped_by_user",
                        "The user pressed Esc to stop computer use. Stop acting and ask the user how to continue.",
                        json!({
                            "delivery": if completed_chars == 0 { "not_started" } else { "partial" },
                            "completedChars": completed_chars,
                            "totalChars": total_chars,
                        }),
                    ));
                }
                release_res?;
                match outcome {
                    WaitOutcome::Verified => any_verified = true,
                    WaitOutcome::Unavailable => any_unavailable = true,
                    WaitOutcome::Unverified => unconfirmed += units,
                    WaitOutcome::Stopped => unreachable!(),
                }
            }
            Segment::Packet { inputs, units, text } => {
                send(&inputs)?;
                completed_chars += 1;
                catch_up(window);
                packets += 1;
                match wait_applied(
                    &mut value_reader,
                    start.as_deref(),
                    units,
                    Some(&text),
                    deadline,
                    crate::guard::stop_requested,
                ) {
                    WaitOutcome::Verified => any_verified = true,
                    WaitOutcome::Unavailable => any_unavailable = true,
                    WaitOutcome::Unverified => unconfirmed += units,
                    WaitOutcome::Stopped => {
                        return Err(RpcError::with_details(
                            "stopped_by_user",
                            "The user pressed Esc to stop computer use. Stop acting and ask the user how to continue.",
                            json!({
                                "delivery": "partial",
                                "completedChars": completed_chars,
                                "totalChars": total_chars,
                            }),
                        ));
                    }
                }
            }
            Segment::Special { inputs } => {
                send(&inputs)?;
                completed_chars += 1;
                // Enter/Tab may submit or move focus; give the app a moment to settle.
                let _ = sleep_interruptible(Duration::from_millis(60));
            }
        }
    }

    let verification = if unconfirmed > 0 {
        "unverified"
    } else if any_unavailable && !any_verified {
        "unavailable"
    } else if any_verified || total_chars == 0 {
        "verified"
    } else if value_reader().is_none() {
        "unavailable"
    } else {
        "verified"
    };

    Ok(json!({
        "ok": true,
        "foreground": foreground,
        "characters": total_chars,
        "completedChars": total_chars,
        "totalChars": total_chars,
        "unicodePackets": packets,
        "unconfirmed": unconfirmed,
        "verification": verification,
        "delivery": "completed",
        "elapsedMs": started.elapsed().as_millis() as u64,
        "queueWaitMs": lease.queue_wait_ms,
    }))
}

fn unknown_key(name: &str) -> RpcError {
    RpcError::new("bad_params", format!("Unknown key name {name:?}"))
}

fn modifier(name: &str) -> Option<VIRTUAL_KEY> {
    match name.to_ascii_lowercase().as_str() {
        "ctrl" | "control" | "control_l" | "ctrl_l" | "cmd" | "command" => Some(VK_CONTROL),
        "control_r" | "ctrl_r" => Some(VK_RCONTROL),
        "shift" | "shift_l" => Some(VK_SHIFT),
        "shift_r" => Some(VK_RSHIFT),
        "alt" | "alt_l" | "option" | "menu" => Some(VK_MENU),
        "alt_r" | "altgr" => Some(VK_RMENU),
        "super" | "super_l" | "win" | "windows" | "meta" => Some(VK_LWIN),
        "super_r" => Some(VK_RWIN),
        _ => None,
    }
}

/// xdotool-style key names (as Codex Computer Use uses), plus common aliases.
fn named_key(name: &str) -> Option<VIRTUAL_KEY> {
    let lower = name.to_ascii_lowercase();
    let vk = match lower.as_str() {
        "return" | "enter" | "kp_enter" => VK_RETURN,
        "escape" | "esc" => VK_ESCAPE,
        "tab" => VK_TAB,
        "backspace" | "back_space" => VK_BACK,
        "delete" | "del" => VK_DELETE,
        "insert" | "ins" => VK_INSERT,
        "home" => VK_HOME,
        "end" => VK_END,
        "page_up" | "pageup" | "prior" => VK_PRIOR,
        "page_down" | "pagedown" | "next" => VK_NEXT,
        "up" | "arrowup" => VK_UP,
        "down" | "arrowdown" => VK_DOWN,
        "left" | "arrowleft" => VK_LEFT,
        "right" | "arrowright" => VK_RIGHT,
        "space" | "spacebar" => VK_SPACE,
        "caps_lock" | "capslock" => VK_CAPITAL,
        "num_lock" | "numlock" => VK_NUMLOCK,
        "scroll_lock" | "scrolllock" => VK_SCROLL,
        "pause" | "break" => VK_PAUSE,
        "print" | "printscreen" | "print_screen" => VK_SNAPSHOT,
        "apps" | "contextmenu" | "context_menu" => VK_APPS,
        "kp_add" | "add" => VK_ADD,
        "kp_subtract" | "subtract" => VK_SUBTRACT,
        "kp_multiply" | "multiply" => VK_MULTIPLY,
        "kp_divide" | "divide" => VK_DIVIDE,
        "kp_decimal" | "decimal" => VK_DECIMAL,
        "volumeup" | "audioraisevolume" | "xf86audioraisevolume" => VK_VOLUME_UP,
        "volumedown" | "audiolowervolume" | "xf86audiolowervolume" => VK_VOLUME_DOWN,
        "volumemute" | "audiomute" | "xf86audiomute" => VK_VOLUME_MUTE,
        "mediaplaypause" | "audioplay" | "xf86audioplay" => VK_MEDIA_PLAY_PAUSE,
        "medianexttrack" | "audionext" | "xf86audionext" => VK_MEDIA_NEXT_TRACK,
        "mediaprevtrack" | "audioprev" | "xf86audioprev" => VK_MEDIA_PREV_TRACK,
        "plus" => VK_OEM_PLUS,
        "minus" => VK_OEM_MINUS,
        "comma" => VK_OEM_COMMA,
        "period" => VK_OEM_PERIOD,
        _ => {
            if let Some(number) = lower.strip_prefix("kp_").and_then(|d| d.parse::<u16>().ok()).filter(|d| *d <= 9) {
                return Some(VIRTUAL_KEY(VK_NUMPAD0.0 + number));
            }
            if let Some(number) =
                lower.strip_prefix('f').and_then(|d| d.parse::<u16>().ok()).filter(|d| (1..=24).contains(d))
            {
                return Some(VIRTUAL_KEY(VK_F1.0 + number - 1));
            }
            return modifier(name);
        }
    };
    Some(vk)
}

/// A single printable character: letters and digits map to their virtual keys; other
/// characters go through the target window's keyboard layout when available. Rejects
/// unsupported shift states (`shift_state & !0x7 != 0`) and dead keys.
fn char_key(name: &str, layout: Option<HKL>) -> Option<(VIRTUAL_KEY, Vec<VIRTUAL_KEY>)> {
    let mut chars = name.chars();
    let ch = chars.next()?;
    if chars.next().is_some() {
        return None;
    }
    if ch.is_ascii_alphanumeric() {
        return Some((VIRTUAL_KEY(ch.to_ascii_uppercase() as u16), Vec::new()));
    }
    let mut units = [0u16; 2];
    if ch.encode_utf16(&mut units).len() != 1 {
        return None;
    }
    let scan = unsafe {
        match layout {
            Some(hkl) => VkKeyScanExW(units[0], hkl),
            None => VkKeyScanW(units[0]),
        }
    };
    if scan == -1 {
        return None;
    }
    let vk = VIRTUAL_KEY((scan as u16) & 0xff);
    let shift_state = ((scan as u16) >> 8) & 0xff;
    if shift_state & !0x7 != 0 {
        return None;
    }
    let mapped = unsafe {
        match layout {
            Some(hkl) => MapVirtualKeyExW(vk.0 as u32, MAPVK_VK_TO_CHAR, Some(hkl)),
            None => MapVirtualKeyW(vk.0 as u32, MAPVK_VK_TO_CHAR),
        }
    };
    if mapped & 0x8000_0000 != 0 {
        return None;
    }
    let mut extra = Vec::new();
    if shift_state & 1 != 0 {
        extra.push(VK_SHIFT);
    }
    match shift_state & 6 {
        6 => extra.push(VK_RMENU),
        2 => extra.push(VK_CONTROL),
        4 => extra.push(VK_MENU),
        _ => {}
    }
    Some((vk, extra))
}

#[derive(Deserialize)]
struct KeyParams {
    key: String,
    #[serde(default)]
    hwnd: Option<i64>,
    #[serde(default = "one")]
    repeat: u32,
}

fn target_layout(hwnd: Option<i64>) -> Option<HKL> {
    unsafe {
        let window = hwnd
            .map(hwnd_from)
            .filter(|&h| IsWindow(Some(h)).as_bool())
            .unwrap_or_else(|| GetForegroundWindow());
        if window.is_invalid() {
            return None;
        }
        let thread = GetWindowThreadProcessId(window, None);
        if thread == 0 {
            return None;
        }
        Some(GetKeyboardLayout(thread))
    }
}

/// Parse "ctrl+shift+s", "ctrl++", "+", "Return", "super+c", "KP_0" into held modifiers plus one key.
fn parse_chord_with_layout(chord: &str, layout: Option<HKL>) -> Result<Vec<VIRTUAL_KEY>, RpcError> {
    let trimmed = chord.trim();
    if trimmed.is_empty() {
        return Err(unknown_key(chord));
    }
    let parts: Vec<&str> = if trimmed == "+" {
        vec!["+"]
    } else if let Some(rest) = trimmed.strip_suffix('+') {
        if let Some(prefix) = rest.trim_end().strip_suffix('+') {
            if prefix.trim().is_empty() {
                return Err(unknown_key(chord));
            }
            let mut parts: Vec<&str> = prefix.split('+').map(str::trim).collect();
            parts.push("+");
            parts
        } else {
            return Err(unknown_key(chord));
        }
    } else {
        trimmed.split('+').map(str::trim).collect()
    };
    if parts.iter().any(|part| part.is_empty()) {
        return Err(unknown_key(chord));
    }
    let (last, mods) = parts.split_last().ok_or_else(|| unknown_key(chord))?;
    let mut keys = Vec::new();
    for name in mods {
        keys.push(modifier(name).ok_or_else(|| unknown_key(name))?);
    }
    if let Some(vk) = named_key(last) {
        keys.push(vk);
    } else if let Some((vk, extra)) = char_key(last, layout) {
        for vk in extra {
            if !keys.contains(&vk) {
                keys.push(vk);
            }
        }
        keys.push(vk);
    } else {
        return Err(unknown_key(last));
    }
    Ok(keys)
}

#[cfg(test)]
fn parse_chord(chord: &str) -> Result<Vec<VIRTUAL_KEY>, RpcError> {
    parse_chord_with_layout(chord, None)
}

pub fn press_key(params: Value) -> Result<Value, RpcError> {
    let params: KeyParams = parse(params)?;
    let keys = parse_chord_with_layout(&params.key, target_layout(params.hwnd))?;
    let started = Instant::now();
    let lease = PhysicalInputLease::acquire()?;
    let (foreground, target_hwnd) = prepare_keyboard_target(params.hwnd)?;
    let total_repeats = params.repeat.clamp(1, 50);
    let mut completed_repeats = 0u32;

    for index in 0..total_repeats {
        if index > 0 {
            let _ = sleep_interruptible(Duration::from_millis(20));
        }
        let delivery = if completed_repeats == 0 { "not_started" } else { "partial" };
        let progress = json!({ "completedRepeats": completed_repeats, "totalRepeats": total_repeats });
        crate::guard::check_with_delivery(delivery, progress.clone())?;
        verify_foreground(target_hwnd, delivery, progress)?;

        // Hold the whole chord briefly with an RAII guard so modifiers always release.
        let mut held = HeldKeys::new();
        held.press_all(&keys)?;
        let stayed_active = sleep_interruptible(Duration::from_millis(40));
        held.release_all()?;
        completed_repeats += 1;
        if !stayed_active {
            crate::guard::check_stop_with_delivery(
                "partial",
                json!({ "completedRepeats": completed_repeats, "totalRepeats": total_repeats }),
            )?;
        }
    }

    Ok(json!({
        "ok": true,
        "foreground": foreground,
        "delivery": "completed",
        "elapsedMs": started.elapsed().as_millis() as u64,
        "queueWaitMs": lease.queue_wait_ms,
    }))
}

// ------------------------------------------------------------------ clipboard

struct ClipboardGuard;

impl Drop for ClipboardGuard {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseClipboard();
        }
    }
}

struct GlobalLockGuard(HGLOBAL);

impl Drop for GlobalLockGuard {
    fn drop(&mut self) {
        unsafe {
            let _ = GlobalUnlock(self.0);
        }
    }
}

struct OwnedGlobal(Option<HGLOBAL>);

impl Drop for OwnedGlobal {
    fn drop(&mut self) {
        if let Some(handle) = self.0.take() {
            unsafe {
                let _ = GlobalFree(Some(handle));
            }
        }
    }
}

fn open_clipboard_with_retry() -> Result<ClipboardGuard, RpcError> {
    for attempt in 0..10 {
        if unsafe { OpenClipboard(None) }.is_ok() {
            return Ok(ClipboardGuard);
        }
        if attempt < 9 {
            sleep(Duration::from_millis(15));
        }
    }
    Err(RpcError::new(
        "clipboard_busy",
        "Could not open the Windows clipboard because another application is holding it.",
    ))
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct ClipboardGetParams {
    max_length: Option<usize>,
}

#[derive(Deserialize)]
struct ClipboardSetParams {
    text: String,
}

pub fn clipboard_get(params: Value) -> Result<Value, RpcError> {
    let params: ClipboardGetParams = parse(params)?;
    let _clip = open_clipboard_with_retry()?;
    let has_text = unsafe { IsClipboardFormatAvailable(CF_UNICODETEXT.0 as u32) }.is_ok();
    if !has_text {
        return Ok(json!({ "text": "", "truncated": false, "length": 0 }));
    }
    let data = unsafe { GetClipboardData(CF_UNICODETEXT.0 as u32)? };
    let hglobal = HGLOBAL(data.0);
    let ptr = unsafe { GlobalLock(hglobal) } as *const u16;
    if ptr.is_null() {
        return Err(RpcError::new("clipboard_failed", "Could not lock clipboard text memory."));
    }
    let _lock = GlobalLockGuard(hglobal);
    let max_units = unsafe { GlobalSize(hglobal) } / std::mem::size_of::<u16>();
    let raw = unsafe { std::slice::from_raw_parts(ptr, max_units) };
    let end = raw.iter().position(|&unit| unit == 0).unwrap_or(raw.len());
    let full = String::from_utf16_lossy(&raw[..end]);
    let total_len = full.chars().count();
    let (text, truncated) = match params.max_length {
        Some(limit) if total_len > limit => {
            let cut = full.char_indices().nth(limit).map(|(idx, _)| idx).unwrap_or(full.len());
            (full[..cut].to_string(), true)
        }
        _ => (full, false),
    };
    Ok(json!({ "text": text, "truncated": truncated, "length": total_len }))
}

pub fn clipboard_set(params: Value) -> Result<Value, RpcError> {
    let params: ClipboardSetParams = parse(params)?;
    crate::guard::check_stop()?;
    let wide: Vec<u16> = params.text.encode_utf16().chain(std::iter::once(0)).collect();
    let byte_len = wide
        .len()
        .checked_mul(std::mem::size_of::<u16>())
        .ok_or_else(|| RpcError::new("bad_params", "Clipboard text is too large."))?;
    let hglobal = unsafe { GlobalAlloc(GMEM_MOVEABLE, byte_len)? };
    let mut owned = OwnedGlobal(Some(hglobal));
    {
        let ptr = unsafe { GlobalLock(hglobal) } as *mut u16;
        if ptr.is_null() {
            return Err(RpcError::new("clipboard_failed", "Could not lock allocated clipboard memory."));
        }
        let _lock = GlobalLockGuard(hglobal);
        unsafe {
            std::ptr::copy_nonoverlapping(wide.as_ptr(), ptr, wide.len());
        }
    }
    let _clip = open_clipboard_with_retry()?;
    unsafe { EmptyClipboard()? };
    unsafe { SetClipboardData(CF_UNICODETEXT.0 as u32, Some(HANDLE(hglobal.0)))? };
    // Once SetClipboardData succeeds, Windows owns the memory handle.
    owned.0 = None;
    Ok(json!({ "ok": true, "length": params.text.chars().count() }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    };

    #[test]
    fn parses_chords() {
        assert_eq!(parse_chord("ctrl+s").unwrap(), vec![VK_CONTROL, VIRTUAL_KEY('S' as u16)]);
        assert_eq!(parse_chord("Return").unwrap(), vec![VK_RETURN]);
        assert_eq!(parse_chord("shift+Page_Down").unwrap(), vec![VK_SHIFT, VK_NEXT]);
        assert_eq!(parse_chord("F12").unwrap(), vec![VK_F12]);
        assert_eq!(parse_chord("KP_7").unwrap(), vec![VK_NUMPAD7]);

        // Trailing '+' and bare '+' must parse as the plus key instead of an empty split.
        let plus_only = parse_chord("+").unwrap();
        assert!(!plus_only.is_empty());
        let ctrl_plus = parse_chord("ctrl++").unwrap();
        assert_eq!(ctrl_plus[0], VK_CONTROL);
        assert!(ctrl_plus.len() >= 2);
        assert_eq!(ctrl_plus.last(), plus_only.last());

        let ctrl_shift_plus = parse_chord("ctrl+shift++").unwrap();
        assert_eq!(ctrl_shift_plus[0], VK_CONTROL);
        assert_eq!(ctrl_shift_plus[1], VK_SHIFT);
        assert_eq!(ctrl_shift_plus.last(), plus_only.last());

        // Invalid chords still fail.
        assert!(parse_chord("").is_err());
        assert!(parse_chord("ctrl+").is_err());
        assert!(parse_chord("++").is_err());
        assert!(parse_chord("ctrl+++").is_err());
        assert!(parse_chord("hyper+x").is_err());
    }

    #[test]
    fn wait_applied_normal_append() {
        let mut polls = 0usize;
        let outcome = wait_applied(
            &mut || {
                polls += 1;
                if polls < 2 { Some("he".to_string()) } else { Some("hello".to_string()) }
            },
            Some("he"),
            3,
            Some("llo"),
            None,
            || false,
        );
        assert_eq!(outcome, WaitOutcome::Verified);
    }

    #[test]
    fn wait_applied_same_length_selection_replacement_is_immediate() {
        let started = Instant::now();
        let outcome = wait_applied(
            &mut || Some("xyz".to_string()),
            Some("abc"),
            3,
            Some("xyz"),
            None,
            || false,
        );
        assert_eq!(outcome, WaitOutcome::Verified);
        assert!(started.elapsed() < Duration::from_millis(60), "expected immediate verification");
    }

    #[test]
    fn wait_applied_unreadable_field_does_not_stall() {
        let started = Instant::now();
        let outcome = wait_applied(&mut || None, None, 200, Some("secret"), None, || false);
        assert_eq!(outcome, WaitOutcome::Unavailable);
        assert!(started.elapsed() < Duration::from_millis(250), "must not stall 1.5s on unreadable field");
    }

    #[test]
    fn wait_applied_aborts_promptly_on_esc() {
        let stop = Arc::new(AtomicBool::new(false));
        let stop_bg = Arc::clone(&stop);
        let handle = std::thread::spawn(move || {
            sleep(Duration::from_millis(25));
            stop_bg.store(true, Ordering::Release);
        });
        let started = Instant::now();
        let outcome = wait_applied(
            &mut || Some("unchanged".to_string()),
            Some("unchanged"),
            5,
            Some("world"),
            None,
            || stop.load(Ordering::Acquire),
        );
        handle.join().unwrap();
        assert_eq!(outcome, WaitOutcome::Stopped);
        assert!(started.elapsed() < Duration::from_millis(150), "Esc should interrupt wait_applied promptly");
    }

    #[test]
    fn physical_input_lease_serializes_threads_and_recovers_abandoned() {
        let pid = std::process::id();
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let name = format!("Local\\open-cu-test-mutex-{pid}-{nanos}");

        // 1. Two-thread mutual exclusion: thread 2 must wait while thread 1 holds the lease.
        let active = Arc::new(AtomicUsize::new(0));
        let overlap = Arc::new(AtomicBool::new(false));
        let lease1 = PhysicalInputLease::acquire_named(&name, Duration::from_secs(5)).unwrap();
        active.fetch_add(1, Ordering::SeqCst);

        let name2 = name.clone();
        let active2 = Arc::clone(&active);
        let overlap2 = Arc::clone(&overlap);
        let t2 = std::thread::spawn(move || {
            let lease2 = PhysicalInputLease::acquire_named(&name2, Duration::from_secs(5)).unwrap();
            if active2.fetch_add(1, Ordering::SeqCst) > 0 {
                overlap2.store(true, Ordering::SeqCst);
            }
            let waited = lease2.queue_wait_ms;
            active2.fetch_sub(1, Ordering::SeqCst);
            drop(lease2);
            waited
        });

        sleep(Duration::from_millis(90));
        active.fetch_sub(1, Ordering::SeqCst);
        drop(lease1);
        let waited_ms = t2.join().unwrap();
        assert!(!overlap.load(Ordering::SeqCst), "threads overlapped inside critical section");
        assert!(waited_ms >= 40, "expected second thread to wait for first lease, waited {waited_ms}ms");

        // 2. Abandoned mutex recovery: a thread exits without releasing the mutex.
        let abandoned_name = format!("Local\\open-cu-test-abandoned-{pid}-{nanos}");
        let name_bg = abandoned_name.clone();
        std::thread::spawn(move || {
            let lease = PhysicalInputLease::acquire_named(&name_bg, Duration::from_secs(5)).unwrap();
            // Intentionally leak the lease so the thread exits while owning the OS mutex.
            std::mem::forget(lease);
        })
        .join()
        .unwrap();

        let recovered = PhysicalInputLease::acquire_named(&abandoned_name, Duration::from_secs(5)).unwrap();
        assert!(recovered.recovered_abandoned, "expected WAIT_ABANDONED recovery");
    }
}
