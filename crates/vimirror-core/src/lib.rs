use wasm_bindgen::prelude::*;

const ROOM_ALPHABET: &[u8; 32] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const MAX_DISPLAY_NAME_CHARS: usize = 40;
const RECONNECT_BASE_MS: u32 = 1_000;
const RECONNECT_CAP_MS: u32 = 30_000;

#[wasm_bindgen]
pub fn generate_room_code(entropy: &[u8]) -> String {
    let mut code = String::with_capacity(9);

    for index in 0..8 {
        if index == 4 {
            code.push('-');
        }

        let byte = if entropy.is_empty() { 0 } else { entropy[index % entropy.len()] };
        code.push(ROOM_ALPHABET[(byte % 32) as usize] as char);
    }

    code
}

#[wasm_bindgen]
pub fn normalize_room_code(input: &str) -> String {
    let mut cleaned = String::new();

    for character in input.chars() {
        if !character.is_whitespace() && !matches!(character, '-' | '_') {
            cleaned.extend(character.to_uppercase());
        }
    }

    if cleaned.chars().count() != 8 {
        return cleaned;
    }

    let split = cleaned.char_indices().nth(4).map(|(index, _)| index).expect("eight characters have a fifth character");
    format!("{}-{}", &cleaned[..split], &cleaned[split..])
}

#[wasm_bindgen]
pub fn validate_room_code(input: &str) -> bool {
    let bytes = input.as_bytes();

    if bytes.len() != 9 || bytes[4] != b'-' {
        return false;
    }

    bytes.iter().enumerate().all(|(index, byte)| index == 4 || ROOM_ALPHABET.contains(byte))
}

#[wasm_bindgen]
pub fn quality_preset(name: &str) -> String {
    match name.trim().to_ascii_lowercase().as_str() {
        "saver" => "{\"maxBitrate\":600000,\"maxFps\":15,\"scale\":2}".to_string(),
        "balanced" => "{\"maxBitrate\":2500000,\"maxFps\":30,\"scale\":1}".to_string(),
        "sharp" => "{\"maxBitrate\":6000000,\"maxFps\":60,\"scale\":1}".to_string(),
        _ => String::new(),
    }
}

#[wasm_bindgen]
pub fn map_point(x: f64, y: f64, video_w: f64, video_h: f64, tab_w: f64, tab_h: f64) -> Vec<f64> {
    if !valid_dimension(video_w) || !valid_dimension(video_h) || !valid_dimension(tab_w) || !valid_dimension(tab_h) {
        return vec![0.0, 0.0];
    }

    vec![clamp_normalized(x) * tab_w, clamp_normalized(y) * tab_h]
}

#[wasm_bindgen]
pub fn reconnect_delay_ms(attempt: u32) -> u32 {
    let exponent = attempt.saturating_sub(1).min(5);
    let base = RECONNECT_BASE_MS << exponent;
    let jitter = attempt.wrapping_mul(2_654_435_761) >> 24;
    let jitter = jitter % 251;

    base.saturating_add(jitter).min(RECONNECT_CAP_MS)
}

#[wasm_bindgen]
pub fn validate_server_url(url: &str) -> bool {
    if url.is_empty() || url.chars().any(|character| character.is_whitespace() || character.is_control()) {
        return false;
    }

    let Some(rest) = strip_ws_scheme(url) else {
        return false;
    };

    if rest.contains('?') || rest.contains('#') || rest.contains('\\') {
        return false;
    }

    let (authority, path) = match rest.find('/') {
        Some(index) => (&rest[..index], &rest[index..]),
        None => (rest, ""),
    };

    valid_authority(authority) && valid_path(path)
}

#[wasm_bindgen]
pub fn sanitize_display_name(name: &str) -> String {
    let mut sanitized = String::new();
    let mut pending_space = false;

    for character in name.chars() {
        if character.is_whitespace() {
            pending_space = !sanitized.is_empty();
            continue;
        }

        if is_hidden_character(character) {
            continue;
        }

        if pending_space {
            sanitized.push(' ');
            pending_space = false;
        }

        sanitized.push(character);
    }

    sanitized.chars().take(MAX_DISPLAY_NAME_CHARS).collect::<String>().trim_end().to_string()
}

fn valid_dimension(value: f64) -> bool {
    value.is_finite() && value > 0.0
}

fn clamp_normalized(value: f64) -> f64 {
    if value.is_nan() {
        return 0.0;
    }

    value.clamp(0.0, 1.0)
}

fn strip_ws_scheme(url: &str) -> Option<&str> {
    let (scheme, rest) = url.split_once("://")?;

    if scheme.eq_ignore_ascii_case("ws") || scheme.eq_ignore_ascii_case("wss") {
        Some(rest)
    } else {
        None
    }
}

fn valid_authority(authority: &str) -> bool {
    if authority.is_empty() || authority.contains('@') {
        return false;
    }

    if let Some(bracketed) = authority.strip_prefix('[') {
        return valid_bracketed_authority(bracketed);
    }

    let (host, port) = match authority.rsplit_once(':') {
        Some((host, port)) => (host, Some(port)),
        None => (authority, None),
    };

    valid_host(host) && port.is_none_or(valid_port)
}

