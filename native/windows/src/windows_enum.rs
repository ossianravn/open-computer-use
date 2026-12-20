//! Top-level window inventory, identity, ownership, activation and window actions.

use std::collections::HashMap;
use std::thread::sleep;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use windows::Win32::Foundation::{CloseHandle, FILETIME, HWND, LPARAM, RECT, WPARAM};
use windows::Win32::Graphics::Dwm::{DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS, DwmGetWindowAttribute};
use windows::Win32::System::Threading::{
    AttachThreadInput, GetCurrentThreadId, GetProcessTimes, OpenProcess, PROCESS_NAME_WIN32,
    PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW,
};
use windows::Win32::UI::HiDpi::GetDpiForWindow;
use windows::Win32::UI::Input::KeyboardAndMouse::{
    INPUT, INPUT_0, INPUT_KEYBOARD, IsWindowEnabled, KEYBDINPUT, KEYEVENTF_KEYUP, SendInput, VK_MENU,
};
use windows::Win32::UI::WindowsAndMessaging::{
    BringWindowToTop, EnumChildWindows, EnumWindows, GA_ROOT, GW_OWNER, GWL_EXSTYLE, GetAncestor, GetClassNameW,
    GetForegroundWindow, GetWindow, GetWindowLongW, GetWindowRect, GetWindowTextLengthW, GetWindowTextW,
    GetWindowThreadProcessId, IsIconic, IsWindow, IsWindowVisible, IsZoomed, PostMessageW, SW_MAXIMIZE,
    SW_MINIMIZE, SW_RESTORE, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, SetForegroundWindow,
    SetWindowPos, ShowWindow, WM_CLOSE, WS_EX_APPWINDOW, WS_EX_TOOLWINDOW,
};
use windows::core::{BOOL, PWSTR};

use crate::rpc::{RpcError, parse, to_value};

#[derive(Serialize, Deserialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Rect {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

