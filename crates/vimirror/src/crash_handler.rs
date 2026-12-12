use std::path::Path;

// Crash handlers run in a broken process, so they only format into a stack
// buffer and write with raw OS calls. No allocation, no locks, no Rust
// runtime services. The normal timestamped lines before the crash line give
// the context, the crash line itself stays minimal on purpose.
pub fn install(path: &Path) {
    install_platform(path);
}

struct LineBuffer {
    bytes: [u8; 192],
    len: usize,
}

impl LineBuffer {
    fn new() -> LineBuffer {
        LineBuffer { bytes: [0; 192], len: 0 }
    }

    fn push(&mut self, text: &[u8]) {
        let count = text.len().min(self.bytes.len() - self.len);
        self.bytes[self.len..self.len + count].copy_from_slice(&text[..count]);
        self.len += count;
    }

    fn push_hex(&mut self, value: u64, digits: usize) {
        self.push(b"0x");

        for index in (0..digits).rev() {
            let nibble = (value >> (index * 4)) & 0xF;
            self.push(&[if nibble < 10 { b'0' + nibble as u8 } else { b'A' + (nibble - 10) as u8 }]);
        }
    }

    fn as_bytes(&self) -> &[u8] {
        &self.bytes[..self.len]
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
fn windows_crash_line(code: u32, address: usize) -> LineBuffer {
    let name: &[u8] = match code {
        0xC000_0005 => b"access violation",
        0xC000_001D => b"illegal instruction",
        0xC000_0094 => b"integer divide by zero",
        0xC000_00FD => b"stack overflow",
        0xC000_0409 => b"stack buffer overrun or fail fast",
        0x8000_0003 => b"breakpoint",
        0xE06D_7363 => b"C++ or Rust exception",
        _ => b"unknown exception",
    };
    let mut line = LineBuffer::new();
    line.push(b"[crash] unhandled Windows exception ");
    line.push_hex(code as u64, 8);
    line.push(b" (");
    line.push(name);
    line.push(b") at ");
    line.push_hex(address as u64, 16);
    line.push(b"\n");
    line
}

#[cfg(target_os = "macos")]
const SIGBUS_NUMBER: i32 = 10;
#[cfg(not(target_os = "macos"))]
const SIGBUS_NUMBER: i32 = 7;

#[cfg_attr(not(unix), allow(dead_code))]
fn signal_crash_line(signum: i32) -> LineBuffer {
    let name: &[u8] = match signum {
        4 => b"SIGILL",
        6 => b"SIGABRT",
        value if value == SIGBUS_NUMBER => b"SIGBUS",
        8 => b"SIGFPE",
        11 => b"SIGSEGV",
        _ => b"fatal signal",
    };
    let mut line = LineBuffer::new();
    line.push(b"[crash] fatal signal ");
    line.push(name);
    line.push(b" (");
    line.push(&[b'0' + (signum / 10) as u8, b'0' + (signum % 10) as u8]);
    line.push(b")\n");
    line
}

#[cfg(windows)]
fn install_platform(path: &Path) {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::OnceLock;

    static LOG_PATH_WIDE: OnceLock<Vec<u16>> = OnceLock::new();
    static PREVIOUS_FILTER: AtomicUsize = AtomicUsize::new(0);

    #[repr(C)]
    struct ExceptionRecord {
        code: u32,
        flags: u32,
        record: *mut ExceptionRecord,
        address: *mut std::ffi::c_void,
    }

    #[repr(C)]
    struct ExceptionPointers {
        record: *mut ExceptionRecord,
        context: *mut std::ffi::c_void,
    }

    type UnhandledExceptionFilter = unsafe extern "system" fn(*mut ExceptionPointers) -> i32;

    #[link(name = "kernel32")]
    extern "system" {
        fn SetUnhandledExceptionFilter(filter: Option<UnhandledExceptionFilter>) -> Option<UnhandledExceptionFilter>;
        fn CreateFileW(name: *const u16, access: u32, share: u32, security: *mut std::ffi::c_void, disposition: u32, flags: u32, template: *mut std::ffi::c_void) -> *mut std::ffi::c_void;
        fn WriteFile(file: *mut std::ffi::c_void, buffer: *const u8, count: u32, written: *mut u32, overlapped: *mut std::ffi::c_void) -> i32;
        fn CloseHandle(handle: *mut std::ffi::c_void) -> i32;
    }

    unsafe extern "system" fn filter(pointers: *mut ExceptionPointers) -> i32 {
        if !pointers.is_null() && !(*pointers).record.is_null() {
            let record = &*(*pointers).record;
            let line = windows_crash_line(record.code, record.address as usize);

            if let Some(path) = LOG_PATH_WIDE.get() {
                // FILE_APPEND_DATA with OPEN_ALWAYS: every write lands at the
                // end of the session log without seeking.
                let file = CreateFileW(path.as_ptr(), 0x0004, 0x0007, std::ptr::null_mut(), 4, 0x80, std::ptr::null_mut());

                if file as isize != -1 {
                    let mut written = 0u32;
                    WriteFile(file, line.as_bytes().as_ptr(), line.as_bytes().len() as u32, &mut written, std::ptr::null_mut());
                    CloseHandle(file);
                }
            }
        }

        let previous = PREVIOUS_FILTER.load(Ordering::SeqCst);

        if previous != 0 {
            let previous_filter: UnhandledExceptionFilter = std::mem::transmute(previous);
            return previous_filter(pointers);
        }

        // EXCEPTION_CONTINUE_SEARCH: Windows crash reporting still runs.
        0
    }

    let wide: Vec<u16> = OsStr::new(path).encode_wide().chain(Some(0)).collect();
    let _ = LOG_PATH_WIDE.set(wide);
    let previous = unsafe { SetUnhandledExceptionFilter(Some(filter)) };

    if let Some(previous) = previous {
        PREVIOUS_FILTER.store(previous as usize, Ordering::SeqCst);
    }
}

#[cfg(unix)]
fn install_platform(path: &Path) {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    use std::sync::OnceLock;

    static LOG_PATH_C: OnceLock<CString> = OnceLock::new();

    #[cfg(target_os = "macos")]
    const OPEN_FLAGS: i32 = 0x0001 | 0x0200 | 0x0008;
    #[cfg(not(target_os = "macos"))]
    const OPEN_FLAGS: i32 = 0o0001 | 0o0100 | 0o2000;

    extern "C" {
        fn signal(signum: i32, handler: usize) -> usize;
        fn open(path: *const std::ffi::c_char, flags: i32, ...) -> i32;
        fn write(fd: i32, buffer: *const std::ffi::c_void, count: usize) -> isize;
        fn close(fd: i32) -> i32;
        fn raise(signum: i32) -> i32;
    }

    // open, write, close, signal, and raise are async-signal-safe. The
    // default handler is restored and the signal re-raised so the process
    // still dies with the original signal after logging.
    extern "C" fn handler(signum: i32) {
        let line = signal_crash_line(signum);

        if let Some(path) = LOG_PATH_C.get() {
            unsafe {
                let fd = open(path.as_ptr(), OPEN_FLAGS, 0o644);

                if fd >= 0 {
                    write(fd, line.as_bytes().as_ptr().cast::<std::ffi::c_void>(), line.as_bytes().len());
                    close(fd);
                }

                signal(signum, 0);
                raise(signum);
            }
        }
    }

    let Ok(path_c) = CString::new(path.as_os_str().as_bytes()) else {
        return;
    };
    let _ = LOG_PATH_C.set(path_c);

    for signum in [4, 6, SIGBUS_NUMBER, 8, 11] {
        unsafe { signal(signum, handler as *const () as usize) };
    }
}

#[cfg(not(any(windows, unix)))]
fn install_platform(_path: &Path) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_windows_crash_line() {
        let line = windows_crash_line(0xC000_0005, 0x0000_7FF6_1234_5678);
        assert_eq!(line.as_bytes(), b"[crash] unhandled Windows exception 0xC0000005 (access violation) at 0x00007FF612345678\n");
        let unknown = windows_crash_line(0x1234_5678, 0);
        assert_eq!(unknown.as_bytes(), b"[crash] unhandled Windows exception 0x12345678 (unknown exception) at 0x0000000000000000\n");
    }

    #[test]
    fn formats_signal_crash_line() {
        assert_eq!(signal_crash_line(11).as_bytes(), b"[crash] fatal signal SIGSEGV (11)\n");
        assert_eq!(signal_crash_line(6).as_bytes(), b"[crash] fatal signal SIGABRT (06)\n");
    }
}
