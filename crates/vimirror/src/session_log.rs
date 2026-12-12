use std::ffi::OsString;
use std::fs::{File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::crash_handler;

static LOG_PATH: OnceLock<PathBuf> = OnceLock::new();
static LOG_FILE: Mutex<Option<File>> = Mutex::new(None);

// One session log file per launch: truncated here, then every manager and
// core server line appends to it until the process ends.
pub fn init() -> Result<PathBuf, String> {
    let path = log_path()?;
    let _ = LOG_PATH.set(path.clone());
    install_panic_hook();
    crash_handler::install(&path);
    let file = create_truncated(&path)?;
    *lock_file() = Some(file);
    write(
        "manager",
        &format!("ViMirror {} session started on {} {}", env!("CARGO_PKG_VERSION"), std::env::consts::OS, std::env::consts::ARCH),
    );
    write("manager", &format!("session log: {}", path.display()));

    if let Ok(exe) = std::env::current_exe() {
        write("manager", &format!("program: {}", exe.display()));
    }

    Ok(path)
}

pub fn path() -> Option<PathBuf> {
    LOG_PATH.get().cloned()
}

pub fn write(source: &str, message: &str) {
    let line = format!("[{}] [{}] {}\n", format_utc(unix_now()), source, message);
    let mut file = lock_file();

    if let Some(file) = file.as_mut() {
        let _ = file.write_all(line.as_bytes());
        let _ = file.flush();
    }
}

pub fn open_in_editor() -> Result<(), String> {
    let path = path().ok_or_else(|| "The session log is not available. ViMirror could not create it at startup.".to_string())?;

    if !path.exists() {
        return Err(format!("The session log {} does not exist. ViMirror could not create it at startup.", path.display()));
    }

    if let Some(file) = lock_file().as_mut() {
        let _ = file.flush();
    }

    let (program, args) = editor_command(&path);
    Command::new(program)
        .args(&args)
        .spawn()
        .map(|_| ())
        .map_err(|error| format!("Could not open the session log in {program} - {error}"))
}

fn lock_file() -> MutexGuard<'static, Option<File>> {
    match LOG_FILE.lock() {
        Ok(file) => file,
        Err(poisoned) => poisoned.into_inner(),
    }
}

fn create_truncated(path: &Path) -> Result<File, String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| format!("Could not create {} - {error}", parent.display()))?;
    }

    // Truncate first, then reopen in append mode: the core DLL and the panic
    // hook append through their own handles, and a plain write handle would
    // keep a stale offset and overwrite the start of their lines.
    File::create(path).map_err(|error| format!("Could not create the session log {} - {error}", path.display()))?;
    OpenOptions::new()
        .append(true)
        .open(path)
        .map_err(|error| format!("Could not open the session log {} - {error}", path.display()))
}

// The hook appends through a fresh handle instead of LOG_FILE: the panicking
// thread may hold that mutex, and the hook must never deadlock or panic.
fn install_panic_hook() {
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        if let Some(path) = LOG_PATH.get() {
            let line = format!("[{}] [panic] {}\n", format_utc(unix_now()), panic_message(info));

            if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(path) {
                let _ = file.write_all(line.as_bytes());
                let _ = file.flush();
            }
        }

        previous(info);
    }));
}

fn panic_message(info: &std::panic::PanicHookInfo<'_>) -> String {
    let thread = std::thread::current();
    let thread_name = thread.name().unwrap_or("unnamed");
    let location = match info.location() {
        Some(location) => format!("{}:{}:{}", location.file(), location.line(), location.column()),
        None => "unknown location".to_string(),
    };
    let payload = if let Some(message) = info.payload().downcast_ref::<&str>() {
        message.to_string()
    } else if let Some(message) = info.payload().downcast_ref::<String>() {
        message.clone()
    } else {
        "non-string panic payload".to_string()
    };
    let backtrace = std::backtrace::Backtrace::force_capture();
    let mut message = format!("manager thread '{thread_name}' panicked at {location}: {payload}");

    if backtrace.status() == std::backtrace::BacktraceStatus::Captured {
        message.push_str(&format!("\nbacktrace:\n{backtrace}"));
    }

    message
}

