use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::Value;

#[derive(Deserialize)]
pub struct Request {
    #[serde(default)]
    pub id: Value,
    pub method: String,
    #[serde(default)]
    pub params: Value,
}

#[derive(Serialize)]
pub struct Response {
    pub id: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<RpcError>,
}

impl Response {
    pub fn ok(id: Value, result: Value) -> Self {
        Self { id, result: Some(result), error: None }
    }
    pub fn err(id: Value, error: RpcError) -> Self {
        Self { id, result: None, error: Some(error) }
    }
}

#[derive(Serialize, Debug, Clone)]
pub struct RpcError {
    pub code: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<Value>,
}

impl RpcError {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self { code: code.to_string(), message: message.into(), details: None }
    }

    pub fn with_details(code: &str, message: impl Into<String>, details: Value) -> Self {
        Self { code: code.to_string(), message: message.into(), details: Some(details) }
    }
}

impl From<windows::core::Error> for RpcError {
    fn from(error: windows::core::Error) -> Self {
        match error.code().0 as u32 {
            // UIA_E_ELEMENTNOTENABLED: the control is disabled.
            0x8004_0200 => RpcError::new(
                "element_disabled",
                "The element is currently disabled and cannot accept that action.",
            ),
            // UIA_E_ELEMENTNOTAVAILABLE: the element left the tree since the snapshot.
            0x8004_0201 => RpcError::new(
                "element_unavailable",
                "The element is no longer available. Refresh the app state and use the new index.",
            ),
            // UIA_E_TIMEOUT: the app did not answer in time.
            0x8013_1505 => RpcError::new("timeout", "The app did not respond to UI Automation in time."),
            // COR_E_INVALIDOPERATION / UIA invalid operation for current control state.
            0x8013_1509 => RpcError::new(
                "unsupported",
                "The element cannot perform that operation in its current state.",
            ),
            code => RpcError::new("windows_error", format!("{} ({:#010x})", error.message(), code)),
        }
    }
}

/// Parse request params into a typed struct; `null` params behave like `{}`.
pub fn parse<T: DeserializeOwned>(params: Value) -> Result<T, RpcError> {
    let params = if params.is_null() { Value::Object(Default::default()) } else { params };
    serde_json::from_value(params).map_err(|error| RpcError::new("bad_params", error.to_string()))
}

pub fn to_value<T: Serialize>(value: T) -> Result<Value, RpcError> {
    serde_json::to_value(value).map_err(|error| RpcError::new("encode_failed", error.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn rpc_error_omits_details_when_none() {
        let err = RpcError::new("bad_params", "missing field");
        let val = serde_json::to_value(&err).unwrap();
        assert_eq!(val, json!({ "code": "bad_params", "message": "missing field" }));
        assert!(val.get("details").is_none());
    }

    #[test]
    fn rpc_error_serializes_details_when_present() {
        let err = RpcError::with_details(
            "stopped_by_user",
            "User pressed Esc",
            json!({ "delivery": "partial", "completedChars": 3, "totalChars": 10 }),
        );
        let val = serde_json::to_value(&err).unwrap();
        assert_eq!(
            val,
            json!({
                "code": "stopped_by_user",
                "message": "User pressed Esc",
                "details": {
                    "delivery": "partial",
                    "completedChars": 3,
                    "totalChars": 10
                }
            })
        );
    }

    #[test]
    fn maps_uia_hresults() {
        let disabled = RpcError::from(windows::core::Error::from(windows::core::HRESULT(0x8004_0200u32 as i32)));
        assert_eq!(disabled.code, "element_disabled");

        let unavailable = RpcError::from(windows::core::Error::from(windows::core::HRESULT(0x8004_0201u32 as i32)));
        assert_eq!(unavailable.code, "element_unavailable");

        let timeout = RpcError::from(windows::core::Error::from(windows::core::HRESULT(0x8013_1505u32 as i32)));
        assert_eq!(timeout.code, "timeout");

        let unsupported = RpcError::from(windows::core::Error::from(windows::core::HRESULT(0x8013_1509u32 as i32)));
        assert_eq!(unsupported.code, "unsupported");
    }
}
