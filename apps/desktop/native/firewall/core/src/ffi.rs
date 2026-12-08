// SPDX-License-Identifier: GPL-3.0-only
use crate::{
    engine::{Engine, Resolution},
    types::FirewallErrorCode,
};
use serde::Serialize;
use std::{
    ffi::{CStr, CString, c_char},
    sync::{Mutex, OnceLock},
};

static ENGINE: OnceLock<Mutex<Engine>> = OnceLock::new();

#[derive(Serialize)]
struct FfiOk<'a, T: Serialize> {
    value: T,
    error: Option<()>,
    resolutions: &'a [Resolution],
}

#[derive(Serialize)]
struct FfiErrorBody {
    code: FirewallErrorCode,
    message: &'static str,
    detail: Option<()>,
}

#[derive(Serialize)]
struct FfiErr<'a> {
    value: Option<()>,
    error: FfiErrorBody,
    resolutions: &'a [Resolution],
}

impl Engine {
    pub(crate) fn ffi_call_bytes(&mut self, request: &[u8]) -> Option<Vec<u8>> {
        let result = self.request_slice(request);
        let resolutions = std::mem::take(&mut self.resolutions);
        match result {
            Ok(reply) => {
                let view = self.rpc_view(&reply);
                serde_json::to_vec(&FfiOk {
                    value: view,
                    error: None,
                    resolutions: &resolutions,
                })
                .ok()
            }
            Err(code) => serde_json::to_vec(&FfiErr {
                value: None,
                error: FfiErrorBody {
                    code,
                    message: "firewall_request",
                    detail: None,
                },
                resolutions: &resolutions,
            })
            .ok(),
        }
    }
}

/// # Safety
/// `request` must point to a NUL-terminated UTF-8 buffer for the duration of this call.
/// The returned buffer must be released exactly once with `on_fw_core_free`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn on_fw_core_call(request: *const c_char) -> *mut c_char {
    if request.is_null() {
        return std::ptr::null_mut();
    }
    std::panic::catch_unwind(|| {
        let request = unsafe { CStr::from_ptr(request) }.to_bytes();
        if request.len() > 320 * 1024 * 1024 {
            return std::ptr::null_mut();
        }
        let Ok(mut engine) = ENGINE.get_or_init(|| Mutex::new(Engine::default())).lock() else {
            return std::ptr::null_mut();
        };
        engine
            .ffi_call_bytes(request)
            .and_then(|bytes| CString::new(bytes).ok())
            .map(CString::into_raw)
            .unwrap_or(std::ptr::null_mut())
    })
    .unwrap_or(std::ptr::null_mut())
}

/// # Safety
/// `value` must be NULL or a live pointer returned by `on_fw_core_call`, used once.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn on_fw_core_free(value: *mut c_char) {
    if !value.is_null() {
        drop(unsafe { CString::from_raw(value) });
    }
}
