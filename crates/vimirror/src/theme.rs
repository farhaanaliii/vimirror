use gpui::{hsla, Hsla};

pub const WINDOW_W: f32 = 920.0;
pub const WINDOW_H: f32 = 760.0;
pub const SHELL_INSET: f32 = 10.0;
pub const CARD_PAD: f32 = 16.0;
pub const SECTION_GAP: f32 = 12.0;
pub const KEY_GAP: f32 = 6.0;
pub const DISPLAY_PAD_X: f32 = 16.0;
pub const DISPLAY_PAD_Y: f32 = 12.0;
pub const HEADER_H: f32 = 40.0;
pub const FOOTER_H: f32 = 30.0;

pub fn background() -> Hsla {
    hsla(0.73, 0.52, 0.90, 1.0)
}

pub fn shell_shadow() -> Hsla {
    hsla(0.72, 0.35, 0.25, 0.35)
}

pub fn blob_violet() -> Hsla {
    hsla(0.74, 0.72, 0.72, 0.55)
}

pub fn blob_blue() -> Hsla {
    hsla(0.58, 0.78, 0.76, 0.50)
}

pub fn blob_pink() -> Hsla {
    hsla(0.92, 0.72, 0.82, 0.42)
}

pub fn glass() -> Hsla {
    hsla(0.72, 0.36, 0.98, 0.58)
}

pub fn glass_soft() -> Hsla {
    hsla(0.72, 0.30, 0.99, 0.68)
}

pub fn glass_strong() -> Hsla {
    hsla(0.72, 0.32, 0.98, 0.82)
}

pub fn glass_hover() -> Hsla {
    hsla(0.72, 0.46, 0.94, 0.92)
}

pub fn border() -> Hsla {
    hsla(0.0, 0.0, 1.0, 0.66)
}

pub fn ink() -> Hsla {
    hsla(0.72, 0.24, 0.16, 1.0)
}

pub fn muted() -> Hsla {
    hsla(0.72, 0.16, 0.36, 1.0)
}

pub fn accent() -> Hsla {
    hsla(0.74, 0.74, 0.57, 1.0)
}

pub fn accent_hover() -> Hsla {
    hsla(0.74, 0.74, 0.50, 1.0)
}

pub fn accent_soft() -> Hsla {
    hsla(0.74, 0.62, 0.86, 0.92)
}

pub fn scientific() -> Hsla {
    hsla(0.74, 0.54, 0.88, 0.90)
}

pub fn danger_soft() -> Hsla {
    hsla(0.97, 0.68, 0.88, 0.94)
}

pub fn danger() -> Hsla {
    hsla(0.97, 0.62, 0.38, 1.0)
}

pub fn white(alpha: f32) -> Hsla {
    hsla(0.0, 0.0, 1.0, alpha)
}
