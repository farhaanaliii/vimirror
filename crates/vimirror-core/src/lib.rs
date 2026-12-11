pub mod server;

use std::ffi::{c_char, CStr, CString};
use std::net::IpAddr;
use std::path::PathBuf;
use std::thread::JoinHandle;

use server::{json_escape, Config, Server, ServerHandle};

pub struct ViMirrorCoreServer {
    handle: ServerHandle,
    thread: Option<JoinHandle<std::io::Result<()>>>,
}

#[no_mangle]
pub extern "C" fn vimirror_core_abi_version() -> u32 {
    1
}

/// # Safety
/// String pointers must be valid null-terminated UTF-8 or null. `out_server` must point to writable storage. `error` must point to `error_len` writable bytes or be null.
#[no_mangle]
pub unsafe extern "C" fn vimirror_core_start(bind: *const c_char, port: u16, web_dir: *const c_char, out_server: *mut *mut ViMirrorCoreServer, error: *mut c_char, error_len: usize) -> i32 {
    if out_server.is_null() {
        write_error(error, error_len, "output server pointer is null");
        return 1;
    }

    *out_server = std::ptr::null_mut();
    let bind = match read_string(bind, "bind address") {
        Ok(bind) => bind,
        Err(message) => {
            write_error(error, error_len, &message);
            return 1;
        }
    };
    let web_dir = match read_string(web_dir, "web folder") {
        Ok(web_dir) => web_dir,
        Err(message) => {
            write_error(error, error_len, &message);
            return 1;
        }
    };
    let bind = match bind.parse::<IpAddr>() {
        Ok(bind) => bind,
        Err(_) => {
            write_error(error, error_len, &format!("invalid bind address: {bind}"));
            return 1;
        }
    };

    if port == 0 {
        write_error(error, error_len, "port must be between 1 and 65535");
        return 1;
    }

    let mut config = Config::new(bind, port);
    config.web_dir = PathBuf::from(web_dir);
    let server = match Server::bind(config) {
        Ok(server) => server,
        Err(bind_error) => {
            write_error(error, error_len, &format!("could not bind {bind}:{port} - {bind_error}"));
            return 1;
        }
    };
    let handle = match server.handle() {
        Ok(handle) => handle,
        Err(handle_error) => {
            write_error(error, error_len, &format!("could not start ViMirror core - {handle_error}"));
            return 1;
        }
    };
    let thread = match std::thread::Builder::new().name("vimirror-core-server".to_string()).spawn(move || server.run()) {
        Ok(thread) => thread,
        Err(thread_error) => {
            handle.shutdown();
            write_error(error, error_len, &format!("could not start ViMirror core - {thread_error}"));
            return 1;
        }
    };

    *out_server = Box::into_raw(Box::new(ViMirrorCoreServer { handle, thread: Some(thread) }));
    0
}

/// # Safety
/// `server` must be null or a live handle returned by `vimirror_core_start` that has not been stopped.
#[no_mangle]
pub unsafe extern "C" fn vimirror_core_snapshot_json(server: *mut ViMirrorCoreServer) -> *mut c_char {
    if server.is_null() {
        return std::ptr::null_mut();
    }

    let server = &*server;
    let snapshot = server.handle.snapshot();
    let running = server.thread.as_ref().is_some_and(|thread| !thread.is_finished());
    let rooms: Vec<String> = snapshot
        .rooms
        .iter()
        .map(|room| {
            format!(
                "{{\"code\":\"{}\",\"host\":{},\"viewer\":{}}}",
                json_escape(&room.code),
                json_name(room.host.as_deref()),
                json_name(room.viewer.as_deref())
            )
        })
        .collect();
    let logs: Vec<String> = snapshot
        .logs
        .iter()
        .map(|entry| format!("{{\"elapsed_secs\":{},\"message\":\"{}\"}}", entry.elapsed_secs, json_escape(&entry.message)))
        .collect();
    let json = format!(
        "{{\"running\":{},\"instance\":\"{}\",\"address\":\"{}\",\"connections\":{},\"rooms\":[{}],\"logs\":[{}]}}",
        running,
        json_escape(&snapshot.instance_id),
        snapshot.address,
        snapshot.connections,
        rooms.join(","),
        logs.join(",")
    );

    match CString::new(json) {
        Ok(json) => json.into_raw(),
        Err(_) => std::ptr::null_mut(),
    }
}

/// # Safety
/// `value` must be null or a string returned by `vimirror_core_snapshot_json` that has not been freed.
#[no_mangle]
pub unsafe extern "C" fn vimirror_core_free_string(value: *mut c_char) {
    if !value.is_null() {
        drop(CString::from_raw(value));
    }
}

/// # Safety
/// `server` must be null or a live handle returned by `vimirror_core_start`. It must not be used after this call.
#[no_mangle]
pub unsafe extern "C" fn vimirror_core_stop(server: *mut ViMirrorCoreServer) {
    if server.is_null() {
        return;
    }

    let mut server = Box::from_raw(server);
    server.handle.shutdown();

    if let Some(thread) = server.thread.take() {
        let _ = thread.join();
    }
}

unsafe fn read_string(value: *const c_char, label: &str) -> Result<String, String> {
    if value.is_null() {
        return Err(format!("{label} is null"));
    }

    CStr::from_ptr(value).to_str().map(|value| value.to_string()).map_err(|_| format!("{label} is not valid UTF-8"))
}

fn json_name(name: Option<&str>) -> String {
    match name {
        Some(name) => format!("\"{}\"", json_escape(name)),
        None => "null".to_string(),
    }
}

unsafe fn write_error(error: *mut c_char, error_len: usize, message: &str) {
    if error.is_null() || error_len == 0 {
        return;
    }

    let bytes = message.as_bytes();
    let count = bytes.len().min(error_len - 1);
    std::ptr::copy_nonoverlapping(bytes.as_ptr(), error.cast::<u8>(), count);
    *error.add(count) = 0;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ffi_start_snapshot_stop() {
        assert_eq!(vimirror_core_abi_version(), 1);
        let bind = CString::new("127.0.0.1").unwrap();
        let web_dir = CString::new("web").unwrap();
        let mut server = std::ptr::null_mut();
        let mut error = vec![0u8; 256];
        let result = unsafe { vimirror_core_start(bind.as_ptr(), 0, web_dir.as_ptr(), &mut server, error.as_mut_ptr().cast::<c_char>(), error.len()) };
        assert_eq!(result, 1);
        assert!(server.is_null());
    }
}
