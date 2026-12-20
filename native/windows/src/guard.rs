//! The user stays in charge: low-level keyboard and mouse hooks notice physical input.
//!
//! - A physical Esc press stops every state-changing call for a while, so the agent
//!   halts and asks the user how to continue.
//! - Recent physical keyboard or mouse-button activity makes input calls back off, so
//!   the agent never fights the user for the pointer.
//!
//! Synthetic input (ours included) carries the "injected" flag and is ignored. Only
//! timestamps are kept; no key or position is recorded.

use std::sync::OnceLock;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use windows::Win32::Foundation::{LPARAM, LRESULT, WPARAM};
use windows::Win32::UI::Input::KeyboardAndMouse::VK_ESCAPE;
use windows::Win32::UI::WindowsAndMessaging::{
    CallNextHookEx, DispatchMessageW, GetMessageW, KBDLLHOOKSTRUCT, LLKHF_INJECTED, LLMHF_INJECTED, MSG,
    MSLLHOOKSTRUCT, SetWindowsHookExW, TranslateMessage, WH_KEYBOARD_LL, WH_MOUSE_LL, WM_KEYDOWN, WM_MOUSEMOVE,
    WM_SYSKEYDOWN,
};

use crate::rpc::RpcError;

static START: OnceLock<Instant> = OnceLock::new();
static USER_ACTIVE_MS: OnceLock<u64> = OnceLock::new();
static STOP_LATCH_MS: OnceLock<u64> = OnceLock::new();
static ENABLED: AtomicBool = AtomicBool::new(false);
static KEYBOARD_ENABLED: AtomicBool = AtomicBool::new(false);
static MOUSE_ENABLED: AtomicBool = AtomicBool::new(false);
static LAST_INPUT: AtomicU64 = AtomicU64::new(0);
static LAST_ESC: AtomicU64 = AtomicU64::new(0);
static CLEARED_AT: AtomicU64 = AtomicU64::new(0);

fn now_ms() -> u64 {
    // Offset by one so 0 always means "never".
    START.get_or_init(Instant::now).elapsed().as_millis() as u64 + 1
}

fn env_ms(name: &str, default: u64) -> u64 {
    std::env::var(name).ok().and_then(|v| v.parse().ok()).unwrap_or(default)
}

fn user_active_ms() -> u64 {
    *USER_ACTIVE_MS.get_or_init(|| env_ms("OCU_USER_ACTIVE_MS", 700))
}

fn stop_latch_ms() -> u64 {
    *STOP_LATCH_MS.get_or_init(|| env_ms("OCU_STOP_LATCH_MS", 20_000))
}

unsafe extern "system" fn keyboard(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code >= 0 {
        let info = unsafe { &*(lparam.0 as *const KBDLLHOOKSTRUCT) };
        if info.flags.0 & LLKHF_INJECTED.0 == 0 {
            let now = now_ms();
            LAST_INPUT.store(now, Ordering::Release);
            let down = wparam.0 as u32 == WM_KEYDOWN || wparam.0 as u32 == WM_SYSKEYDOWN;
            if down && info.vkCode == VK_ESCAPE.0 as u32 {
                LAST_ESC.store(now, Ordering::Release);
            }
        }
    }
    unsafe { CallNextHookEx(None, code, wparam, lparam) }
}

unsafe extern "system" fn mouse(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code >= 0 && wparam.0 as u32 != WM_MOUSEMOVE {
        let info = unsafe { &*(lparam.0 as *const MSLLHOOKSTRUCT) };
        if info.flags & LLMHF_INJECTED == 0 {
            LAST_INPUT.store(now_ms(), Ordering::Release);
        }
    }
    unsafe { CallNextHookEx(None, code, wparam, lparam) }
}

