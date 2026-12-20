//! UI Automation: accessibility-tree snapshots, scoped subtree reads, O(1) focus lookup,
//! bounded reusable MTA worker pool, and operation registry for element-level actions.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use windows::Win32::Foundation::POINT;
use windows::Win32::System::Com::{CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx, CoUninitialize};
use windows::Win32::System::Variant::{VARIANT, VT_ARRAY, VT_BOOL, VT_BSTR, VT_I4, VT_R8, VariantClear};
use windows::Win32::UI::Accessibility::*;
use windows::Win32::UI::WindowsAndMessaging::{GA_ROOT, GetAncestor};
use windows::core::Interface;

use crate::rpc::{RpcError, parse, to_value};
use crate::windows_enum::{Rect, describe_window, ensure_window, hwnd_value, process_start_time};

const MAX_RETAINED_WINDOWS: usize = 32;
const MAX_WORKERS: usize = 16;
const MAX_OPERATIONS: usize = 64;

fn epoch_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64
}

// ------------------------------------------------ bounded MTA worker pool & op registry

type PoolJob = Box<dyn FnOnce() + Send + 'static>;

struct PoolState {
    queue: VecDeque<PoolJob>,
    total_workers: usize,
    busy_workers: usize,
    shutdown: bool,
}

#[derive(Clone)]
struct WorkerPool {
    max_workers: usize,
    init_com: bool,
    inner: Arc<(Mutex<PoolState>, Condvar)>,
}

impl WorkerPool {
    fn new(max_workers: usize, init_com: bool) -> Self {
        Self {
            max_workers: max_workers.max(1),
            init_com,
            inner: Arc::new((
                Mutex::new(PoolState {
                    queue: VecDeque::new(),
                    total_workers: 0,
                    busy_workers: 0,
                    shutdown: false,
                }),
                Condvar::new(),
            )),
        }
    }

