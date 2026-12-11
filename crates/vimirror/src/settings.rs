use std::net::{IpAddr, Ipv4Addr};
use std::path::PathBuf;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AppSettings {
    pub bind: IpAddr,
    pub port: u16,
}

impl Default for AppSettings {
    fn default() -> Self {
        AppSettings {
            bind: IpAddr::V4(Ipv4Addr::LOCALHOST),
            port: 8788,
        }
    }
}

pub fn load_settings() -> Result<AppSettings, String> {
    let path = settings_path();
    let text = match std::fs::read_to_string(&path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(AppSettings::default()),
        Err(error) => return Err(format!("Could not read {} - {error}", path.display())),
    };
    parse_settings(&text).map_err(|message| format!("{} is invalid: {message}", path.display()))
}

pub fn save_settings(settings: AppSettings) -> Result<(), String> {
    let path = settings_path();

    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| format!("Could not create {} - {error}", parent.display()))?;
    }

    std::fs::write(&path, format!("bind={}\nport={}\n", settings.bind, settings.port)).map_err(|error| format!("Could not save {} - {error}", path.display()))
}

pub fn parse_settings(text: &str) -> Result<AppSettings, String> {
    let mut bind: Option<IpAddr> = None;
    let mut port: Option<u16> = None;

    for line in text.lines() {
        let line = line.trim();

        if line.is_empty() {
            continue;
        }

        let (key, value) = line.split_once('=').ok_or_else(|| format!("expected key=value, got {line}"))?;

        match key.trim() {
            "bind" => {
                if bind.is_some() {
                    return Err("bind is set twice".to_string());
                }

                bind = Some(parse_bind(value.trim())?);
            }
            "port" => {
                if port.is_some() {
                    return Err("port is set twice".to_string());
                }

                port = Some(parse_port(value.trim())?);
            }
            other => return Err(format!("unknown setting {other}")),
        }
    }

    match (bind, port) {
        (Some(bind), Some(port)) => Ok(AppSettings { bind, port }),
        _ => Err("bind and port are both required".to_string()),
    }
}

pub fn parse_bind(value: &str) -> Result<IpAddr, String> {
    value
        .parse::<IpAddr>()
        .map_err(|_| format!("bind address must be an IP address like 127.0.0.1 or 0.0.0.0, got {value}"))
}

pub fn parse_port(value: &str) -> Result<u16, String> {
    let port = value.parse::<u32>().map_err(|_| format!("port must be a number from 1 to 65535, got {value}"))?;

    if !(1..=65535).contains(&port) {
        return Err(format!("port must be from 1 to 65535, got {port}"));
    }

    Ok(port as u16)
}

fn settings_path() -> PathBuf {
    if cfg!(windows) {
        if let Some(app_data) = std::env::var_os("APPDATA") {
            return PathBuf::from(app_data).join("ViMirror").join("settings.txt");
        }
    } else if cfg!(target_os = "macos") {
        if let Some(home) = std::env::var_os("HOME") {
            return PathBuf::from(home).join("Library/Application Support/ViMirror/settings.txt");
        }
    } else {
        if let Some(config) = std::env::var_os("XDG_CONFIG_HOME") {
            return PathBuf::from(config).join("vimirror/settings.txt");
        }

        if let Some(home) = std::env::var_os("HOME") {
            return PathBuf::from(home).join(".config/vimirror/settings.txt");
        }
    }

    PathBuf::from("vimirror-settings.txt")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_saved_settings() {
        let settings = parse_settings("bind=0.0.0.0\nport=9001\n").unwrap();
        assert_eq!(settings.bind, IpAddr::V4(Ipv4Addr::UNSPECIFIED));
        assert_eq!(settings.port, 9001);
    }

    #[test]
    fn rejects_invalid_settings() {
        assert!(parse_settings("bind=localhost\nport=8788\n").is_err());
        assert!(parse_settings("bind=127.0.0.1\nport=0\n").is_err());
        assert!(parse_settings("bind=127.0.0.1\nport=70000\n").is_err());
        assert!(parse_settings("bind=127.0.0.1\n").is_err());
        assert!(parse_settings("bind=127.0.0.1\nport=8788\nextra=1\n").is_err());
    }
}
