use std::ffi::{c_char, c_void, CStr, CString};
use std::net::IpAddr;
use std::path::{Path, PathBuf};

use libloading::{Library, Symbol};
use serde::Deserialize;

#[derive(Debug, Clone, Deserialize)]
pub struct LogEntry {
    pub elapsed_secs: u64,
    pub message: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct RoomSnapshot {
    pub code: String,
    pub host: Option<String>,
    pub viewer: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CoreSnapshot {
    pub running: bool,
    pub connections: usize,
    pub rooms: Vec<RoomSnapshot>,
    pub logs: Vec<LogEntry>,
}

type AbiVersion = unsafe extern "C" fn() -> u32;
type Start = unsafe extern "C" fn(*const c_char, u16, *const c_char, *const c_char, *mut *mut c_void, *mut c_char, usize) -> i32;
type SnapshotJson = unsafe extern "C" fn(*mut c_void) -> *mut c_char;
type FreeString = unsafe extern "C" fn(*mut c_char);
type Stop = unsafe extern "C" fn(*mut c_void);

pub struct CoreServer {
    server: *mut c_void,
    snapshot_json: SnapshotJson,
    free_string: FreeString,
    stop: Stop,
    _library: Library,
}

impl CoreServer {
    pub fn start(bind: IpAddr, port: u16, web_dir: &Path, log_path: Option<&Path>) -> Result<CoreServer, String> {
        let library_path = find_core_library().ok_or_else(|| format!("{} not found beside ViMirror. Reinstall ViMirror or rebuild the core library.", core_library_name()))?;
        let library = unsafe { Library::new(&library_path) }.map_err(|error| format!("Could not load {} - {error}", library_path.display()))?;
        let abi_version: AbiVersion = load_symbol(&library, b"vimirror_core_abi_version\0")?;
        let start: Start = load_symbol(&library, b"vimirror_core_start\0")?;
        let snapshot_json: SnapshotJson = load_symbol(&library, b"vimirror_core_snapshot_json\0")?;
        let free_string: FreeString = load_symbol(&library, b"vimirror_core_free_string\0")?;
        let stop: Stop = load_symbol(&library, b"vimirror_core_stop\0")?;
        let abi = unsafe { abi_version() };

        if abi != 2 {
            return Err(format!("{} has ABI version {abi}, ViMirror needs version 2. Reinstall ViMirror.", library_path.display()));
        }

        let bind = CString::new(bind.to_string()).map_err(|_| "bind address is invalid".to_string())?;
        let web_dir = CString::new(web_dir.to_string_lossy().into_owned()).map_err(|_| "web folder path is invalid".to_string())?;
        let log_path = match log_path {
            Some(log_path) => Some(CString::new(log_path.to_string_lossy().into_owned()).map_err(|_| "session log path is invalid".to_string())?),
            None => None,
        };
        let log_path_ptr = match &log_path {
            Some(log_path) => log_path.as_ptr(),
            None => std::ptr::null(),
        };
        let mut server = std::ptr::null_mut();
        let mut error = vec![0u8; 512];
        let result = unsafe { start(bind.as_ptr(), port, web_dir.as_ptr(), log_path_ptr, &mut server, error.as_mut_ptr().cast::<c_char>(), error.len()) };

        if result != 0 || server.is_null() {
            let message = unsafe { CStr::from_ptr(error.as_ptr().cast::<c_char>()) }.to_string_lossy().into_owned();
            return Err(if message.is_empty() { "ViMirror core could not start".to_string() } else { message });
        }

        Ok(CoreServer {
            server,
            snapshot_json,
            free_string,
            stop,
            _library: library,
        })
    }

    pub fn snapshot(&self) -> Result<CoreSnapshot, String> {
        let raw = unsafe { (self.snapshot_json)(self.server) };

        if raw.is_null() {
            return Err("ViMirror core returned no status".to_string());
        }

        let json = unsafe { CStr::from_ptr(raw) }.to_string_lossy().into_owned();
        unsafe { (self.free_string)(raw) };
        serde_json::from_str(&json).map_err(|error| format!("ViMirror core status is invalid - {error}"))
    }
}

impl Drop for CoreServer {
    fn drop(&mut self) {
        if !self.server.is_null() {
            unsafe { (self.stop)(self.server) };
            self.server = std::ptr::null_mut();
        }
    }
}

fn load_symbol<T: Copy>(library: &Library, name: &[u8]) -> Result<T, String> {
    let symbol: Symbol<T> = unsafe { library.get(name) }.map_err(|error| format!("ViMirror core library is missing {} - {error}", String::from_utf8_lossy(name)))?;
    Ok(*symbol)
}

pub fn core_library_name() -> &'static str {
    if cfg!(windows) {
        "vimirror_core.dll"
    } else if cfg!(target_os = "macos") {
        "libvimirror_core.dylib"
    } else {
        "libvimirror_core.so"
    }
}

fn find_core_library() -> Option<PathBuf> {
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|path| path.parent().map(|parent| parent.to_path_buf()))
        .unwrap_or_else(|| PathBuf::from("."));
    let name = core_library_name();
    let candidates = vec![
        exe_dir.join(name),
        exe_dir.join("../lib/vimirror").join(name),
        PathBuf::from("target/release").join(name),
        PathBuf::from("target/debug").join(name),
    ];
    candidates.into_iter().find(|path| path.exists())
}
