use std::ffi::c_void;
use std::io;
use windows_sys::Win32::Foundation::{GetLastError, ERROR_NOT_FOUND};
use windows_sys::Win32::Security::Credentials::{
    CredEnumerateW, CredFree, CredReadW, CREDENTIALW, CRED_TYPE_GENERIC,
};

use crate::cli::CredRevQuery;
use crate::cred_rev::{
    filetime_to_decimal, matches_suffix, normalize_entries, CredRevEntry, CredRevResponse,
};
use crate::win::util::{to_wide, win32_code_error};

struct CredGuard(*const c_void);

impl Drop for CredGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                CredFree(self.0);
            }
        }
    }
}

unsafe fn wide_ptr_to_string(ptr: *const u16) -> Option<String> {
    if ptr.is_null() {
        return None;
    }
    let mut len = 0usize;
    while *ptr.add(len) != 0 {
        len += 1;
    }
    if len == 0 {
        return None;
    }
    let slice = std::slice::from_raw_parts(ptr, len);
    Some(String::from_utf16_lossy(slice))
}

// Only TargetName, UserName, and LastWritten are read; CredentialBlob is never accessed.
unsafe fn extract_entry(cred: &CREDENTIALW) -> Option<CredRevEntry> {
    let target = wide_ptr_to_string(cred.TargetName)?;
    let user_name = wide_ptr_to_string(cred.UserName);
    let last_written = filetime_to_decimal(
        cred.LastWritten.dwLowDateTime,
        cred.LastWritten.dwHighDateTime,
    );
    Some(CredRevEntry {
        target,
        user_name,
        last_written,
    })
}

pub fn query_cred_rev(query: &CredRevQuery) -> io::Result<CredRevResponse> {
    match query {
        CredRevQuery::Exact(target) => query_exact(target),
        CredRevQuery::Suffix(suffix) => query_suffix(suffix),
    }
}

fn query_exact(target: &str) -> io::Result<CredRevResponse> {
    let wide = to_wide(target);
    let mut cred_ptr: *mut CREDENTIALW = std::ptr::null_mut();
    let ok = unsafe { CredReadW(wide.as_ptr(), CRED_TYPE_GENERIC, 0, &mut cred_ptr) };
    if ok == 0 {
        let code = unsafe { GetLastError() };
        if code == ERROR_NOT_FOUND {
            return Ok(CredRevResponse {
                entries: Vec::new(),
            });
        }
        return Err(win32_code_error("CredReadW", code));
    }
    let _guard = CredGuard(cred_ptr as *const c_void);
    let entry = unsafe { cred_ptr.as_ref().and_then(|c| extract_entry(c)) };
    Ok(normalize_entries(entry.into_iter().collect()))
}

fn query_suffix(suffix: &str) -> io::Result<CredRevResponse> {
    let mut count: u32 = 0;
    let mut creds_ptr: *mut *mut CREDENTIALW = std::ptr::null_mut();
    let ok = unsafe { CredEnumerateW(std::ptr::null(), 0, &mut count, &mut creds_ptr) };
    if ok == 0 {
        let code = unsafe { GetLastError() };
        if code == ERROR_NOT_FOUND {
            return Ok(CredRevResponse {
                entries: Vec::new(),
            });
        }
        return Err(win32_code_error("CredEnumerateW", code));
    }
    let _guard = CredGuard(creds_ptr as *const c_void);
    let mut entries = Vec::new();
    if !creds_ptr.is_null() {
        let list = unsafe { std::slice::from_raw_parts(creds_ptr, count as usize) };
        for &ptr in list {
            if ptr.is_null() {
                continue;
            }
            let cred = unsafe { &*ptr };
            if cred.Type != CRED_TYPE_GENERIC {
                continue;
            }
            if let Some(entry) = unsafe { extract_entry(cred) } {
                if matches_suffix(&entry.target, suffix) {
                    entries.push(entry);
                }
            }
        }
    }
    Ok(normalize_entries(entries))
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows_sys::Win32::Security::Credentials::{
        CredDeleteW, CredWriteW, CRED_PERSIST_SESSION,
    };

    struct TestCredCleanup(Vec<u16>);

    impl Drop for TestCredCleanup {
        fn drop(&mut self) {
            unsafe {
                CredDeleteW(self.0.as_ptr(), CRED_TYPE_GENERIC, 0);
            }
        }
    }

    #[test]
    fn reads_exact_and_suffix_metadata_without_exposing_secret_blob() {
        let pid = std::process::id();
        let suffix = format!(".FusaTestAuth-{pid}");
        let target = format!("slot-a{suffix}");
        let user = "test-account";
        let secret = b"TOP_SECRET_OAUTH_TOKEN_DO_NOT_LEAK";

        let mut wide_target = to_wide(&target);
        let mut wide_user = to_wide(user);
        let mut blob = secret.to_vec();

        let cred = CREDENTIALW {
            Flags: 0,
            Type: CRED_TYPE_GENERIC,
            TargetName: wide_target.as_mut_ptr(),
            Comment: std::ptr::null_mut(),
            LastWritten: Default::default(),
            CredentialBlobSize: blob.len() as u32,
            CredentialBlob: blob.as_mut_ptr(),
            Persist: CRED_PERSIST_SESSION,
            AttributeCount: 0,
            Attributes: std::ptr::null_mut(),
            TargetAlias: std::ptr::null_mut(),
            UserName: wide_user.as_mut_ptr(),
        };

        let written = unsafe { CredWriteW(&cred, 0) };
        assert_ne!(written, 0, "CredWriteW should succeed");
        let _cleanup = TestCredCleanup(wide_target);

        let exact = query_cred_rev(&CredRevQuery::Exact(target.clone())).expect("exact query");
        assert_eq!(exact.entries.len(), 1);
        assert_eq!(exact.entries[0].target, target);
        assert_eq!(exact.entries[0].user_name.as_deref(), Some(user));
        assert!(exact.entries[0].last_written.parse::<u64>().unwrap_or(0) > 0);
        let exact_json = serde_json::to_string(&exact).expect("serialize exact");
        assert!(!exact_json.contains("TOP_SECRET_OAUTH_TOKEN_DO_NOT_LEAK"));

        let by_suffix = query_cred_rev(&CredRevQuery::Suffix(suffix)).expect("suffix query");
        assert_eq!(by_suffix.entries.len(), 1);
        assert_eq!(by_suffix.entries[0].target, target);

        let missing =
            query_cred_rev(&CredRevQuery::Exact(format!("fusa-missing-{pid}"))).expect("missing");
        assert!(missing.entries.is_empty());
    }
}
