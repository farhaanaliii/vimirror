pub mod server;
pub mod session_log;

use std::ffi::{c_char, CStr, CString};
use std::net::IpAddr;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::PathBuf;
use std::thread::JoinHandle;

use server::{json_escape, Config, Server, ServerHandle};

pub struct ViMirrorCoreServer {
    handle: ServerHandle,
    thread: Option<JoinHandle<std::io::Result<()>>>,
    log_path: Option<PathBuf>,
}

#[no_mangle]
pub extern "C" fn vimirror_core_abi_version() -> u32 {
    2
}

/// # Safety
/// String pointers must be valid null-terminated UTF-8 or null. `log_path` may be null for no session log file. `out_server` must point to writable storage. `error` must point to `error_len` writable bytes or be null.
#[no_mangle]
pub unsafe extern "C" fn vimirror_core_start(
    bind: *const c_char,
    port: u16,
    web_dir: *const c_char,
    log_path: *const c_char,
    out_server: *mut *mut ViMirrorCoreServer,
    error: *mut c_char,
    error_len: usize,
) -> i32 {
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
    let log_path = match read_optional_string(log_path, "session log path") {
        Ok(log_path) => log_path.map(PathBuf::from),
        Err(message) => {
            write_error(error, error_len, &message);
            return 1;
        }
    };

    if let Some(path) = &log_path {
        session_log::install_panic_hook(path.clone());
    }

    // A panic must never unwind across the C boundary. The panic hook has
    // already written the details to the session log when one is set.
    match catch_unwind(AssertUnwindSafe(|| start_server(&bind, port, web_dir, log_path))) {
        Ok(Ok(server)) => {
            *out_server = Box::into_raw(Box::new(server));
            0
        }
        Ok(Err(message)) => {
            write_error(error, error_len, &message);
            1
        }
        Err(_) => {
            write_error(error, error_len, "ViMirror core panicked while starting. See the session log.");
            1
        }
    }
}

fn start_server(bind: &str, port: u16, web_dir: String, log_path: Option<PathBuf>) -> Result<ViMirrorCoreServer, String> {
    let bind = bind.parse::<IpAddr>().map_err(|_| format!("invalid bind address: {bind}"))?;

    if port == 0 {
        return Err("port must be between 1 and 65535".to_string());
    }

    let mut config = Config::new(bind, port);
    config.web_dir = PathBuf::from(web_dir);
    config.log_path = log_path.clone();
    let server = Server::bind(config).map_err(|bind_error| format!("could not bind {bind}:{port} - {bind_error}"))?;
    let handle = server.handle().map_err(|handle_error| format!("could not start ViMirror core - {handle_error}"))?;
    let thread_log_path = log_path.clone();
    let thread = std::thread::Builder::new()
        .name("vimirror-core-server".to_string())
        .spawn(move || {
            let result = server.run();

            if let (Err(run_error), Some(path)) = (&result, &thread_log_path) {
                session_log::append_line(path, "core", &format!("server thread ended with error: {run_error}"));
            }

            result
        })
        .map_err(|thread_error| {
            handle.shutdown();
            format!("could not start ViMirror core - {thread_error}")
        })?;

    Ok(ViMirrorCoreServer {
        handle,
        thread: Some(thread),
        log_path,
    })
}

/// # Safety
/// `server` must be null or a live handle returned by `vimirror_core_start` that has not been stopped.
#[no_mangle]
pub unsafe extern "C" fn vimirror_core_snapshot_json(server: *mut ViMirrorCoreServer) -> *mut c_char {
    if server.is_null() {
        return std::ptr::null_mut();
    }

    match catch_unwind(AssertUnwindSafe(|| snapshot_json(&*server))) {
        Ok(json) => json,
        Err(_) => std::ptr::null_mut(),
    }
}

fn snapshot_json(server: &ViMirrorCoreServer) -> *mut c_char {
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
        let _ = catch_unwind(AssertUnwindSafe(|| drop(CString::from_raw(value))));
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
    let log_path = server.log_path.clone();
    let stopped = catch_unwind(AssertUnwindSafe(|| {
        server.handle.shutdown();

        match server.thread.take() {
            Some(thread) => thread.join().is_ok(),
            None => true,
        }
    }));

    if !matches!(stopped, Ok(true)) {
        if let Some(path) = &log_path {
            session_log::append_line(path, "core", "server thread panicked or stop failed. See the panic line above.");
        }
    }
}

unsafe fn read_string(value: *const c_char, label: &str) -> Result<String, String> {
    if value.is_null() {
        return Err(format!("{label} is null"));
    }

    CStr::from_ptr(value).to_str().map(|value| value.to_string()).map_err(|_| format!("{label} is not valid UTF-8"))
}

unsafe fn read_optional_string(value: *const c_char, label: &str) -> Result<Option<String>, String> {
    if value.is_null() {
        return Ok(None);
    }

    read_string(value, label).map(Some)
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
        assert_eq!(vimirror_core_abi_version(), 2);
        let bind = CString::new("127.0.0.1").unwrap();
        let web_dir = CString::new("web").unwrap();
        let mut server = std::ptr::null_mut();
        let mut error = vec![0u8; 256];
        let result = unsafe { vimirror_core_start(bind.as_ptr(), 0, web_dir.as_ptr(), std::ptr::null(), &mut server, error.as_mut_ptr().cast::<c_char>(), error.len()) };
        assert_eq!(result, 1);
        assert!(server.is_null());
    }

    #[test]
    fn ffi_server_logs_to_the_session_log_file() {
        let dir = std::env::temp_dir().join(format!("vimirror-ffi-log-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let log_path = dir.join("vimirror.log");
        std::fs::write(&log_path, "manager header\n").unwrap();
        let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let bind = CString::new("127.0.0.1").unwrap();
        let web_dir = CString::new("web").unwrap();
        let log_path_c = CString::new(log_path.to_str().unwrap()).unwrap();
        let mut server = std::ptr::null_mut();
        let mut error = vec![0u8; 256];
        let result = unsafe {
            vimirror_core_start(
                bind.as_ptr(),
                port,
                web_dir.as_ptr(),
                log_path_c.as_ptr(),
                &mut server,
                error.as_mut_ptr().cast::<c_char>(),
                error.len(),
            )
        };
        assert_eq!(result, 0, "start error: {}", unsafe { CStr::from_ptr(error.as_ptr().cast::<c_char>()) }.to_string_lossy());
        assert!(!server.is_null());

        std::thread::sleep(std::time::Duration::from_millis(100));
        let snapshot = unsafe { vimirror_core_snapshot_json(server) };
        assert!(!snapshot.is_null());
        unsafe { vimirror_core_free_string(snapshot) };
        unsafe { vimirror_core_stop(server) };

        let text = std::fs::read_to_string(&log_path).unwrap();
        assert!(text.starts_with("manager header\n"), "log text: {text}");
        assert!(text.contains("[core] listening on http://127.0.0.1:"), "log text: {text}");
        assert!(text.contains("[core] stopped"), "log text: {text}");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