fn valid_bracketed_authority(bracketed: &str) -> bool {
    let Some((host, tail)) = bracketed.split_once(']') else {
        return false;
    };

    let valid_chars = host.chars().all(|character| character.is_ascii_hexdigit() || matches!(character, ':' | '.'));

    if host.is_empty() || !host.contains(':') || !valid_chars {
        return false;
    }

    match tail.strip_prefix(':') {
        Some(port) => valid_port(port),
        None => tail.is_empty(),
    }
}

fn valid_host(host: &str) -> bool {
    if host.is_empty() || host.len() > 253 || host.starts_with('.') || host.ends_with('.') {
        return false;
    }

    host.split('.').all(valid_host_label)
}

fn valid_host_label(label: &str) -> bool {
    let valid_chars = label.chars().all(|character| character.is_ascii_alphanumeric() || character == '-');
    let valid_edges = !label.starts_with('-') && !label.ends_with('-');

    !label.is_empty() && label.len() <= 63 && valid_edges && valid_chars
}

fn valid_port(port: &str) -> bool {
    let valid_digits = !port.is_empty() && port.len() <= 5 && port.chars().all(|character| character.is_ascii_digit());
    let valid_range = port.parse::<u32>().is_ok_and(|value| (1..=65_535).contains(&value));

    valid_digits && valid_range
}

fn valid_path(path: &str) -> bool {
    let bytes = path.as_bytes();
    let mut index = 0;

    while index < bytes.len() {
        match bytes[index] {
            b'%' => {
                let has_hex_pair = index + 2 < bytes.len() && bytes[index + 1].is_ascii_hexdigit() && bytes[index + 2].is_ascii_hexdigit();

                if !has_hex_pair {
                    return false;
                }

                index += 3;
            }
            byte if byte.is_ascii_alphanumeric() || b"/-._~!$&'()*+,;=:@".contains(&byte) => index += 1,
            _ => return false,
        }
    }

    true
}

