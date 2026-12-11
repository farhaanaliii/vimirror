use std::net::{IpAddr, Ipv4Addr};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use gpui::{ClipboardItem, Context, FocusHandle, KeyDownEvent, PathPromptOptions, Window};
use vimirror::server::{Config, LogEntry, RoomSnapshot, Server, ServerHandle};

pub struct ViMirrorApp {
    pub bind: IpAddr,
    pub port: u16,
    server: Option<ServerHandle>,
    server_thread: Option<JoinHandle<std::io::Result<()>>>,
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
    pub fn new(cx: &mut Context<Self>) -> Self {
        let mut app = ViMirrorApp {
            bind: IpAddr::V4(Ipv4Addr::LOCALHOST),
            port: 8788,
            server: None,
            server_thread: None,
            connections: 0,
            rooms: Vec::new(),
            logs: Vec::new(),
            error: None,
            notice: None,
            copied: false,
            show_about: false,
            press_seq: 0,
            pressed: None,
            started_at: None,
            focus: cx.focus_handle(),
        };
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

    pub fn server_url(&self) -> String {
        format!("ws://{}:{}", self.bind, self.port)
    }

    pub fn viewer_url(&self) -> String {
        format!("http://{}:{}/viewer", self.bind, self.port)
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
        if self.server_thread.as_ref().is_some_and(|thread| thread.is_finished()) {
            self.server = None;
            self.started_at = None;
            self.connections = 0;
            self.rooms = Vec::new();
            self.error = Some("ViMirror server stopped. Check the port, then press Start.".to_string());

            if let Some(thread) = self.server_thread.take() {
                let _ = thread.join();
            }
        } else if let Some(server) = &self.server {
            let snapshot = server.snapshot();
            self.connections = snapshot.connections;
            self.rooms = snapshot.rooms;
            self.logs = snapshot.logs;
        }

        cx.notify();
    }

    pub fn start(&mut self) {
        if self.server.is_some() {
            return;
        }

        let mut config = Config::new(self.bind, self.port);
        config.web_dir = find_web_dir();
        let server = match Server::bind(config) {
            Ok(server) => server,
            Err(error) => {
                self.error = Some(format!("Could not start ViMirror on {}:{} - {error}", self.bind, self.port));
                return;
            }
        };
        let handle = match server.handle() {
            Ok(handle) => handle,
            Err(error) => {
                self.error = Some(format!("Could not start ViMirror - {error}"));
                return;
            }
        };
        let thread = std::thread::Builder::new().name("vimirror-server".to_string()).spawn(move || server.run());

        match thread {
            Ok(thread) => {
                self.server = Some(handle);
                self.server_thread = Some(thread);
                self.started_at = Some(Instant::now());
                self.error = None;
                self.notice = None;
                self.copied = false;
            }
            Err(error) => self.error = Some(format!("Could not start ViMirror - {error}")),
        }
    }

    pub fn stop(&mut self) {
        if let Some(server) = self.server.take() {
            server.shutdown();
        }

        if let Some(thread) = self.server_thread.take() {
            let _ = thread.join();
        }

        self.connections = 0;
        self.rooms = Vec::new();
        self.started_at = None;
    }

    fn extract_extension(&mut self, cx: &mut Context<Self>) {
        let zip_path = match find_extension_zip() {
            Some(path) => path,
            None => {
                self.error = Some("Extension zip not found in the data folder.".to_string());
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
                        app.notice = Some(format!("Extension extracted to {}. Load that folder in your browser extensions page.", path.display()));
                    }
                    Err(message) => app.error = Some(message),
                }

                cx.notify();
            });
        })
        .detach();
    }

    fn open_viewer(&mut self) {
        let url = self.viewer_url();
        let result = if cfg!(target_os = "windows") {
            Command::new("cmd").args(["/C", "start", "", &url]).spawn()
        } else if cfg!(target_os = "macos") {
            Command::new("open").arg(&url).spawn()
        } else {
            Command::new("xdg-open").arg(&url).spawn()
        };

        if let Err(error) = result {
            self.error = Some(format!("Could not open the web viewer - {error}"));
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
            "BIND_LOCAL" => self.bind = IpAddr::V4(Ipv4Addr::LOCALHOST),
            "BIND_LAN" => self.bind = IpAddr::V4(Ipv4Addr::UNSPECIFIED),
            "PORT_DOWN" => self.port = self.port.saturating_sub(1).max(1),
            "PORT_UP" => self.port = self.port.saturating_add(1),
            "COPY" => {
                cx.write_to_clipboard(ClipboardItem::new_string(self.server_url()));
                self.copied = true;
            }
            "COPY_VIEWER" => {
                cx.write_to_clipboard(ClipboardItem::new_string(self.viewer_url()));
                self.copied = true;
            }
            "OPEN_VIEWER" => self.open_viewer(),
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