impl From<RECT> for Rect {
    fn from(rect: RECT) -> Self {
        Rect { x: rect.left, y: rect.top, width: rect.right - rect.left, height: rect.bottom - rect.top }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowInfo {
    pub hwnd: i64,
    pub title: String,
    pub class_name: String,
    pub pid: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub process_start_time: Option<u64>,
    pub process_name: String,
    pub exe_path: Option<String>,
    pub rect: Rect,
    pub minimized: bool,
    pub maximized: bool,
    pub foreground: bool,
    /// False while a modal dialog blocks the window.
    pub enabled: bool,
    /// The window that owns this one (dialogs, popups), if any.
    pub owner: Option<i64>,
    /// A window a person would see in the taskbar or Alt+Tab.
    pub app_window: bool,
    pub dpi: u32,
}

#[derive(Clone, Default)]
pub struct ProcessInfo {
    pub exe_path: Option<String>,
    pub start_time_ms: Option<u64>,
}

pub fn hwnd_from(value: i64) -> HWND {
    HWND(value as isize as *mut core::ffi::c_void)
}

pub fn hwnd_value(hwnd: HWND) -> i64 {
    hwnd.0 as isize as i64
}

pub fn ensure_window(hwnd: i64) -> Result<HWND, RpcError> {
    let handle = hwnd_from(hwnd);
    if unsafe { IsWindow(Some(handle)) }.as_bool() {
        Ok(handle)
    } else {
        Err(RpcError::new("window_gone", format!("Window {hwnd} no longer exists. List windows again.")))
    }
}

fn window_text(hwnd: HWND) -> String {
    unsafe {
        let len = GetWindowTextLengthW(hwnd);
        if len <= 0 {
            return String::new();
        }
        let mut buf = vec![0u16; len as usize + 1];
        let copied = GetWindowTextW(hwnd, &mut buf);
        String::from_utf16_lossy(&buf[..copied.max(0) as usize])
    }
}

fn class_name(hwnd: HWND) -> String {
    let mut buf = [0u16; 256];
    let copied = unsafe { GetClassNameW(hwnd, &mut buf) };
    String::from_utf16_lossy(&buf[..copied.max(0) as usize])
}

fn window_pid(hwnd: HWND) -> u32 {
    let mut pid = 0u32;
    unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
    pid
}

/// Convert a Windows FILETIME (100-ns intervals since 1601-01-01 UTC) to exact u64
/// milliseconds since 1601, which stays exact in JS IEEE-754 numbers.
pub(crate) fn filetime_to_ms(ft: FILETIME) -> Option<u64> {
    let ticks = ((ft.dwHighDateTime as u64) << 32) | (ft.dwLowDateTime as u64);
    (ticks > 0).then_some(ticks / 10_000)
}

pub fn process_info(pid: u32) -> ProcessInfo {
    if pid == 0 {
        return ProcessInfo::default();
    }
    unsafe {
        let Ok(process) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
            return ProcessInfo::default();
        };
        let mut buf = vec![0u16; 1024];
        let mut size = buf.len() as u32;
        let exe_path = QueryFullProcessImageNameW(process, PROCESS_NAME_WIN32, PWSTR(buf.as_mut_ptr()), &mut size)
            .ok()
            .map(|_| String::from_utf16_lossy(&buf[..size as usize]));
        let mut creation = FILETIME::default();
        let mut exit = FILETIME::default();
        let mut kernel = FILETIME::default();
        let mut user = FILETIME::default();
        let start_time_ms = GetProcessTimes(process, &mut creation, &mut exit, &mut kernel, &mut user)
            .ok()
            .and_then(|_| filetime_to_ms(creation));
        let _ = CloseHandle(process);
        ProcessInfo { exe_path, start_time_ms }
    }
}

pub fn process_start_time(pid: u32) -> Option<u64> {
    process_info(pid).start_time_ms
}

/// True when `candidate` is a child of `target` or owned (directly or transitively up to
/// 16 hops) by `target`. Cycle-safe.
pub fn is_owned_by(candidate: HWND, target: HWND) -> bool {
    if candidate.is_invalid() || target.is_invalid() || candidate == target {
        return false;
    }
    unsafe {
        let root = GetAncestor(candidate, GA_ROOT);
        let mut current = if root.is_invalid() { candidate } else { root };
        if current == target {
            return true;
        }
        let mut visited = [0isize; 16];
        let mut seen = 0usize;
        for _ in 0..16 {
            let key = current.0 as isize;
            if visited[..seen].contains(&key) {
                return false;
            }
            visited[seen] = key;
            seen += 1;
            let Ok(owner) = GetWindow(current, GW_OWNER) else {
                return false;
            };
            if owner.is_invalid() {
                return false;
            }
            if owner == target {
                return true;
            }
            current = owner;
        }
    }
    false
}

pub(crate) fn is_transient_popup_class(name: &str) -> bool {
    name.eq_ignore_ascii_case("#32768")
        || name.eq_ignore_ascii_case("ComboLBox")
        || name.eq_ignore_ascii_case("DropDown")
        || name.eq_ignore_ascii_case("SysShadow")
        || name.eq_ignore_ascii_case("PopupHost")
        || name.eq_ignore_ascii_case("Xaml_WindowedPopupClass")
}

/// True when `hwnd` (or its root window) is a transient menu/dropdown/popup class.
pub fn is_transient_popup(hwnd: HWND) -> bool {
    if hwnd.is_invalid() {
        return false;
    }
    if is_transient_popup_class(&class_name(hwnd)) {
        return true;
    }
    let root = unsafe { GetAncestor(hwnd, GA_ROOT) };
    !root.is_invalid() && root != hwnd && is_transient_popup_class(&class_name(root))
}

fn is_cloaked(hwnd: HWND) -> bool {
    let mut cloaked: u32 = 0;
    unsafe {
        DwmGetWindowAttribute(
            hwnd,
            DWMWA_CLOAKED,
            &mut cloaked as *mut u32 as *mut core::ffi::c_void,
            std::mem::size_of::<u32>() as u32,
        )
        .is_ok()
            && cloaked != 0
    }
}

/// The visible frame, without the invisible resize borders Windows 10+ adds.
pub fn frame_rect(hwnd: HWND) -> Rect {
    let mut rect = RECT::default();
    unsafe {
        if DwmGetWindowAttribute(
            hwnd,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            &mut rect as *mut RECT as *mut core::ffi::c_void,
            std::mem::size_of::<RECT>() as u32,
        )
        .is_err()
        {
            let _ = GetWindowRect(hwnd, &mut rect);
        }
    }
    rect.into()
}

/// UWP apps live inside ApplicationFrameHost; the hosted CoreWindow child carries the
/// real app's process id.
fn hosted_app_pid(frame: HWND, frame_pid: u32) -> Option<u32> {
    struct Search {
        frame_pid: u32,
        found: Option<u32>,
    }
    unsafe extern "system" fn visit(child: HWND, lparam: LPARAM) -> BOOL {
        let search = unsafe { &mut *(lparam.0 as *mut Search) };
        let pid = window_pid(child);
        if pid != 0 && pid != search.frame_pid {
            search.found = Some(pid);
            return BOOL(0);
        }
        BOOL(1)
    }
    let mut search = Search { frame_pid, found: None };
    unsafe {
        let _ = EnumChildWindows(Some(frame), Some(visit), LPARAM(&mut search as *mut Search as isize));
    }
    search.found
}

fn file_name(path: &str) -> String {
    path.rsplit(['\\', '/']).next().unwrap_or(path).to_string()
}

fn cached_process_info(pid: u32, cache: &mut HashMap<u32, ProcessInfo>) -> ProcessInfo {
    cache.entry(pid).or_insert_with(|| process_info(pid)).clone()
}

fn check_app_window(
    hwnd: HWND,
    visible_uncloaked: bool,
    has_title: bool,
    minimized: bool,
    rect: Rect,
    owner: Option<i64>,
) -> bool {
    if !visible_uncloaked || !has_title {
        return false;
    }
    let ex_style = unsafe { GetWindowLongW(hwnd, GWL_EXSTYLE) } as u32;
    if ex_style & WS_EX_APPWINDOW.0 == 0 && (ex_style & WS_EX_TOOLWINDOW.0 != 0 || owner.is_some()) {
        return false;
    }
    minimized || (rect.width > 1 && rect.height > 1)
}

fn describe_window_with_cache(
    hwnd: HWND,
    foreground_hwnd: HWND,
    visible_uncloaked: Option<bool>,
    pid_cache: &mut HashMap<u32, ProcessInfo>,
) -> WindowInfo {
    let mut pid = window_pid(hwnd);
    let mut proc_info = cached_process_info(pid, pid_cache);
    if proc_info
        .exe_path
        .as_deref()
        .map(file_name)
        .is_some_and(|name| name.eq_ignore_ascii_case("ApplicationFrameHost.exe"))
    {
        if let Some(hosted) = hosted_app_pid(hwnd, pid) {
            pid = hosted;
            let hosted_info = cached_process_info(hosted, pid_cache);
            proc_info = ProcessInfo {
                exe_path: hosted_info.exe_path.or(proc_info.exe_path),
                start_time_ms: hosted_info.start_time_ms.or(proc_info.start_time_ms),
            };
        }
    }
    let process_name = proc_info.exe_path.as_deref().map(file_name).unwrap_or_default();
    unsafe {
        let title = window_text(hwnd);
        let rect = frame_rect(hwnd);
        let minimized = IsIconic(hwnd).as_bool();
        let owner = GetWindow(hwnd, GW_OWNER).ok().filter(|owner| !owner.is_invalid()).map(hwnd_value);
        let vis = visible_uncloaked.unwrap_or_else(|| IsWindowVisible(hwnd).as_bool() && !is_cloaked(hwnd));
        let app_window = check_app_window(hwnd, vis, !title.is_empty(), minimized, rect, owner);
        WindowInfo {
            hwnd: hwnd_value(hwnd),
            title,
            class_name: class_name(hwnd),
            pid,
            process_start_time: proc_info.start_time_ms,
            process_name,
            exe_path: proc_info.exe_path,
            rect,
            minimized,
            maximized: IsZoomed(hwnd).as_bool(),
            foreground: foreground_hwnd == hwnd,
            enabled: IsWindowEnabled(hwnd).as_bool(),
            owner,
            app_window,
            dpi: GetDpiForWindow(hwnd),
        }
    }
}

pub fn describe_window(hwnd: HWND) -> WindowInfo {
    let mut pid_cache = HashMap::new();
    let foreground = unsafe { GetForegroundWindow() };
    describe_window_with_cache(hwnd, foreground, None, &mut pid_cache)
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct ListParams {
    /// Include every visible top-level window, not just app windows (dialogs, popups).
    include_all: bool,
}

pub fn list_windows(params: Value) -> Result<Value, RpcError> {
    let params: ListParams = parse(params)?;
    let mut handles: Vec<HWND> = Vec::new();
    unsafe extern "system" fn collect(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let handles = unsafe { &mut *(lparam.0 as *mut Vec<HWND>) };
        handles.push(hwnd);
        BOOL(1)
    }
    unsafe {
        EnumWindows(Some(collect), LPARAM(&mut handles as *mut Vec<HWND> as isize))?;
    }
    let own_pid = std::process::id();
    let foreground = unsafe { GetForegroundWindow() };
    let mut pid_cache: HashMap<u32, ProcessInfo> = HashMap::new();
    let mut windows: Vec<WindowInfo> = Vec::with_capacity(handles.len().min(64));
    for hwnd in handles {
        // The helper's own overlay windows are not apps.
        if window_pid(hwnd) == own_pid {
            continue;
        }
        if !unsafe { IsWindowVisible(hwnd) }.as_bool() {
            continue;
        }
        if !params.include_all {
            // Fast cheap rejection before the cross-process DWM RPC (`is_cloaked`) and OpenProcess.
            if unsafe { GetWindowTextLengthW(hwnd) } == 0 {
                continue;
            }
            let ex_style = unsafe { GetWindowLongW(hwnd, GWL_EXSTYLE) } as u32;
            let has_owner = unsafe { GetWindow(hwnd, GW_OWNER) }.is_ok_and(|owner| !owner.is_invalid());
            if ex_style & WS_EX_APPWINDOW.0 == 0 && (ex_style & WS_EX_TOOLWINDOW.0 != 0 || has_owner) {
                continue;
            }
        }
        if is_cloaked(hwnd) {
            continue;
        }
        let info = describe_window_with_cache(hwnd, foreground, Some(true), &mut pid_cache);
        if params.include_all || info.app_window {
            windows.push(info);
        }
    }
    to_value(windows)
}

#[derive(Deserialize)]
struct ActivateParams {
    hwnd: i64,
}

fn tap_alt() {
    let key = |flags| INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 { ki: KEYBDINPUT { wVk: VK_MENU, dwFlags: flags, ..Default::default() } },
    };
    unsafe {
        SendInput(&[key(Default::default()), key(KEYEVENTF_KEYUP)], std::mem::size_of::<INPUT>() as i32);
    }
}

/// Bring a window to the foreground so physical input reaches it.
pub fn bring_to_front(hwnd: HWND) -> bool {
    unsafe {
        if IsIconic(hwnd).as_bool() {
            let _ = ShowWindow(hwnd, SW_RESTORE);
        }
        if GetForegroundWindow() == hwnd {
            return true;
        }
        // Windows only lets the foreground thread change focus. Joining its input queue
        // for the call is the documented way to borrow that right.
        let foreground = GetForegroundWindow();
        let foreground_thread = GetWindowThreadProcessId(foreground, None);
        let own_thread = GetCurrentThreadId();
        let attached = foreground_thread != 0
            && foreground_thread != own_thread
            && AttachThreadInput(own_thread, foreground_thread, true).as_bool();
        let _ = BringWindowToTop(hwnd);
        let _ = SetForegroundWindow(hwnd);
        if attached {
            let _ = AttachThreadInput(own_thread, foreground_thread, false);
        }
        if GetForegroundWindow() == hwnd {
            return true;
        }
        // Last resort: a synthetic Alt press counts as recent user input, which unlocks
        // SetForegroundWindow for this process.
        tap_alt();
        let _ = SetForegroundWindow(hwnd);
        sleep(Duration::from_millis(30));
        GetForegroundWindow() == hwnd
    }
}

pub fn activate_window(params: Value) -> Result<Value, RpcError> {
    let params: ActivateParams = parse(params)?;
    crate::guard::check_stop()?;
    let hwnd = ensure_window(params.hwnd)?;
    let foreground = bring_to_front(hwnd);
    Ok(json!({ "foreground": foreground, "window": describe_window(hwnd) }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WindowActionParams {
    hwnd: i64,
    action: String,
    #[serde(default)]
    x: Option<i32>,
    #[serde(default)]
    y: Option<i32>,
    #[serde(default)]
    width: Option<i32>,
    #[serde(default)]
    height: Option<i32>,
}

pub fn window_action(params: Value) -> Result<Value, RpcError> {
    let params: WindowActionParams = parse(params)?;
    crate::guard::check_stop()?;
    let hwnd = ensure_window(params.hwnd)?;
    match params.action.as_str() {
        "activate" => {
            let _ = bring_to_front(hwnd);
            Ok(json!({ "ok": true, "window": describe_window(hwnd) }))
        }
        "minimize" => {
            unsafe {
                let _ = ShowWindow(hwnd, SW_MINIMIZE);
            }
            Ok(json!({ "ok": true, "window": describe_window(hwnd) }))
        }
        "maximize" => {
            unsafe {
                let _ = ShowWindow(hwnd, SW_MAXIMIZE);
            }
            Ok(json!({ "ok": true, "window": describe_window(hwnd) }))
        }
        "restore" => {
            unsafe {
                let _ = ShowWindow(hwnd, SW_RESTORE);
            }
            Ok(json!({ "ok": true, "window": describe_window(hwnd) }))
        }
        "close" => {
            unsafe {
                PostMessageW(Some(hwnd), WM_CLOSE, WPARAM(0), LPARAM(0))?;
            }
            let mut closed = false;
            for _ in 0..5 {
                sleep(Duration::from_millis(20));
                if !unsafe { IsWindow(Some(hwnd)) }.as_bool() {
                    closed = true;
                    break;
                }
            }
            if closed {
                Ok(json!({ "ok": true, "closed": true }))
            } else {
                Ok(json!({ "ok": true, "closed": false, "window": describe_window(hwnd) }))
            }
        }
        "move" => {
            let (Some(x), Some(y)) = (params.x, params.y) else {
                return Err(RpcError::new("bad_params", "windowAction 'move' requires both x and y."));
            };
            unsafe {
                SetWindowPos(hwnd, None, x, y, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE)?;
            }
            Ok(json!({ "ok": true, "window": describe_window(hwnd) }))
        }
        "resize" => {
            let (Some(width), Some(height)) = (params.width, params.height) else {
                return Err(RpcError::new("bad_params", "windowAction 'resize' requires both width and height."));
            };
            if width <= 0 || height <= 0 {
                return Err(RpcError::new("bad_params", "windowAction 'resize' width and height must be positive."));
            }
            let (x, y, flags) = match (params.x, params.y) {
                (Some(x), Some(y)) => (x, y, SWP_NOZORDER | SWP_NOACTIVATE),
                _ => (0, 0, SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE),
            };
            unsafe {
                SetWindowPos(hwnd, None, x, y, width, height, flags)?;
            }
            Ok(json!({ "ok": true, "window": describe_window(hwnd) }))
        }
        other => Err(RpcError::new("bad_params", format!("Unknown windowAction {other:?}"))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_filetime_to_exact_js_ms() {
        assert_eq!(filetime_to_ms(FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 }), None);
        // 134_000_000_000_000_000 ticks -> 13_400_000_000_000 ms (exact in f64 / JS number)
        let ticks: u64 = 134_000_000_000_000_000;
        let ft = FILETIME {
            dwLowDateTime: ticks as u32,
            dwHighDateTime: (ticks >> 32) as u32,
        };
        let ms = filetime_to_ms(ft).unwrap();
        assert_eq!(ms, 13_400_000_000_000);
        assert!(ms < (1u64 << 53));
    }

    #[test]
    fn recognizes_transient_popup_classes() {
        for class in ["#32768", "ComboLBox", "DropDown", "SysShadow", "PopupHost", "Xaml_WindowedPopupClass"] {
            assert!(is_transient_popup_class(class), "expected {class} to match");
        }
        assert!(!is_transient_popup_class("Notepad"));
        assert!(!is_transient_popup_class("Chrome_WidgetWin_1"));
    }

    #[test]
    fn current_process_has_start_time() {
        let info = process_info(std::process::id());
        assert!(info.exe_path.is_some());
        assert!(info.start_time_ms.is_some_and(|ms| ms > 0 && ms < (1u64 << 53)));
    }
}
