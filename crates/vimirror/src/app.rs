use std::net::{IpAddr, Ipv4Addr};
use std::path::{Path, PathBuf};
#[cfg(not(windows))]
use std::process::Command;
use std::time::{Duration, Instant};

use gpui::{ClipboardItem, Context, FocusHandle, KeyDownEvent, PathPromptOptions, Window};

use crate::core::{CoreServer, LogEntry, RoomSnapshot};
use crate::session_log;
use crate::settings::{load_settings, parse_bind, parse_port, save_settings, AppSettings};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EditTarget {
    Bind,
    Port,
}

pub struct ViMirrorApp {
    pub bind: IpAddr,
    pub port: u16,
    server: Option<CoreServer>,
    running: Option<AppSettings>,
    pub edit_target: Option<EditTarget>,
    pub edit_text: String,
    pub connections: usize,
    pub rooms: Vec<RoomSnapshot>,
    pub logs: Vec<LogEntry>,
    pub error: Option<String>,
    pub notice: Option<String>,
    pub copied: bool,
    pub show_about: bool,
    pub press_seq: u64,
    pub pressed: Option<&'static str>,
    pub started_at: Option<Instant>,
    focus: FocusHandle,
}

impl ViMirrorApp {
    pub fn new(cx: &mut Context<Self>, log_error: Option<String>) -> Self {
        let mut startup_errors = Vec::new();
        let settings = match load_settings() {
            Ok(settings) => settings,
            Err(message) => {
                startup_errors.push(message);
                AppSettings::default()
            }
        };

        if let Some(message) = log_error {
            startup_errors.push(message);
        }

        for message in &startup_errors {
            session_log::write("manager", &format!("error: {message}"));
        }

        let error = if startup_errors.is_empty() { None } else { Some(startup_errors.join(" ")) };
        let mut app = ViMirrorApp {
            bind: settings.bind,
            port: settings.port,
            server: None,
            running: None,
            edit_target: None,
            edit_text: String::new(),
            connections: 0,
            rooms: Vec::new(),
            logs: Vec::new(),
            error,
            notice: None,
            copied: false,
            show_about: false,
            press_seq: 0,
            pressed: None,
            started_at: None,
            focus: cx.focus_handle(),
        };
        session_log::write("manager", &format!("settings: bind {} port {}", app.bind, app.port));
        app.start();
        app.spawn_poll(cx);

        app
    }

    pub fn focus_handle(&self) -> FocusHandle {
        self.focus.clone()
    }

    pub fn is_running(&self) -> bool {
        self.server.is_some()
    }

    // Every manager error and notice lands in the session log. Identical
    // repeats are skipped so the status poll cannot spam the file.
    fn set_error(&mut self, message: String) {
        if self.error.as_deref() != Some(message.as_str()) {
            session_log::write("manager", &format!("error: {message}"));
        }

        self.error = Some(message);
    }

    fn set_notice(&mut self, message: String) {
        if self.notice.as_deref() != Some(message.as_str()) {
            session_log::write("manager", &message);
        }

        self.notice = Some(message);
    }

    pub fn settings(&self) -> AppSettings {
        AppSettings { bind: self.bind, port: self.port }
    }

    pub fn settings_mismatch(&self) -> bool {
        self.running.is_some_and(|running| running != self.settings())
    }

    pub fn server_url(&self) -> String {
        let settings = self.running.unwrap_or_else(|| self.settings());
        format!("ws://{}:{}", display_bind(settings.bind), settings.port)
    }

    pub fn configured_server_url(&self) -> String {
        format!("ws://{}:{}", display_bind(self.bind), self.port)
    }

    pub fn viewer_url(&self) -> String {
        let settings = self.running.unwrap_or_else(|| self.settings());
        format!("http://{}:{}/viewer", display_bind(settings.bind), settings.port)
    }

    pub fn uptime_label(&self) -> String {
        match self.started_at {
            Some(started_at) => format_elapsed(started_at.elapsed().as_secs()),
            None => "-".to_string(),
        }
    }

    fn spawn_poll(&self, cx: &mut Context<Self>) {
        cx.spawn(async move |this, cx| loop {
            cx.background_executor().timer(Duration::from_millis(500)).await;

            if this.update(cx, |app, cx| app.refresh(cx)).is_err() {
                break;
            }
        })
        .detach();
    }