fn is_hidden_character(character: char) -> bool {
    character.is_control() || matches!(character, '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}' | '\u{feff}')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generate_room_code_maps_entropy_to_unambiguous_code() {
        assert_eq!(generate_room_code(&[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]), "ABCD-EFGH");
        assert_eq!(generate_room_code(&[255; 16]), "9999-9999");
        assert_eq!(generate_room_code(&[]), "AAAA-AAAA");
        assert!(validate_room_code(&generate_room_code(&[42; 16])));
    }

    #[test]
    fn generate_room_code_is_deterministic_and_entropy_sensitive() {
        assert_eq!(generate_room_code(&[7; 16]), generate_room_code(&[7; 16]));
        assert_ne!(generate_room_code(&[7; 16]), generate_room_code(&[8; 16]));

        for byte in 0..=255u8 {
            let code = generate_room_code(&[byte; 8]);
            assert!(validate_room_code(&code), "{code}");
            assert!(!code.contains(['0', '1', 'I', 'O']));
        }
    }

    #[test]
    fn normalize_room_code_canonicalizes_user_input() {
        assert_eq!(normalize_room_code("abcd-efgh"), "ABCD-EFGH");
        assert_eq!(normalize_room_code("abcdefgh"), "ABCD-EFGH");
        assert_eq!(normalize_room_code(" abcd efgh "), "ABCD-EFGH");
        assert_eq!(normalize_room_code("ABCD_EFGH"), "ABCD-EFGH");
        assert_eq!(normalize_room_code("abc"), "ABC");
        assert_eq!(normalize_room_code(""), "");
    }

    #[test]
    fn validate_room_code_accepts_only_canonical_unambiguous_codes() {
        assert!(validate_room_code("ABCD-EFGH"));
        assert!(validate_room_code("2345-6789"));
        assert!(!validate_room_code("ABCDEFGH"));
        assert!(!validate_room_code("abcd-efgh"));
        assert!(!validate_room_code("ABC-EFGH"));
        assert!(!validate_room_code("ABCD-EFG"));
        assert!(!validate_room_code("ABCD-EFGHI"));
        assert!(!validate_room_code("ABCI-EFGH"));
        assert!(!validate_room_code("ABCO-EFGH"));
        assert!(!validate_room_code("ABC0-EFGH"));
        assert!(!validate_room_code("ABC1-EFGH"));
        assert!(!validate_room_code(""));
    }

    #[test]
    fn quality_preset_returns_known_presets_as_json() {
        assert_eq!(quality_preset("saver"), "{\"maxBitrate\":600000,\"maxFps\":15,\"scale\":2}");
        assert_eq!(quality_preset("balanced"), "{\"maxBitrate\":2500000,\"maxFps\":30,\"scale\":1}");
        assert_eq!(quality_preset("sharp"), "{\"maxBitrate\":6000000,\"maxFps\":60,\"scale\":1}");
        assert_eq!(quality_preset(" Balanced "), quality_preset("balanced"));
    }

    #[test]
    fn quality_preset_returns_empty_for_unknown_names() {
        assert_eq!(quality_preset("ultra"), "");
        assert_eq!(quality_preset(""), "");
    }

    #[test]
    fn map_point_maps_normalized_coordinates_to_tab_pixels() {
        assert_eq!(map_point(0.0, 0.0, 1920.0, 1080.0, 1280.0, 720.0), vec![0.0, 0.0]);
        assert_eq!(map_point(0.5, 0.5, 1920.0, 1080.0, 1280.0, 720.0), vec![640.0, 360.0]);
        assert_eq!(map_point(1.0, 1.0, 960.0, 540.0, 1280.0, 720.0), vec![1280.0, 720.0]);
    }

    #[test]
    fn map_point_clamps_out_of_range_and_invalid_input() {
        assert_eq!(map_point(-0.5, 1.5, 1920.0, 1080.0, 1280.0, 720.0), vec![0.0, 720.0]);
        assert_eq!(map_point(f64::NAN, f64::INFINITY, 1920.0, 1080.0, 1280.0, 720.0), vec![0.0, 720.0]);
        assert_eq!(map_point(0.5, 0.5, 0.0, 1080.0, 1280.0, 720.0), vec![0.0, 0.0]);
        assert_eq!(map_point(0.5, 0.5, 1920.0, 1080.0, -1.0, 720.0), vec![0.0, 0.0]);
        assert_eq!(map_point(0.5, 0.5, f64::NAN, 1080.0, 1280.0, 720.0), vec![0.0, 0.0]);
    }

    #[test]
    fn reconnect_delay_ms_grows_exponentially_with_deterministic_jitter() {
        assert_eq!(reconnect_delay_ms(1), reconnect_delay_ms(1));
        assert!((1_000..=1_250).contains(&reconnect_delay_ms(0)));
        assert!((1_000..=1_250).contains(&reconnect_delay_ms(1)));
        assert!((2_000..=2_250).contains(&reconnect_delay_ms(2)));
        assert!((4_000..=4_250).contains(&reconnect_delay_ms(3)));
        assert!(reconnect_delay_ms(2) > reconnect_delay_ms(1));
        assert!(reconnect_delay_ms(3) > reconnect_delay_ms(2));
    }

    #[test]
    fn reconnect_delay_ms_is_capped_and_overflow_safe() {
        assert_eq!(reconnect_delay_ms(6), RECONNECT_CAP_MS);
        assert_eq!(reconnect_delay_ms(100), RECONNECT_CAP_MS);
        assert_eq!(reconnect_delay_ms(u32::MAX), RECONNECT_CAP_MS);
    }

    #[test]
    fn validate_server_url_accepts_ws_and_wss_base_urls() {
        assert!(validate_server_url("ws://127.0.0.1:8788"));
        assert!(validate_server_url("ws://localhost:8788"));
        assert!(validate_server_url("wss://example.com"));
        assert!(validate_server_url("wss://example.com/vimirror"));
        assert!(validate_server_url("wss://example.com/vimirror/"));
        assert!(validate_server_url("ws://[::1]:8788"));
        assert!(validate_server_url("WSS://mirror.example.com:443/base-path_1"));
    }

    #[test]
    fn validate_server_url_rejects_bad_schemes_hosts_and_ports() {
        assert!(!validate_server_url("http://127.0.0.1:8788"));
        assert!(!validate_server_url("127.0.0.1:8788"));
        assert!(!validate_server_url("ws://"));
        assert!(!validate_server_url("ws:///path"));
        assert!(!validate_server_url("ws://exa mple.com"));
        assert!(!validate_server_url("ws://example.com:0"));
        assert!(!validate_server_url("ws://example.com:65536"));
        assert!(!validate_server_url("ws://example.com:abc"));
        assert!(!validate_server_url("ws://-example.com"));
        assert!(!validate_server_url("ws://example..com"));
        assert!(!validate_server_url("ws://user:pass@example.com"));
        assert!(!validate_server_url(""));
    }

    #[test]
    fn validate_server_url_rejects_query_fragment_and_bad_paths() {
        assert!(!validate_server_url("ws://example.com?room=ABCD-EFGH"));
        assert!(!validate_server_url("ws://example.com#fragment"));
        assert!(!validate_server_url("ws://example.com\\path"));
        assert!(!validate_server_url("ws://example.com/%zz"));
        assert!(validate_server_url("ws://example.com/base%20path"));
    }

    #[test]
    fn sanitize_display_name_trims_and_collapses_whitespace() {
        assert_eq!(sanitize_display_name("  My   profile  "), "My profile");
        assert_eq!(sanitize_display_name("\tLaptop\nPC\r\n"), "Laptop PC");
        assert_eq!(sanitize_display_name("Farhan"), "Farhan");
    }

    #[test]
    fn sanitize_display_name_strips_hidden_characters_and_caps_length() {
        assert_eq!(sanitize_display_name("La\u{200b}p\u{0007}top\u{202e}"), "Laptop");
        assert_eq!(sanitize_display_name(&"a".repeat(50)).chars().count(), MAX_DISPLAY_NAME_CHARS);
        assert_eq!(sanitize_display_name("   "), "");
        assert_eq!(sanitize_display_name(""), "");
    }
}
