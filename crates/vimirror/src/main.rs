#![cfg_attr(windows, windows_subsystem = "windows")]

mod app;
mod core;
mod icons;
mod settings;
mod theme;
mod ui;

use std::borrow::Cow;

use gpui::{px, size, App, AppContext, Application, Bounds, TitlebarOptions, WindowBackgroundAppearance, WindowBounds, WindowDecorations, WindowOptions};

fn main() {
    Application::new().with_assets(icons::Assets).run(|cx: &mut App| {
        cx.text_system()
            .add_fonts(vec![
                Cow::Borrowed(include_bytes!("../assets/fonts/catamaran-400.ttf").as_slice()),
                Cow::Borrowed(include_bytes!("../assets/fonts/catamaran-600.ttf").as_slice()),
                Cow::Borrowed(include_bytes!("../assets/fonts/catamaran-700.ttf").as_slice()),
            ])
            .unwrap();

        let bounds = Bounds::centered(None, size(px(theme::WINDOW_W), px(theme::WINDOW_H)), cx);
        let options = WindowOptions {
            window_bounds: Some(WindowBounds::Windowed(bounds)),
            titlebar: Some(TitlebarOptions {
                title: Some("ViMirror by ftoolz.org".into()),
                appears_transparent: true,
                traffic_light_position: None,
            }),
            window_min_size: Some(size(px(theme::WINDOW_W), px(theme::WINDOW_H))),
            window_background: WindowBackgroundAppearance::Transparent,
            window_decorations: Some(WindowDecorations::Client),
            is_movable: true,
            is_resizable: false,
            is_minimizable: true,
            ..Default::default()
        };

        cx.open_window(options, |window, cx| {
            let app = cx.new(app::ViMirrorApp::new);
            app.read(cx).focus_handle().focus(window);

            app
        })
        .unwrap();
    });
}