    fn refresh(&mut self, cx: &mut Context<Self>) {
        if let Some(server) = &self.server {
            match server.snapshot() {
                Ok(snapshot) if snapshot.running => {
                    self.connections = snapshot.connections;
                    self.rooms = snapshot.rooms;
                    self.logs = snapshot.logs;
                }
                Ok(_) => {
                    self.server = None;
                    self.running = None;
                    self.started_at = None;
                    self.connections = 0;
                    self.rooms = Vec::new();
                    self.set_error("ViMirror core stopped. Check the bind address and port, then press Start.".to_string());
                }
                Err(message) => self.set_error(message),
            }
        }

        cx.notify();
    }

    pub fn start(&mut self) {
        if self.server.is_some() {
            return;
        }

        let web_dir = find_web_dir();
        session_log::write("manager", &format!("starting core server on {}:{} with web folder {}", self.bind, self.port, web_dir.display()));

        match CoreServer::start(self.bind, self.port, &web_dir, session_log::path().as_deref()) {
            Ok(server) => {
                self.server = Some(server);
                self.running = Some(self.settings());
                self.started_at = Some(Instant::now());
                self.error = None;
                self.set_notice(format!("Extension server URL: {}", self.server_url()));
                self.copied = false;
            }
            Err(message) => self.set_error(format!("Could not start ViMirror on {}:{} - {message}", self.bind, self.port)),
        }
    }

    pub fn stop(&mut self) {
        if self.server.is_some() {
            session_log::write("manager", "stopping core server");
        }

        self.server = None;
        self.running = None;
        self.connections = 0;
        self.rooms = Vec::new();
        self.started_at = None;
    }

    fn save_current_settings(&mut self) {
        match save_settings(self.settings()) {
            Ok(()) => {
                self.error = None;
                self.set_notice(if self.settings_mismatch() {
                    format!("Saved {}. ViMirror is still running on {}. Press Restart to apply.", self.configured_server_url(), self.server_url())
                } else {
                    format!("Saved {}. Use this exact URL in the extension.", self.configured_server_url())
                });
            }
            Err(message) => self.set_error(message),
        }
    }

    fn begin_edit(&mut self, target: EditTarget) {
        self.edit_target = Some(target);
        self.edit_text = match target {
            EditTarget::Bind => self.bind.to_string(),
            EditTarget::Port => self.port.to_string(),
        };
        self.set_notice(match target {
            EditTarget::Bind => "Type an IP bind address, then press Enter. Escape cancels.".to_string(),
            EditTarget::Port => "Type a port from 1 to 65535, then press Enter. Escape cancels.".to_string(),
        });
    }

    fn commit_edit(&mut self) {
        let Some(target) = self.edit_target else {
            return;
        };
        let result = match target {
            EditTarget::Bind => parse_bind(self.edit_text.trim()).map(|bind| self.bind = bind),
            EditTarget::Port => parse_port(self.edit_text.trim()).map(|port| self.port = port),
        };

        match result {
            Ok(()) => {
                self.edit_target = None;
                self.edit_text = String::new();
                self.save_current_settings();
            }
            Err(message) => self.set_error(message),
        }
    }

    fn extract_extension(&mut self, cx: &mut Context<Self>) {
        let zip_path = match find_extension_zip() {
            Some(path) => path,
            None => {
                self.set_error("Extension zip not found in the data folder.".to_string());
                return;
            }
        };
        let prompt = cx.prompt_for_paths(PathPromptOptions {
            files: false,
            directories: true,
            multiple: false,
            prompt: Some("Choose a folder for the ViMirror extension".into()),
        });

        cx.spawn(async move |this, cx| {
            let result = match prompt.await {
                Ok(Ok(Some(paths))) => match paths.first() {
                    Some(folder) => extract_zip(&zip_path, &folder.join("vimirror-extension")),
                    None => Err("No folder was chosen.".to_string()),
                },
                Ok(Ok(None)) => Err("Extraction cancelled.".to_string()),
                Ok(Err(error)) => Err(format!("Folder picker failed - {error}")),
                Err(_) => Err("Folder picker was closed.".to_string()),
            };

            let _ = this.update(cx, |app, cx| {
                match result {
                    Ok(path) => {
                        app.error = None;
                        app.set_notice(format!("Extension extracted to {}. Load that folder in your browser extensions page.", path.display()));
                    }
                    Err(message) => app.set_error(message),
                }

                cx.notify();
            });
        })
        .detach();
    }