    fn try_submit<F>(&self, job: F) -> Result<(), RpcError>
    where
        F: FnOnce() + Send + 'static,
    {
        let (lock, cv) = &*self.inner;
        let mut state = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let active = state.busy_workers + state.queue.len();
        if active >= self.max_workers {
            return Err(RpcError::with_details(
                "too_many_pending_operations",
                format!(
                    "Too many UI Automation operations are already in flight ({active}/{}). Wait for pending operations to finish before starting more.",
                    self.max_workers
                ),
                json!({
                    "delivery": "not_started",
                    "activeOperations": active,
                    "maxOperations": self.max_workers,
                }),
            ));
        }
        state.queue.push_back(Box::new(job));
        if state.busy_workers + state.queue.len() > state.total_workers && state.total_workers < self.max_workers {
            state.total_workers += 1;
            let inner = Arc::clone(&self.inner);
            let init_com = self.init_com;
            std::thread::spawn(move || {
                let co_init = if init_com {
                    Some(unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) })
                } else {
                    None
                };
                let (lock, cv) = &*inner;
                loop {
                    let next_job = {
                        let mut state = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                        while state.queue.is_empty() && !state.shutdown {
                            state = cv.wait(state).unwrap_or_else(|poisoned| poisoned.into_inner());
                        }
                        if let Some(job) = state.queue.pop_front() {
                            state.busy_workers += 1;
                            Some(job)
                        } else {
                            None
                        }
                    };
                    let Some(job) = next_job else { break };
                    job();
                    let mut state = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                    state.busy_workers = state.busy_workers.saturating_sub(1);
                }
                if let Some(hr) = co_init {
                    if hr.is_ok() {
                        unsafe { CoUninitialize() };
                    }
                }
            });
        }
        cv.notify_one();
        Ok(())
    }

    fn shutdown(&self) {
        let (lock, cv) = &*self.inner;
        let mut state = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        state.shutdown = true;
        cv.notify_all();
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OperationRecord {
    pub op_id: String,
    pub hwnd: i64,
    pub element_id: usize,
    pub action: String,
    pub state: &'static str,
    pub started_at_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completed_at_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<RpcError>,
}

struct RegistryState {
    next_id: u64,
    max_records: usize,
    order: VecDeque<String>,
    ops: HashMap<String, OperationRecord>,
}

#[derive(Clone)]
struct OperationRegistry {
    inner: Arc<(Mutex<RegistryState>, Condvar)>,
}

impl OperationRegistry {
    fn new(max_records: usize) -> Self {
        Self {
            inner: Arc::new((
                Mutex::new(RegistryState {
                    next_id: 1,
                    max_records: max_records.max(1),
                    order: VecDeque::new(),
                    ops: HashMap::new(),
                }),
                Condvar::new(),
            )),
        }
    }

    fn begin(&self, hwnd: i64, element_id: usize, action: &str) -> String {
        let (lock, _) = &*self.inner;
        let mut state = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let id = state.next_id;
        state.next_id += 1;
        let op_id = format!("win-op-{id}");
        let record = OperationRecord {
            op_id: op_id.clone(),
            hwnd,
            element_id,
            action: action.to_string(),
            state: "pending",
            started_at_ms: epoch_ms(),
            completed_at_ms: None,
            result: None,
            error: None,
        };
        state.order.push_back(op_id.clone());
        state.ops.insert(op_id.clone(), record);
        Self::evict(&mut state);
        op_id
    }

    fn evict(state: &mut RegistryState) {
        while state.ops.len() > state.max_records {
            if let Some(pos) = state
                .order
                .iter()
                .position(|id| state.ops.get(id).is_some_and(|op| op.state != "pending"))
            {
                if let Some(evicted) = state.order.remove(pos) {
                    state.ops.remove(&evicted);
                    continue;
                }
            }
            break;
        }
    }

    fn cancel(&self, op_id: &str) {
        let (lock, cv) = &*self.inner;
        let mut state = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        state.ops.remove(op_id);
        if let Some(pos) = state.order.iter().position(|id| id == op_id) {
            state.order.remove(pos);
        }
        cv.notify_all();
    }

    fn complete(&self, op_id: &str, result: Value) {
        let (lock, cv) = &*self.inner;
        let mut state = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(record) = state.ops.get_mut(op_id) {
            record.state = "completed";
            record.completed_at_ms = Some(epoch_ms());
            record.result = Some(result);
        }
        Self::evict(&mut state);
        cv.notify_all();
    }

    fn fail(&self, op_id: &str, error: RpcError) {
        let (lock, cv) = &*self.inner;
        let mut state = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(record) = state.ops.get_mut(op_id) {
            record.state = "failed";
            record.completed_at_ms = Some(epoch_ms());
            record.error = Some(error);
        }
        Self::evict(&mut state);
        cv.notify_all();
    }

    fn get(&self, op_id: &str, wait: Option<Duration>) -> Option<OperationRecord> {
        let (lock, cv) = &*self.inner;
        let mut state = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let deadline = wait.filter(|d| !d.is_zero()).map(|d| Instant::now() + d);
        loop {
            let record = state.ops.get(op_id)?;
            if record.state != "pending" {
                return Some(record.clone());
            }
            let Some(deadline) = deadline else {
                return Some(record.clone());
            };
            let now = Instant::now();
            if now >= deadline {
                return Some(record.clone());
            }
            let (guard, _) = cv
                .wait_timeout(state, deadline - now)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            state = guard;
        }
    }

    fn list(&self, active_only: bool) -> Vec<OperationRecord> {
        let (lock, _) = &*self.inner;
        let state = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        state
            .order
            .iter()
            .filter_map(|id| state.ops.get(id))
            .filter(|op| !active_only || op.state == "pending")
            .cloned()
            .collect()
    }
}

fn dispatch_operation<F>(
    pool: &WorkerPool,
    registry: &OperationRegistry,
    hwnd: i64,
    element_id: usize,
    action: &str,
    wait: Duration,
    work: F,
) -> Result<Value, RpcError>
where
    F: FnOnce() -> Result<Value, RpcError> + Send + 'static,
{
    let started = Instant::now();
    let op_id = registry.begin(hwnd, element_id, action);
    let reg = registry.clone();
    let worker_op_id = op_id.clone();

    if let Err(err) = pool.try_submit(move || {
        let outcome = work();
        let elapsed_ms = started.elapsed().as_millis() as u64;
        match outcome {
            Ok(mut val) => {
                if let Some(obj) = val.as_object_mut() {
                    obj.insert("opId".to_string(), json!(worker_op_id));
                    obj.insert("delivery".to_string(), json!("completed"));
                    obj.insert("elapsedMs".to_string(), json!(elapsed_ms));
                }
                reg.complete(&worker_op_id, val);
            }
            Err(err) => {
                reg.fail(&worker_op_id, err);
            }
        }
    }) {
        registry.cancel(&op_id);
        return Err(err);
    }

    match registry.get(&op_id, Some(wait)) {
        Some(record) if record.state == "completed" => Ok(record.result.unwrap_or_else(|| {
            json!({
                "ok": true,
                "opId": op_id,
                "delivery": "completed",
                "elapsedMs": started.elapsed().as_millis() as u64,
            })
        })),
        Some(record) if record.state == "failed" => {
            Err(record.error.unwrap_or_else(|| RpcError::new("action_failed", "Element action failed.")))
        }
        _ => Ok(json!({
            "ok": true,
            "pending": true,
            "opId": op_id,
            "delivery": "pending",
            "elapsedMs": started.elapsed().as_millis() as u64,
        })),
    }
}

// ------------------------------------------------------------------ UIA session

pub struct Session {
    automation: IUIAutomation,
    control_view: IUIAutomationCacheRequest,
    /// Control view without offscreen elements: the provider skips serializing them,
    /// which matters for long web pages.
    onscreen_view: IUIAutomationCacheRequest,
    raw_view: IUIAutomationCacheRequest,
    single: IUIAutomationCacheRequest,
    snapshots: HashMap<i64, Snapshot>,
    next_snapshot: u64,
    workers: WorkerPool,
    operations: OperationRegistry,
}

impl Drop for Session {
    fn drop(&mut self) {
        self.workers.shutdown();
    }
}

struct Snapshot {
    id: u64,
    taken: Instant,
    pid: u32,
    process_start_time: Option<u64>,
    elements: Vec<IUIAutomationElement>,
    runtime_index: HashMap<String, usize>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Node {
    pub id: usize,
    pub parent: i64,
    pub depth: u32,
    /// UIA runtime id, unique for the element's lifetime ("42.1234.5").
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runtime_id: Option<String>,
    pub role: &'static str,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub localized_role: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub automation_id: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub class_name: String,
    pub rect: Rect,
    pub enabled: bool,
    pub offscreen: bool,
    pub focused: bool,
    pub focusable: bool,
    pub actions: Vec<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub toggle_state: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expand_state: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub selected: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub read_only: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub range: Option<RangeInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scroll: Option<ScrollInfo>,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub default_action: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub help_text: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub accelerator: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub access_key: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub native_hwnd: Option<i64>,
}

#[derive(Serialize)]
pub struct RangeInfo {
    pub value: f64,
    pub min: f64,
    pub max: f64,
}

#[derive(Serialize)]
pub struct ScrollInfo {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vertical: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub horizontal: Option<f64>,
}

const PROPERTIES: &[UIA_PROPERTY_ID] = &[
    UIA_RuntimeIdPropertyId,
    UIA_NamePropertyId,
    UIA_ControlTypePropertyId,
    UIA_LocalizedControlTypePropertyId,
    UIA_AutomationIdPropertyId,
    UIA_ClassNamePropertyId,
    UIA_BoundingRectanglePropertyId,
    UIA_IsEnabledPropertyId,
    UIA_IsOffscreenPropertyId,
    UIA_HasKeyboardFocusPropertyId,
    UIA_IsKeyboardFocusablePropertyId,
    UIA_HelpTextPropertyId,
    UIA_AcceleratorKeyPropertyId,
    UIA_AccessKeyPropertyId,
    UIA_NativeWindowHandlePropertyId,
    UIA_IsInvokePatternAvailablePropertyId,
    UIA_IsTogglePatternAvailablePropertyId,
    UIA_IsValuePatternAvailablePropertyId,
    UIA_IsSelectionItemPatternAvailablePropertyId,
    UIA_IsExpandCollapsePatternAvailablePropertyId,
    UIA_IsScrollPatternAvailablePropertyId,
    UIA_IsScrollItemPatternAvailablePropertyId,
    UIA_IsRangeValuePatternAvailablePropertyId,
    UIA_IsLegacyIAccessiblePatternAvailablePropertyId,
    UIA_IsTextPatternAvailablePropertyId,
    UIA_ValueValuePropertyId,
    UIA_ValueIsReadOnlyPropertyId,
    UIA_ToggleToggleStatePropertyId,
    UIA_ExpandCollapseExpandCollapseStatePropertyId,
    UIA_SelectionItemIsSelectedPropertyId,
    UIA_RangeValueValuePropertyId,
    UIA_RangeValueMinimumPropertyId,
    UIA_RangeValueMaximumPropertyId,
    UIA_LegacyIAccessibleDefaultActionPropertyId,
    UIA_ScrollVerticallyScrollablePropertyId,
    UIA_ScrollHorizontallyScrollablePropertyId,
    UIA_ScrollVerticalScrollPercentPropertyId,
    UIA_ScrollHorizontalScrollPercentPropertyId,
];

/// An owned VARIANT that is cleared on drop.
struct Var(VARIANT);

impl Drop for Var {
    fn drop(&mut self) {
        unsafe {
            let _ = VariantClear(&mut self.0);
        }
    }
}

impl Var {
    fn bool(&self) -> Option<bool> {
        unsafe {
            let inner = &self.0.Anonymous.Anonymous;
            (inner.vt == VT_BOOL).then(|| inner.Anonymous.boolVal.0 != 0)
        }
    }
    fn i32(&self) -> Option<i32> {
        unsafe {
            let inner = &self.0.Anonymous.Anonymous;
            (inner.vt == VT_I4).then(|| inner.Anonymous.lVal)
        }
    }
    fn f64(&self) -> Option<f64> {
        unsafe {
            let inner = &self.0.Anonymous.Anonymous;
            (inner.vt == VT_R8).then(|| inner.Anonymous.dblVal)
        }
    }
    fn format_int_array(&self) -> Option<String> {
        use std::fmt::Write;
        unsafe {
            let inner = &self.0.Anonymous.Anonymous;
            if inner.vt.0 != (VT_ARRAY.0 | VT_I4.0) {
                return None;
            }
            let array = inner.Anonymous.parray;
            if array.is_null() || (*array).cDims != 1 {
                return None;
            }
            let count = (*array).rgsabound[0].cElements as usize;
            let data = (*array).pvData as *const i32;
            if count == 0 || data.is_null() {
                return None;
            }
            let slice = std::slice::from_raw_parts(data, count);
            let mut out = String::with_capacity(count * 6);
            for (index, &value) in slice.iter().enumerate() {
                if index > 0 {
                    out.push('.');
                }
                let _ = write!(out, "{value}");
            }
            Some(out)
        }
    }
    fn string(&self) -> Option<String> {
        unsafe {
            let inner = &self.0.Anonymous.Anonymous;
            (inner.vt == VT_BSTR).then(|| inner.Anonymous.bstrVal.to_string())
        }
    }
}

fn cached(element: &IUIAutomationElement, property: UIA_PROPERTY_ID) -> Option<Var> {
    unsafe { element.GetCachedPropertyValue(property).ok().map(Var) }
}

fn cached_bool(element: &IUIAutomationElement, property: UIA_PROPERTY_ID) -> bool {
    cached(element, property).and_then(|v| v.bool()).unwrap_or(false)
}

pub fn role_name(control_type: UIA_CONTROLTYPE_ID) -> &'static str {
    match control_type.0 {
        50000 => "Button",
        50001 => "Calendar",
        50002 => "CheckBox",
        50003 => "ComboBox",
        50004 => "Edit",
        50005 => "Hyperlink",
        50006 => "Image",
        50007 => "ListItem",
        50008 => "List",
        50009 => "Menu",
        50010 => "MenuBar",
        50011 => "MenuItem",
        50012 => "ProgressBar",
        50013 => "RadioButton",
        50014 => "ScrollBar",
        50015 => "Slider",
        50016 => "Spinner",
        50017 => "StatusBar",
        50018 => "Tab",
        50019 => "TabItem",
        50020 => "Text",
        50021 => "ToolBar",
        50022 => "ToolTip",
        50023 => "Tree",
        50024 => "TreeItem",
        50025 => "Custom",
        50026 => "Group",
        50027 => "Thumb",
        50028 => "DataGrid",
        50029 => "DataItem",
        50030 => "Document",
        50031 => "SplitButton",
        50032 => "Window",
        50033 => "Pane",
        50034 => "Header",
        50035 => "HeaderItem",
        50036 => "Table",
        50037 => "TitleBar",
        50038 => "Separator",
        50039 => "SemanticZoom",
        50040 => "AppBar",
        _ => "Unknown",
    }
}

fn truncate(mut text: String, max_chars: usize) -> String {
    if text.len() <= max_chars {
        return text;
    }
    if let Some((index, _)) = text.char_indices().nth(max_chars) {
        text.truncate(index);
        text.push('…');
    }
    text
}

fn describe(element: &IUIAutomationElement, id: usize, parent: i64, depth: u32, max_value: usize) -> Node {
    unsafe {
        let string = |property| cached(element, property).and_then(|v| v.string()).unwrap_or_default();
        let has = |property| cached_bool(element, property);

        let mut actions = Vec::new();
        if has(UIA_IsInvokePatternAvailablePropertyId) {
            actions.push("invoke");
        }
        let toggleable = has(UIA_IsTogglePatternAvailablePropertyId);
        if toggleable {
            actions.push("toggle");
        }
        let selectable = has(UIA_IsSelectionItemPatternAvailablePropertyId);
        if selectable {
            actions.push("select");
        }
        let expandable = has(UIA_IsExpandCollapsePatternAvailablePropertyId);
        let value_pattern = has(UIA_IsValuePatternAvailablePropertyId);
        let range_pattern = has(UIA_IsRangeValuePatternAvailablePropertyId);
        let scrollable = has(UIA_IsScrollPatternAvailablePropertyId);
        if has(UIA_IsScrollItemPatternAvailablePropertyId) {
            actions.push("scrollIntoView");
        }
        if has(UIA_IsTextPatternAvailablePropertyId) {
            actions.push("readText");
        }

        let read_only = value_pattern.then(|| has(UIA_ValueIsReadOnlyPropertyId));
        if value_pattern && read_only == Some(false) || range_pattern {
            actions.push("setValue");
        }

        let expand_state = if expandable {
            match cached(element, UIA_ExpandCollapseExpandCollapseStatePropertyId).and_then(|v| v.i32()) {
                Some(0) => Some("collapsed"),
                Some(1) => Some("expanded"),
                Some(2) => Some("partial"),
                _ => None, // leaf nodes report 3 and cannot expand
            }
        } else {
            None
        };
        if let Some(state) = expand_state {
            actions.push(if state == "expanded" { "collapse" } else { "expand" });
        }

        let scroll = if scrollable {
            let vertical = has(UIA_ScrollVerticallyScrollablePropertyId)
                .then(|| cached(element, UIA_ScrollVerticalScrollPercentPropertyId).and_then(|v| v.f64()))
                .flatten();
            let horizontal = has(UIA_ScrollHorizontallyScrollablePropertyId)
                .then(|| cached(element, UIA_ScrollHorizontalScrollPercentPropertyId).and_then(|v| v.f64()))
                .flatten();
            if vertical.is_some() || horizontal.is_some() {
                actions.push("scroll");
                Some(ScrollInfo { vertical, horizontal })
            } else {
                None
            }
        } else {
            None
        };

        let default_action = if has(UIA_IsLegacyIAccessiblePatternAvailablePropertyId) {
            string(UIA_LegacyIAccessibleDefaultActionPropertyId)
        } else {
            String::new()
        };
        if !default_action.is_empty() {
            actions.push("defaultAction");
        }

        let value = value_pattern
            .then(|| cached(element, UIA_ValueValuePropertyId).and_then(|v| v.string()))
            .flatten()
            .filter(|value| !value.is_empty())
            .map(|value| truncate(value, max_value));

        let range = range_pattern
            .then(|| {
                Some(RangeInfo {
                    value: cached(element, UIA_RangeValueValuePropertyId)?.f64()?,
                    min: cached(element, UIA_RangeValueMinimumPropertyId)?.f64()?,
                    max: cached(element, UIA_RangeValueMaximumPropertyId)?.f64()?,
                })
            })
            .flatten();

        let toggle_state = toggleable
            .then(|| match cached(element, UIA_ToggleToggleStatePropertyId).and_then(|v| v.i32()) {
                Some(0) => Some("off"),
                Some(1) => Some("on"),
                Some(2) => Some("indeterminate"),
                _ => None,
            })
            .flatten();

        let selected = selectable.then(|| has(UIA_SelectionItemIsSelectedPropertyId));

        let native = element.CachedNativeWindowHandle().ok().filter(|h| !h.is_invalid()).map(hwnd_value);

        let runtime_id = cached(element, UIA_RuntimeIdPropertyId).and_then(|v| v.format_int_array());

        Node {
            id,
            parent,
            depth,
            runtime_id,
            role: role_name(element.CachedControlType().unwrap_or_default()),
            localized_role: element.CachedLocalizedControlType().map(|s| s.to_string()).unwrap_or_default(),
            name: truncate(element.CachedName().map(|s| s.to_string()).unwrap_or_default(), max_value),
            value,
            automation_id: element.CachedAutomationId().map(|s| s.to_string()).unwrap_or_default(),
            class_name: element.CachedClassName().map(|s| s.to_string()).unwrap_or_default(),
            rect: element.CachedBoundingRectangle().map(Rect::from).unwrap_or_default(),
            enabled: element.CachedIsEnabled().map(|b| b.as_bool()).unwrap_or(true),
            offscreen: element.CachedIsOffscreen().map(|b| b.as_bool()).unwrap_or(false),
            focused: element.CachedHasKeyboardFocus().map(|b| b.as_bool()).unwrap_or(false),
            focusable: element.CachedIsKeyboardFocusable().map(|b| b.as_bool()).unwrap_or(false),
            actions,
            toggle_state,
            expand_state,
            selected,
            read_only,
            range,
            scroll,
            default_action,
            help_text: truncate(element.CachedHelpText().map(|s| s.to_string()).unwrap_or_default(), max_value),
            accelerator: element.CachedAcceleratorKey().map(|s| s.to_string()).unwrap_or_default(),
            access_key: element.CachedAccessKey().map(|s| s.to_string()).unwrap_or_default(),
            native_hwnd: native,
        }
    }
}

fn cache_request(
    automation: &IUIAutomation,
    scope: TreeScope,
    filter: Option<IUIAutomationCondition>,
) -> windows::core::Result<IUIAutomationCacheRequest> {
    unsafe {
        let request = automation.CreateCacheRequest()?;
        for &property in PROPERTIES {
            request.AddProperty(property)?;
        }
        request.SetTreeScope(scope)?;
        if let Some(filter) = filter {
            request.SetTreeFilter(&filter)?;
        }
        // Full mode keeps live references, so actions can reach the elements later.
        request.SetAutomationElementMode(AutomationElementMode_Full)?;
        Ok(request)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SnapshotParams {
    hwnd: i64,
    #[serde(default = "default_max_nodes")]
    max_nodes: usize,
    #[serde(default = "default_max_depth")]
    max_depth: u32,
    #[serde(default)]
    include_offscreen: bool,
    #[serde(default)]
    raw: bool,
    #[serde(default = "default_max_value")]
    max_value_length: usize,
    #[serde(default)]
    root_element_id: Option<usize>,
    #[serde(default)]
    snapshot_id: Option<u64>,
    #[serde(default)]
    timeout_ms: Option<u64>,
}

fn default_max_nodes() -> usize {
    5000
}
fn default_max_depth() -> u32 {
    64
}
fn default_max_value() -> usize {
    400
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ElementParams {
    hwnd: i64,
    element_id: usize,
    #[serde(default)]
    snapshot_id: Option<u64>,
    #[serde(default)]
    action: String,
    #[serde(default)]
    value: Option<String>,
    #[serde(default)]
    direction: Option<String>,
    #[serde(default)]
    amount: Option<u32>,
    #[serde(default)]
    page: bool,
    #[serde(default)]
    max_length: Option<i32>,
    #[serde(default)]
    wait_ms: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OperationStatusParams {
    op_id: String,
    #[serde(default)]
    wait_ms: Option<u64>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct ListOperationsParams {
    active_only: bool,
}

#[derive(Deserialize)]
struct PointParams {
    x: i32,
    y: i32,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct FocusParams {
    hwnd: Option<i64>,
}

/// A UIA element handed to a worker thread. The helper runs in the multithreaded
/// apartment, where element proxies may be used from any thread.
struct SendElement(IUIAutomationElement);
unsafe impl Send for SendElement {}

fn perform(element: &IUIAutomationElement, params: &ElementParams) -> Result<Value, RpcError> {
    let action = params.action.as_str();
    let unsupported = || RpcError::new("unsupported", format!("Element {} does not support {action}.", params.element_id));
    unsafe {
        match action {
            "invoke" => element
                .GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId)
                .map_err(|_| unsupported())?
                .Invoke()?,
            "toggle" => element
                .GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId)
                .map_err(|_| unsupported())?
                .Toggle()?,
            "select" | "addToSelection" | "removeFromSelection" => {
                let pattern = element
                    .GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(UIA_SelectionItemPatternId)
                    .map_err(|_| unsupported())?;
                match action {
                    "select" => pattern.Select()?,
                    "addToSelection" => pattern.AddToSelection()?,
                    _ => pattern.RemoveFromSelection()?,
                }
            }
            "expand" | "collapse" => {
                let pattern = element
                    .GetCurrentPatternAs::<IUIAutomationExpandCollapsePattern>(UIA_ExpandCollapsePatternId)
                    .map_err(|_| unsupported())?;
                if action == "expand" { pattern.Expand()? } else { pattern.Collapse()? }
            }
            "setValue" => {
                let value = params.value.clone().unwrap_or_default();
                if let Ok(pattern) = element.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId) {
                    pattern.SetValue(&windows::core::BSTR::from(value.as_str()))?;
                    // Report what the control holds now, so callers can verify the write.
                    let now = pattern.CurrentValue().map(|v| v.to_string()).ok();
                    return Ok(json!({ "ok": true, "value": now }));
                } else if let Ok(pattern) =
                    element.GetCurrentPatternAs::<IUIAutomationRangeValuePattern>(UIA_RangeValuePatternId)
                {
                    let number: f64 = value
                        .trim()
                        .parse()
                        .map_err(|_| RpcError::new("bad_params", "This element takes a numeric value."))?;
                    pattern.SetValue(number)?;
                    let now = pattern.CurrentValue().ok().map(|v| v.to_string());
                    return Ok(json!({ "ok": true, "value": now }));
                } else {
                    return Err(unsupported());
                }
            }
            "focus" => element.SetFocus()?,
            "scrollIntoView" => element
                .GetCurrentPatternAs::<IUIAutomationScrollItemPattern>(UIA_ScrollItemPatternId)
                .map_err(|_| unsupported())?
                .ScrollIntoView()?,
            "defaultAction" => element
                .GetCurrentPatternAs::<IUIAutomationLegacyIAccessiblePattern>(UIA_LegacyIAccessiblePatternId)
                .map_err(|_| unsupported())?
                .DoDefaultAction()?,
            "showContextMenu" => element.cast::<IUIAutomationElement3>().map_err(|_| unsupported())?.ShowContextMenu()?,
            "scroll" => {
                let pattern = element
                    .GetCurrentPatternAs::<IUIAutomationScrollPattern>(UIA_ScrollPatternId)
                    .map_err(|_| unsupported())?;
                let (forward, backward) = if params.page {
                    (ScrollAmount_LargeIncrement, ScrollAmount_LargeDecrement)
                } else {
                    (ScrollAmount_SmallIncrement, ScrollAmount_SmallDecrement)
                };
                let (horizontal, vertical) = match params.direction.as_deref().unwrap_or("down") {
                    "down" => (ScrollAmount_NoAmount, forward),
                    "up" => (ScrollAmount_NoAmount, backward),
                    "right" => (forward, ScrollAmount_NoAmount),
                    "left" => (backward, ScrollAmount_NoAmount),
                    other => return Err(RpcError::new("bad_params", format!("Unknown scroll direction {other}"))),
                };
                let total = params.amount.unwrap_or(1).clamp(1, 50);
                for step in 0..total {
                    crate::guard::check_stop_with_delivery(
                        if step == 0 { "not_started" } else { "partial" },
                        json!({ "completedSteps": step, "totalSteps": total }),
                    )?;
                    pattern.Scroll(horizontal, vertical)?;
                }
            }
            "readText" => {
                let pattern = element
                    .GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId)
                    .map_err(|_| unsupported())?;
                let text = pattern.DocumentRange()?.GetText(params.max_length.unwrap_or(20000))?;
                return Ok(json!({ "ok": true, "text": text.to_string() }));
            }
            other => return Err(RpcError::new("bad_params", format!("Unknown element action {other}"))),
        }
    }
    Ok(json!({ "ok": true }))
}

impl Session {
    pub fn new() -> windows::core::Result<Self> {
        unsafe {
            let automation: IUIAutomation = CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER)
                .or_else(|_| CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER))?;
            if let Ok(automation2) = automation.cast::<IUIAutomation2>() {
                // A hung app must not hang the helper.
                let _ = automation2.SetConnectionTimeout(2000);
                let _ = automation2.SetTransactionTimeout(8000);
            }
            let control_view = cache_request(&automation, TreeScope_Subtree, Some(automation.ControlViewCondition()?))?;
            let mut onscreen = VARIANT::default();
            (*onscreen.Anonymous.Anonymous).vt = VT_BOOL;
            (*onscreen.Anonymous.Anonymous).Anonymous.boolVal = windows::Win32::Foundation::VARIANT_BOOL(0);
            let not_offscreen = automation.CreatePropertyCondition(UIA_IsOffscreenPropertyId, &onscreen)?;
            let onscreen_condition = automation.CreateAndCondition(&automation.ControlViewCondition()?, &not_offscreen)?;
            let onscreen_view = cache_request(&automation, TreeScope_Subtree, Some(onscreen_condition))?;
            let raw_view = cache_request(&automation, TreeScope_Subtree, Some(automation.RawViewCondition()?))?;
            let single = cache_request(&automation, TreeScope_Element, None)?;
            Ok(Self {
                automation,
                control_view,
                onscreen_view,
                raw_view,
                single,
                snapshots: HashMap::new(),
                next_snapshot: 1,
                workers: WorkerPool::new(MAX_WORKERS, true),
                operations: OperationRegistry::new(MAX_OPERATIONS),
            })
        }
    }

    pub fn snapshot(&mut self, params: Value) -> Result<Value, RpcError> {
        let params: SnapshotParams = parse(params)?;
        let hwnd = ensure_window(params.hwnd)?;
        let started = Instant::now();
        let deadline = params.timeout_ms.map(|ms| started + Duration::from_millis(ms.max(1)));

        let request = if params.raw {
            &self.raw_view
        } else if params.include_offscreen {
            &self.control_view
        } else {
            &self.onscreen_view
        };

        let (root, scope) = if let Some(root_id) = params.root_element_id {
            let target = self.element(params.hwnd, root_id, params.snapshot_id)?.clone();
            (unsafe { target.BuildUpdatedCache(request)? }, "subtree")
        } else {
            (unsafe { self.automation.ElementFromHandleBuildCache(hwnd, request)? }, "window")
        };
        let provider_ms = started.elapsed().as_millis() as u64;

        let walk_started = Instant::now();
        let mut nodes: Vec<Node> = Vec::with_capacity(128);
        let mut elements: Vec<IUIAutomationElement> = Vec::with_capacity(128);
        let mut runtime_index: HashMap<String, usize> = HashMap::with_capacity(128);
        let mut truncated = false;
        let mut truncation_reason: Option<&'static str> = None;
        let mut visited_nodes: usize = 0;

        let mut stack: Vec<(IUIAutomationElement, i64, u32)> = Vec::with_capacity(64);
        stack.push((root, -1, 0));
        while let Some((element, parent, depth)) = stack.pop() {
            if nodes.len() >= params.max_nodes {
                truncated = true;
                truncation_reason = Some("max_nodes");
                break;
            }
            if visited_nodes > 0 && visited_nodes % 16 == 0 && deadline.is_some_and(|d| Instant::now() >= d) {
                truncated = true;
                truncation_reason = Some("timeout");
                break;
            }
            visited_nodes += 1;
            let node = describe(&element, nodes.len(), parent, depth, params.max_value_length);
            // Offscreen elements are left out, but their children are still visited:
            // some frameworks flag containers offscreen while their content is visible.
            let include = depth == 0 || params.include_offscreen || !node.offscreen;
            let child_parent = if include { node.id as i64 } else { parent };
            if let Ok(children) = unsafe { element.GetCachedChildren() } {
                let count = unsafe { children.Length() }.unwrap_or(0);
                if count > 0 {
                    if depth < params.max_depth {
                        for index in (0..count).rev() {
                            if let Ok(child) = unsafe { children.GetElement(index) } {
                                stack.push((child, child_parent, depth + 1));
                            }
                        }
                    } else {
                        truncated = true;
                        if truncation_reason.is_none() {
                            truncation_reason = Some("max_depth");
                        }
                    }
                }
            }
            if include {
                let idx = elements.len();
                if let Some(rid) = &node.runtime_id {
                    runtime_index.entry(rid.clone()).or_insert(idx);
                }
                nodes.push(node);
                elements.push(element);
            }
        }
        let walk_ms = walk_started.elapsed().as_millis() as u64;
        let window_info = describe_window(hwnd);

        let id = self.next_snapshot;
        self.next_snapshot += 1;
        if self.snapshots.len() >= MAX_RETAINED_WINDOWS && !self.snapshots.contains_key(&params.hwnd) {
            if let Some(oldest) = self.snapshots.iter().min_by_key(|(_, s)| s.taken).map(|(k, _)| *k) {
                self.snapshots.remove(&oldest);
            }
        }
        self.snapshots.insert(
            params.hwnd,
            Snapshot {
                id,
                taken: Instant::now(),
                pid: window_info.pid,
                process_start_time: window_info.process_start_time,
                elements,
                runtime_index,
            },
        );

        let mut result = json!({
            "snapshotId": id,
            "window": window_info,
            "nodes": nodes,
            "truncated": truncated,
            "visitedNodes": visited_nodes,
            "scope": scope,
            "elapsedMs": started.elapsed().as_millis() as u64,
            "providerMs": provider_ms,
            "walkMs": walk_ms,
        });
        if let Some(reason) = truncation_reason {
            result["truncationReason"] = json!(reason);
        }
        if let Some(root_id) = params.root_element_id {
            result["rootElementId"] = json!(root_id);
        }
        Ok(result)
    }

    fn element(&self, hwnd: i64, element_id: usize, snapshot_id: Option<u64>) -> Result<&IUIAutomationElement, RpcError> {
        let snapshot = self.snapshots.get(&hwnd).ok_or_else(|| {
            RpcError::new("no_snapshot", "No app state for this window yet. Get the app state first.")
        })?;
        if let Some(expected_start) = snapshot.process_start_time {
            if let Some(current_start) = process_start_time(snapshot.pid) {
                if current_start != expected_start {
                    return Err(RpcError::new(
                        "window_gone",
                        format!("Window {hwnd} belongs to a restarted process. Refresh windows and app state."),
                    ));
                }
            }
        }
        if let Some(expected) = snapshot_id {
            if expected != snapshot.id {
                return Err(RpcError::new(
                    "stale_snapshot",
                    "The app state was refreshed since these element indices were issued. Use the latest indices.",
                ));
            }
        }
        snapshot
            .elements
            .get(element_id)
            .ok_or_else(|| RpcError::new("bad_element", format!("No element {element_id} in the latest app state.")))
    }

    pub fn element_action(&mut self, params: Value) -> Result<Value, RpcError> {
        let params: ElementParams = parse(params)?;
        ensure_window(params.hwnd)?;
        crate::guard::check_stop_with_delivery("not_started", json!({}))?;
        let element = SendElement(self.element(params.hwnd, params.element_id, params.snapshot_id)?.clone());
        let wait = Duration::from_millis(params.wait_ms.unwrap_or(1500).clamp(50, 30000));
        let hwnd = params.hwnd;
        let element_id = params.element_id;
        let action = params.action.clone();
        dispatch_operation(&self.workers, &self.operations, hwnd, element_id, &action, wait, move || {
            let element = element;
            let outcome = perform(&element.0, &params);
            drop(element);
            outcome
        })
    }

    pub fn operation_status(&mut self, params: Value) -> Result<Value, RpcError> {
        let params: OperationStatusParams = parse(params)?;
        let wait = params.wait_ms.map(|ms| Duration::from_millis(ms.min(30_000)));
        let record = self
            .operations
            .get(&params.op_id, wait)
            .ok_or_else(|| RpcError::new("unknown_operation", format!("No operation with id {:?}.", params.op_id)))?;
        to_value(record)
    }

    pub fn list_operations(&mut self, params: Value) -> Result<Value, RpcError> {
        let params: ListOperationsParams = parse(params)?;
        to_value(self.operations.list(params.active_only))
    }

    /// Fresh geometry and state for one element, used before physical input.
    pub fn element_info(&mut self, params: Value) -> Result<Value, RpcError> {
        let params: ElementParams = parse(params)?;
        ensure_window(params.hwnd)?;
        let element = self.element(params.hwnd, params.element_id, params.snapshot_id)?.clone();
        unsafe {
            let fresh = element.BuildUpdatedCache(&self.single)?;
            let node = describe(&fresh, params.element_id, -1, 0, 400);
            let mut point = POINT::default();
            let clickable = element.GetClickablePoint(&mut point).map(|got| got.as_bool()).unwrap_or(false);
            let clickable_point = if clickable { Some(json!({ "x": point.x, "y": point.y })) } else { None };
            Ok(json!({ "node": node, "clickablePoint": clickable_point }))
        }
    }

    fn describe_detached(&self, element: &IUIAutomationElement) -> Result<(Value, Option<String>), RpcError> {
        unsafe {
            let fresh = element.BuildUpdatedCache(&self.single)?;
            let node = describe(&fresh, 0, -1, 0, 400);
            let runtime_id = node.runtime_id.clone();
            let native = fresh.CachedNativeWindowHandle().ok().filter(|h| !h.is_invalid());
            let top = native.map(|h| GetAncestor(h, GA_ROOT)).filter(|h| !h.is_invalid());
            Ok((json!({ "node": node, "topWindow": top.map(hwnd_value) }), runtime_id))
        }
    }

    pub fn element_at_point(&mut self, params: Value) -> Result<Value, RpcError> {
        let params: PointParams = parse(params)?;
        let element = unsafe { self.automation.ElementFromPoint(POINT { x: params.x, y: params.y })? };
        let (mut result, _) = self.describe_detached(&element)?;
        // The element itself may be windowless; the root window under the point is reliable.
        let window = unsafe {
            windows::Win32::UI::WindowsAndMessaging::WindowFromPoint(POINT { x: params.x, y: params.y })
        };
        if !window.is_invalid() {
            result["topWindow"] = json!(hwnd_value(unsafe { GetAncestor(window, GA_ROOT) }));
        }
        Ok(result)
    }

    /// Type text, confirming against the focused element's actual text value as it goes.
    pub fn type_text(&mut self, params: Value) -> Result<Value, RpcError> {
        let automation = self.automation.clone();
        crate::input::type_text(params, move || unsafe {
            let element = automation.GetFocusedElement().ok()?;
            let pattern = element.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId).ok()?;
            pattern.CurrentValue().ok().map(|bstr| bstr.to_string())
        })
    }

    pub fn focused_element(&mut self, params: Value) -> Result<Value, RpcError> {
        let params: FocusParams = parse(params)?;
        let element = unsafe { self.automation.GetFocusedElement()? };
        let (mut result, runtime_id) = self.describe_detached(&element)?;
        // O(1) lookup by cached UIA RuntimeId in the window's latest snapshot.
        if let Some(hwnd) = params.hwnd {
            if let Some(snapshot) = self.snapshots.get(&hwnd) {
                if let Some(rid) = runtime_id.as_deref() {
                    if let Some(&index) = snapshot.runtime_index.get(rid) {
                        result["elementId"] = json!(index);
                    }
                }
            }
        }
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Barrier;

    #[test]
    fn operation_registry_fast_completion() {
        let pool = WorkerPool::new(4, false);
        let registry = OperationRegistry::new(8);

        let res = dispatch_operation(&pool, &registry, 100, 3, "invoke", Duration::from_millis(500), || {
            Ok(json!({ "ok": true, "value": "saved" }))
        })
        .unwrap();

        assert_eq!(res["ok"], json!(true));
        assert_eq!(res["opId"], json!("win-op-1"));
        assert_eq!(res["delivery"], json!("completed"));
        assert_eq!(res["value"], json!("saved"));
        assert!(res["elapsedMs"].as_u64().is_some());

        let record = registry.get("win-op-1", None).unwrap();
        assert_eq!(record.state, "completed");
        assert!(record.completed_at_ms.is_some());
        pool.shutdown();
    }

    #[test]
    fn operation_registry_pending_to_completed_and_failed() {
        let pool = WorkerPool::new(4, false);
        let registry = OperationRegistry::new(8);

        // 1. Slow action returns pending first, then transitions to completed.
        let gate_ok = Arc::new(Barrier::new(2));
        let gate_ok_worker = Arc::clone(&gate_ok);
        let first = dispatch_operation(&pool, &registry, 100, 5, "invoke", Duration::from_millis(30), move || {
            gate_ok_worker.wait();
            Ok(json!({ "ok": true }))
        })
        .unwrap();
        assert_eq!(first["pending"], json!(true));
        assert_eq!(first["delivery"], json!("pending"));
        let op1 = first["opId"].as_str().unwrap().to_string();
        assert_eq!(registry.list(true).len(), 1);

        gate_ok.wait();
        let done = registry.get(&op1, Some(Duration::from_secs(2))).unwrap();
        assert_eq!(done.state, "completed");
        assert_eq!(done.result.as_ref().unwrap()["delivery"], json!("completed"));

        // 2. Slow failing action returns pending first, then transitions to failed with details.
        let gate_err = Arc::new(Barrier::new(2));
        let gate_err_worker = Arc::clone(&gate_err);
        let second = dispatch_operation(&pool, &registry, 100, 6, "setValue", Duration::from_millis(30), move || {
            gate_err_worker.wait();
            Err(RpcError::with_details("element_disabled", "disabled", json!({ "delivery": "not_started" })))
        })
        .unwrap();
        assert_eq!(second["pending"], json!(true));
        let op2 = second["opId"].as_str().unwrap().to_string();

        gate_err.wait();
        let failed = registry.get(&op2, Some(Duration::from_secs(2))).unwrap();
        assert_eq!(failed.state, "failed");
        assert_eq!(failed.error.as_ref().unwrap().code, "element_disabled");
        assert_eq!(failed.error.as_ref().unwrap().details, Some(json!({ "delivery": "not_started" })));
        pool.shutdown();
    }

    #[test]
    fn worker_pool_saturation_and_registry_cap() {
        let pool = WorkerPool::new(2, false);
        let registry = OperationRegistry::new(4);
        let gate = Arc::new(Barrier::new(3));

        // Fill all 2 worker slots with blocked operations.
        for idx in 0..2 {
            let g = Arc::clone(&gate);
            let res = dispatch_operation(&pool, &registry, 1, idx, "invoke", Duration::from_millis(20), move || {
                g.wait();
                Ok(json!({ "ok": true }))
            })
            .unwrap();
            assert_eq!(res["pending"], json!(true));
        }

        // 3rd concurrent op must be rejected immediately with too_many_pending_operations.
        let err = dispatch_operation(&pool, &registry, 1, 99, "invoke", Duration::from_millis(20), || {
            Ok(json!({ "ok": true }))
        })
        .unwrap_err();
        assert_eq!(err.code, "too_many_pending_operations");
        assert_eq!(err.details.as_ref().unwrap()["delivery"], json!("not_started"));

        // Unblock both workers and wait for them to finish.
        gate.wait();
        assert_eq!(registry.get("win-op-1", Some(Duration::from_secs(2))).unwrap().state, "completed");
        assert_eq!(registry.get("win-op-2", Some(Duration::from_secs(2))).unwrap().state, "completed");

        // Run 6 more quick operations and verify registry bounds total stored ops to 4.
        for idx in 0..6 {
            let res = dispatch_operation(&pool, &registry, 1, idx, "toggle", Duration::from_secs(2), || {
                Ok(json!({ "ok": true }))
            })
            .unwrap();
            assert_eq!(res["delivery"], json!("completed"));
        }
        assert_eq!(registry.list(false).len(), 4);
        assert!(registry.get("win-op-1", None).is_none());
        pool.shutdown();
    }
}