fn log_path() -> Result<PathBuf, String> {
    #[cfg(windows)]
    {
        windows_log_path(std::env::var_os("LOCALAPPDATA"))
    }
    #[cfg(target_os = "macos")]
    {
        macos_log_path(std::env::var_os("HOME"))
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        linux_log_path(std::env::var_os("XDG_STATE_HOME"), std::env::var_os("HOME"))
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
fn windows_log_path(local_app_data: Option<OsString>) -> Result<PathBuf, String> {
    match local_app_data {
        Some(local_app_data) => Ok(PathBuf::from(local_app_data).join("ViMirror").join("vimirror.log")),
        None => Err("LOCALAPPDATA is not set, so ViMirror cannot place its session log.".to_string()),
    }
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn macos_log_path(home: Option<OsString>) -> Result<PathBuf, String> {
    match home {
        Some(home) => Ok(PathBuf::from(home).join("Library/Logs/ViMirror/vimirror.log")),
        None => Err("HOME is not set, so ViMirror cannot place its session log.".to_string()),
    }
}

#[cfg_attr(any(windows, target_os = "macos"), allow(dead_code))]
fn linux_log_path(xdg_state_home: Option<OsString>, home: Option<OsString>) -> Result<PathBuf, String> {
    if let Some(xdg_state_home) = xdg_state_home {
        return Ok(PathBuf::from(xdg_state_home).join("vimirror/vimirror.log"));
    }

    match home {
        Some(home) => Ok(PathBuf::from(home).join(".local/state/vimirror/vimirror.log")),
        None => Err("Neither XDG_STATE_HOME nor HOME is set, so ViMirror cannot place its session log.".to_string()),
    }
}

fn editor_command(path: &Path) -> (&'static str, Vec<OsString>) {
    #[cfg(windows)]
    {
        ("notepad.exe", vec![path.as_os_str().to_os_string()])
    }
    #[cfg(target_os = "macos")]
    {
        ("open", vec![path.as_os_str().to_os_string()])
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        ("xdg-open", vec![path.as_os_str().to_os_string()])
    }
}

fn unix_now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|duration| duration.as_secs()).unwrap_or(0)
}

fn format_utc(unix_secs: u64) -> String {
    let days = (unix_secs / 86_400) as i64;
    let day_secs = unix_secs % 86_400;
    let shifted = days + 719_468;
    let era = shifted / 146_097;
    let day_of_era = shifted % 146_097;
    let year_of_era = (day_of_era - day_of_era / 1_460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_prime = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * month_prime + 2) / 5 + 1;
    let month = if month_prime < 10 { month_prime + 3 } else { month_prime - 9 };
    let year = year_of_era + era * 400 + if month <= 2 { 1 } else { 0 };

    format!("{year:04}-{month:02}-{day:02} {:02}:{:02}:{:02} UTC", day_secs / 3_600, day_secs % 3_600 / 60, day_secs % 60)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_platform_log_paths() {
        assert_eq!(
            windows_log_path(Some(OsString::from("C:\\Users\\farhan\\AppData\\Local"))).unwrap(),
            PathBuf::from("C:\\Users\\farhan\\AppData\\Local/ViMirror/vimirror.log")
        );
        assert!(windows_log_path(None).is_err());
        assert_eq!(
            macos_log_path(Some(OsString::from("/Users/farhan"))).unwrap(),
            PathBuf::from("/Users/farhan/Library/Logs/ViMirror/vimirror.log")
        );
        assert!(macos_log_path(None).is_err());
        assert_eq!(
            linux_log_path(Some(OsString::from("/home/farhan/.local/state")), None).unwrap(),
            PathBuf::from("/home/farhan/.local/state/vimirror/vimirror.log")
        );
        assert_eq!(
            linux_log_path(None, Some(OsString::from("/home/farhan"))).unwrap(),
            PathBuf::from("/home/farhan/.local/state/vimirror/vimirror.log")
        );
        assert!(linux_log_path(None, None).is_err());
    }

    #[test]
    fn create_truncated_overwrites_previous_session() {
        let dir = std::env::temp_dir().join(format!("vimirror-manager-log-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let path = dir.join("ViMirror/vimirror.log");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, "previous session line\n").unwrap();

        let mut file = create_truncated(&path).unwrap();
        file.write_all(b"new session line\n").unwrap();
        drop(file);

        assert_eq!(std::fs::read_to_string(&path).unwrap(), "new session line\n");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn manager_writes_do_not_overwrite_lines_appended_by_other_handles() {
        let dir = std::env::temp_dir().join(format!("vimirror-manager-log-append-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let path = dir.join("vimirror.log");
        let mut manager_file = create_truncated(&path).unwrap();
        manager_file.write_all(b"manager first\n").unwrap();
        manager_file.flush().unwrap();

        let mut core_file = OpenOptions::new().create(true).append(true).open(&path).unwrap();
        core_file.write_all(b"core line appended through its own handle\n").unwrap();
        drop(core_file);
        manager_file.write_all(b"manager second\n").unwrap();
        drop(manager_file);

        assert_eq!(std::fs::read_to_string(&path).unwrap(), "manager first\ncore line appended through its own handle\nmanager second\n");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn editor_command_matches_platform() {
        let (program, args) = editor_command(Path::new("/tmp/vimirror.log"));
        let expected = if cfg!(windows) {
            "notepad.exe"
        } else if cfg!(target_os = "macos") {
            "open"
        } else {
            "xdg-open"
        };
        assert_eq!(program, expected);
        assert_eq!(args, vec![OsString::from("/tmp/vimirror.log")]);
    }

    #[test]
    fn formats_utc_timestamps() {
        assert_eq!(format_utc(0), "1970-01-01 00:00:00 UTC");
        assert_eq!(format_utc(951_868_799), "2000-02-29 23:59:59 UTC");
        assert_eq!(format_utc(1_797_073_496), "2026-12-12 11:04:56 UTC");
    }
}