    pub fn copy_room_code(&mut self, code: &str, cx: &mut Context<Self>) {
        cx.write_to_clipboard(ClipboardItem::new_string(code.to_string()));
        self.copied = true;
        self.set_notice(format!("Room code {code} copied."));
    }

    pub fn open_room_viewer(&mut self, code: &str) {
        self.open_url(&format!("{}?room={}&autojoin=1", self.viewer_url(), code));
    }

    fn open_viewer(&mut self) {
        if !self.is_running() {
            self.set_error("Start ViMirror before opening the web viewer.".to_string());
            return;
        }

        self.open_url(&self.viewer_url());
    }

    fn open_url(&mut self, url: &str) {
        match open_external(url) {
            Ok(()) => session_log::write("manager", &format!("opened web viewer: {url}")),
            Err(message) => self.set_error(message),
        }
    }

    fn open_log(&mut self) {
        match session_log::open_in_editor() {
            Ok(()) => session_log::write("manager", "opened session log in editor"),
            Err(message) => self.set_error(message),
        }
    }

    pub fn press(&mut self, action: &'static str, window: &mut Window, cx: &mut Context<Self>) {
        self.press_seq += 1;
        self.pressed = Some(action);

        match action {
            "START" => self.start(),
            "STOP" => self.stop(),
            "RESTART" => {
                self.stop();
                self.start();
            }
            "BIND_LOCAL" => {
                self.bind = IpAddr::V4(Ipv4Addr::LOCALHOST);
                self.save_current_settings();
            }
            "BIND_LAN" => {
                self.bind = IpAddr::V4(Ipv4Addr::UNSPECIFIED);
                self.save_current_settings();
            }
            "EDIT_BIND" => self.begin_edit(EditTarget::Bind),
            "EDIT_PORT" => self.begin_edit(EditTarget::Port),
            "PORT_DOWN" => {
                self.port = self.port.saturating_sub(1).max(1);
                self.save_current_settings();
            }
            "PORT_UP" => {
                self.port = self.port.saturating_add(1);
                self.save_current_settings();
            }
            "COPY" => {
                cx.write_to_clipboard(ClipboardItem::new_string(self.server_url()));
                self.copied = true;
                session_log::write("manager", &format!("copied server URL: {}", self.server_url()));
            }
            "COPY_VIEWER" => {
                cx.write_to_clipboard(ClipboardItem::new_string(self.viewer_url()));
                self.copied = true;
                session_log::write("manager", &format!("copied viewer URL: {}", self.viewer_url()));
            }
            "OPEN_VIEWER" => self.open_viewer(),
            "OPEN_LOG" => self.open_log(),
            "EXTRACT" => self.extract_extension(cx),
            "ABOUT" => self.show_about = true,
            "CLOSE_ABOUT" => self.show_about = false,
            _ => {}
        }

        if action != "COPY" && action != "COPY_VIEWER" {
            self.copied = false;
        }

        self.focus.focus(window);
        cx.notify();
    }

    pub fn key_down(&mut self, event: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        if self.edit_target.is_some() {
            match event.keystroke.key.as_str() {
                "escape" => {
                    self.edit_target = None;
                    self.edit_text = String::new();
                    self.set_notice("Edit cancelled.".to_string());
                }
                "enter" => self.commit_edit(),
                "backspace" => {
                    self.edit_text.pop();
                }
                key if key.chars().count() == 1 => {
                    let character = key.chars().next().unwrap();
                    let allowed = match self.edit_target {
                        Some(EditTarget::Bind) => character.is_ascii_hexdigit() || character == '.' || character == ':',
                        Some(EditTarget::Port) => character.is_ascii_digit(),
                        None => false,
                    };

                    if allowed && self.edit_text.len() < 45 {
                        self.edit_text.push(character);
                    }
                }
                _ => {}
            }

            self.focus.focus(window);
            cx.notify();
            cx.stop_propagation();
            return;
        }

        let action = match event.keystroke.key.as_str() {
            "escape" if self.show_about => Some("CLOSE_ABOUT"),
            "s" if self.is_running() => Some("STOP"),
            "s" => Some("START"),
            "r" => Some("RESTART"),
            _ => None,
        };

        if let Some(action) = action {
            self.press(action, window, cx);
            cx.stop_propagation();
        }
    }
}

