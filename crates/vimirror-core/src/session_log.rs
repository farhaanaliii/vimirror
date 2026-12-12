use std::fs::OpenOptions;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Once;
use std::time::{SystemTime, UNIX_EPOCH};

static PANIC_HOOK: Once = Once::new();

// Best effort by design: a failed log write must never break the server, and
// push_log has nowhere else to report it without recursing into itself.
pub fn append_line(path: &Path, source: &str, message: &str) {
    let line = format!("[{}] [{}] {}\n", format_utc(unix_now()), source, message);

    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(path) {
        let _ = file.write_all(line.as_bytes());
    }
}

// The core DLL has its own Rust runtime, so the manager panic hook never sees
// core thread panics. The first session log path wins for the process; the
// manager passes the same path on every start.
pub fn install_panic_hook(path: PathBuf) {
    PANIC_HOOK.call_once(|| {
        let previous = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            append_line(&path, "panic", &panic_message("core", info));
            previous(info);
        }));
    });
}

pub fn panic_message(owner: &str, info: &std::panic::PanicHookInfo<'_>) -> String {
    let thread = std::thread::current();
    let thread_name = thread.name().unwrap_or("unnamed");
    let location = match info.location() {
        Some(location) => format!("{}:{}:{}", location.file(), location.line(), location.column()),
        None => "unknown location".to_string(),
    };
    let backtrace = std::backtrace::Backtrace::force_capture();
    let mut message = format!("{owner} thread '{thread_name}' panicked at {location}: {}", panic_payload(info));

    if backtrace.status() == std::backtrace::BacktraceStatus::Captured {
        message.push_str(&format!("\nbacktrace:\n{backtrace}"));
    }

    message
}

pub fn panic_payload(info: &std::panic::PanicHookInfo<'_>) -> String {
    if let Some(message) = info.payload().downcast_ref::<&str>() {
        message.to_string()
    } else if let Some(message) = info.payload().downcast_ref::<String>() {
        message.clone()
    } else {
        "non-string panic payload".to_string()
    }
}

fn unix_now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|duration| duration.as_secs()).unwrap_or(0)
}

pub fn format_utc(unix_secs: u64) -> String {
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
    fn formats_utc_timestamps() {
        assert_eq!(format_utc(0), "1970-01-01 00:00:00 UTC");
        assert_eq!(format_utc(951_868_799), "2000-02-29 23:59:59 UTC");
        assert_eq!(format_utc(1_797_073_496), "2026-12-12 11:04:56 UTC");
    }

    #[test]
    fn append_line_creates_and_appends() {
        let dir = std::env::temp_dir().join(format!("vimirror-core-log-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("vimirror.log");

        append_line(&path, "core", "first line");
        append_line(&path, "panic", "second line");

        let text = std::fs::read_to_string(&path).unwrap();
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(lines.len(), 2);
        assert!(lines[0].ends_with("[core] first line"), "line: {}", lines[0]);
        assert!(lines[1].ends_with("[panic] second line"), "line: {}", lines[1]);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