/// Install the hooks on their own message-loop thread and wait briefly for hook
/// registration so early CLI calls see the true guard status. OCU_GUARD=0 turns them off.
pub fn start() {
    now_ms();
    if std::env::var("OCU_GUARD").is_ok_and(|v| v == "0") {
        return;
    }
    let (ready_tx, ready_rx) = mpsc::sync_channel::<()>(1);
    std::thread::spawn(move || unsafe {
        let keyboard_hook = SetWindowsHookExW(WH_KEYBOARD_LL, Some(keyboard), None, 0);
        let mouse_hook = SetWindowsHookExW(WH_MOUSE_LL, Some(mouse), None, 0);
        let kb_ok = keyboard_hook.is_ok();
        let mouse_ok = mouse_hook.is_ok();
        KEYBOARD_ENABLED.store(kb_ok, Ordering::Release);
        MOUSE_ENABLED.store(mouse_ok, Ordering::Release);
        ENABLED.store(kb_ok, Ordering::Release);
        if let Err(error) = keyboard_hook.as_ref().and(mouse_hook.as_ref()) {
            eprintln!("ocu-win: input guard unavailable: {error}");
        }
        let _ = ready_tx.send(());
        let mut message = MSG::default();
        while GetMessageW(&mut message, None, 0, 0).as_bool() {
            let _ = TranslateMessage(&message);
            DispatchMessageW(&message);
        }
    });
    let _ = ready_rx.recv_timeout(Duration::from_millis(500));
}

pub fn is_enabled() -> bool {
    ENABLED.load(Ordering::Acquire)
}

fn ago(at: u64) -> Option<u64> {
    (at != 0).then(|| now_ms().saturating_sub(at))
}

/// True while a physical Esc press is holding computer use stopped.
pub fn stop_requested() -> bool {
    let esc = LAST_ESC.load(Ordering::Acquire);
    esc > CLEARED_AT.load(Ordering::Acquire) && ago(esc).is_some_and(|ms| ms < stop_latch_ms())
}

fn with_delivery(delivery: &str, details: Value) -> Value {
    let mut map = match details {
        Value::Object(map) => map,
        _ => serde_json::Map::new(),
    };
    map.insert("delivery".to_string(), json!(delivery));
    Value::Object(map)
}

/// Fail when the user pressed Esc recently. Applies to every state-changing call.
pub fn check_stop() -> Result<(), RpcError> {
    if stop_requested() {
        return Err(RpcError::new(
            "stopped_by_user",
            "The user pressed Esc to stop computer use. Stop acting and ask the user how to continue.",
        ));
    }
    Ok(())
}

/// Fail with structured delivery details when the user pressed Esc recently.
pub fn check_stop_with_delivery(delivery: &str, details: Value) -> Result<(), RpcError> {
    if stop_requested() {
        return Err(RpcError::with_details(
            "stopped_by_user",
            "The user pressed Esc to stop computer use. Stop acting and ask the user how to continue.",
            with_delivery(delivery, details),
        ));
    }
    Ok(())
}

/// Also fail while the user is using the keyboard or mouse, attaching structured
/// delivery details so callers know whether any input was dispatched before abort.
pub fn check_with_delivery(delivery: &str, details: Value) -> Result<(), RpcError> {
    check_stop_with_delivery(delivery, details.clone())?;
    if ago(LAST_INPUT.load(Ordering::Acquire)).is_some_and(|ms| ms < user_active_ms()) {
        return Err(RpcError::with_details(
            "user_active",
            "The user is using the keyboard or mouse right now. Wait a moment, check the app state, then retry.",
            with_delivery(delivery, details),
        ));
    }
    Ok(())
}

pub fn status(_: Value) -> Result<Value, RpcError> {
    let esc = LAST_ESC.load(Ordering::Acquire);
    Ok(json!({
        "enabled": ENABLED.load(Ordering::Acquire),
        "keyboardEnabled": KEYBOARD_ENABLED.load(Ordering::Acquire),
        "mouseEnabled": MOUSE_ENABLED.load(Ordering::Acquire),
        "lastPhysicalInputMsAgo": ago(LAST_INPUT.load(Ordering::Acquire)),
        "lastEscMsAgo": ago(esc),
        "stopped": stop_requested(),
    }))
}

/// Lift an Esc stop early, after the user has said to continue.
pub fn clear_stop(_: Value) -> Result<Value, RpcError> {
    CLEARED_AT.store(now_ms(), Ordering::Release);
    Ok(json!({ "ok": true }))
}