impl Drop for ViMirrorApp {
    fn drop(&mut self) {
        self.stop();
    }
}

fn exe_dir() -> PathBuf {
    std::env::current_exe()
        .ok()
        .and_then(|path| path.parent().map(|parent| parent.to_path_buf()))
        .unwrap_or_else(|| PathBuf::from("."))
}

fn first_existing(candidates: Vec<PathBuf>) -> Option<PathBuf> {
    candidates.into_iter().find(|path| path.exists())
}

fn find_web_dir() -> PathBuf {
    first_existing(vec![exe_dir().join("web"), PathBuf::from("dist/web"), PathBuf::from("web")]).unwrap_or_else(|| exe_dir().join("web"))
}

fn find_extension_zip() -> Option<PathBuf> {
    first_existing(vec![exe_dir().join("data/vimirror-extension.zip"), PathBuf::from("dist/vimirror-extension.zip")])
}

fn extract_zip(zip_path: &Path, destination: &Path) -> Result<PathBuf, String> {
    let file = std::fs::File::open(zip_path).map_err(|error| format!("Could not open the extension zip - {error}"))?;
    let mut archive = zip::ZipArchive::new(file).map_err(|error| format!("Extension zip is not readable - {error}"))?;
    std::fs::create_dir_all(destination).map_err(|error| format!("Could not create the extension folder - {error}"))?;

    for index in 0..archive.len() {
        let mut entry = archive.by_index(index).map_err(|error| format!("Extension zip entry is not readable - {error}"))?;
        let Some(relative) = entry.enclosed_name() else {
            return Err("Extension zip contains an unsafe path.".to_string());
        };
        let target = destination.join(relative);

        if entry.is_dir() {
            std::fs::create_dir_all(&target).map_err(|error| format!("Could not create a folder - {error}"))?;
            continue;
        }

        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent).map_err(|error| format!("Could not create a folder - {error}"))?;
        }

        let mut output = std::fs::File::create(&target).map_err(|error| format!("Could not write an extension file - {error}"))?;
        std::io::copy(&mut entry, &mut output).map_err(|error| format!("Could not extract an extension file - {error}"))?;
    }

    Ok(destination.to_path_buf())
}

pub fn format_elapsed(total_secs: u64) -> String {
    let hours = total_secs / 3600;
    let minutes = (total_secs % 3600) / 60;
    let seconds = total_secs % 60;

    if hours > 0 {
        format!("{hours}:{minutes:02}:{seconds:02}")
    } else {
        format!("{minutes:02}:{seconds:02}")
    }
}

// ShellExecuteW opens the default browser directly. Going through cmd flashes
// a console window, even from a GUI-subsystem process.
#[cfg(windows)]
fn open_external(url: &str) -> Result<(), String> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;

    #[link(name = "shell32")]
    extern "system" {
        fn ShellExecuteW(hwnd: *mut std::ffi::c_void, operation: *const u16, file: *const u16, parameters: *const u16, directory: *const u16, show_cmd: i32) -> isize;
    }

    let operation: Vec<u16> = OsStr::new("open").encode_wide().chain(Some(0)).collect();
    let file: Vec<u16> = OsStr::new(url).encode_wide().chain(Some(0)).collect();
    let result = unsafe { ShellExecuteW(std::ptr::null_mut(), operation.as_ptr(), file.as_ptr(), std::ptr::null(), std::ptr::null(), 1) };

    if result > 32 {
        Ok(())
    } else {
        Err(format!("Could not open the web viewer - Windows error {result}."))
    }
}

#[cfg(target_os = "macos")]
fn open_external(url: &str) -> Result<(), String> {
    Command::new("open").arg(url).spawn().map(|_| ()).map_err(|error| format!("Could not open the web viewer - {error}"))
}

#[cfg(not(any(windows, target_os = "macos")))]
fn open_external(url: &str) -> Result<(), String> {
    Command::new("xdg-open")
        .arg(url)
        .spawn()
        .map(|_| ())
        .map_err(|error| format!("Could not open the web viewer - {error}"))
}

fn display_bind(bind: IpAddr) -> String {
    if bind.is_unspecified() {
        "127.0.0.1".to_string()
    } else if bind.is_ipv6() {
        format!("[{bind}]")
    } else {
        bind.to_string()
    }
}
