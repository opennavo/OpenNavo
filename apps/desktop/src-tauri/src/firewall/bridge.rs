// SPDX-License-Identifier: GPL-3.0-only
use crate::AppError;
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::{Value, json};

#[derive(Deserialize)]
struct TypedEnvelope<T> {
    value: Option<T>,
    error: Option<AppError>,
}

pub trait Bridge: Send + Sync {
    fn request(&self, request: Value) -> Result<Value, AppError>;
    fn request_typed_bytes(&self, _request: &Value) -> Option<Result<Vec<u8>, AppError>> {
        None
    }
    fn disconnect(&self) {}
}
pub struct Native;
impl Native {
    #[cfg(target_os = "macos")]
    fn invoke_raw(request: &Value) -> Result<Vec<u8>, AppError> {
        use std::ffi::{CStr, CString, c_char};
        unsafe extern "C" {
            fn on_fw_native_request(input: *const c_char) -> *mut c_char;
            fn on_fw_native_free(output: *mut c_char);
        }
        let encoded = serde_json::to_vec(request)
            .map_err(|_| super::failure(super::FirewallErrorCode::RuleInvalid))?;
        let input = CString::new(encoded)
            .map_err(|_| super::failure(super::FirewallErrorCode::RuleInvalid))?;
        let output = unsafe { on_fw_native_request(input.as_ptr()) };
        if output.is_null() {
            return Err(super::failure(super::FirewallErrorCode::Disconnected));
        }
        let bytes = unsafe { CStr::from_ptr(output) }.to_bytes().to_vec();
        unsafe { on_fw_native_free(output) };
        Ok(bytes)
    }
}
impl Bridge for Native {
    fn request(&self, request: Value) -> Result<Value, AppError> {
        #[cfg(target_os = "macos")]
        {
            let bytes = Self::invoke_raw(&request)?;
            let envelope: TypedEnvelope<Value> = serde_json::from_slice(&bytes)
                .map_err(|_| super::failure(super::FirewallErrorCode::Disconnected))?;
            if let Some(error) = envelope.error {
                return Err(error);
            }
            Ok(envelope.value.unwrap_or(Value::Null))
        }
        #[cfg(not(target_os = "macos"))]
        {
            if request["op"] == "status" {
                Ok(json!(super::FirewallStatus::not_bundled()))
            } else {
                Err(super::failure(super::FirewallErrorCode::NotBundled))
            }
        }
    }
    fn request_typed_bytes(&self, request: &Value) -> Option<Result<Vec<u8>, AppError>> {
        #[cfg(target_os = "macos")]
        {
            Some(Self::invoke_raw(request))
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = request;
            None
        }
    }
    fn disconnect(&self) {
        #[cfg(target_os = "macos")]
        {
            unsafe extern "C" {
                fn on_fw_disconnect();
            }
            unsafe { on_fw_disconnect() };
        }
    }
}

pub fn call_typed<T: DeserializeOwned>(bridge: &dyn Bridge, request: Value) -> Result<T, AppError> {
    if let Some(raw) = bridge.request_typed_bytes(&request) {
        let bytes = raw?;
        let envelope: TypedEnvelope<T> = serde_json::from_slice(&bytes)
            .map_err(|_| super::failure(super::FirewallErrorCode::Disconnected))?;
        if let Some(error) = envelope.error {
            return Err(error);
        }
        if let Some(value) = envelope.value {
            return Ok(value);
        }
        return serde_json::from_value(Value::Null)
            .map_err(|_| super::failure(super::FirewallErrorCode::Disconnected));
    }
    serde_json::from_value(bridge.request(request)?)
        .map_err(|_| super::failure(super::FirewallErrorCode::Disconnected))
}

pub fn status(bridge: &dyn Bridge) -> Result<super::FirewallStatus, AppError> {
    call_typed(bridge, json!({"op":"status"}))
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TypedBytesBridge(Vec<u8>);
    impl Bridge for TypedBytesBridge {
        fn request(&self, _: Value) -> Result<Value, AppError> {
            unreachable!("fast path must use request_typed_bytes")
        }
        fn request_typed_bytes(&self, _: &Value) -> Option<Result<Vec<u8>, AppError>> {
            Some(Ok(self.0.clone()))
        }
        fn disconnect(&self) {}
    }

    #[test]
    fn call_typed_accepts_null_value_for_unit_and_json_value_and_rejects_non_nullable() {
        let bridge = TypedBytesBridge(br#"{"value":null,"error":null}"#.to_vec());
        assert_eq!(
            call_typed::<()>(&bridge, json!({"op":"rule_delete"})),
            Ok(())
        );
        assert_eq!(
            call_typed::<Value>(&bridge, json!({"op":"open_approval"})),
            Ok(Value::Null)
        );
        let err = call_typed::<super::super::FirewallStatus>(&bridge, json!({"op":"status"}))
            .expect_err("non-nullable struct must fail on null value");
        assert_eq!(err.code, "E_FW_DISCONNECTED");
    }
}
