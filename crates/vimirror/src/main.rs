#![cfg_attr(windows, windows_subsystem = "windows")]

mod app;
mod core;
mod crash_handler;
mod icons;
mod session_log;
mod settings;
mod theme;
mod ui;

use std::borrow::Cow;

use gpui::{px, size, App, AppContext, Application, Bounds, TitlebarOptions, WindowBackgroundAppearance, WindowBounds, WindowDecorations, WindowOptions};

fn main() {
    let log_error = session_log::init().err();
    let run = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| run_app(log_error)));

    if run.is_err() {
        session_log::write("manager", "ViMirror stopped after a top-level panic. See the panic line above.");
        std::process::exit(1);
    }

    session_log::write("manager", "ViMirror session ended");
}

fn run_app(log_error: Option<String>) {
    Application::new().with_assets(icons::Assets).run(move |cx: &mut App| {
        cx.text_system()
            .add_fonts(vec![
                Cow::Borrowed(include_bytes!("../assets/fonts/catamaran-400.ttf").as_slice()),
                Cow::Borrowed(include_bytes!("../assets/fonts/catamaran-600.ttf").as_slice()),
                Cow::Borrowed(include_bytes!("../assets/fonts/catamaran-700.ttf").as_slice()),
            ])
            .expect("could not load the bundled Catamaran fonts");

        let bounds = Bounds::centered(None, size(px(theme::WINDOW_W), px(theme::WINDOW_H)), cx);
        let options = WindowOptions {
            window_bounds: Some(WindowBounds::Windowed(bounds)),
            titlebar: Some(TitlebarOptions {
                title: Some("ViMirror by ftoolz.org".into()),
                appears_transparent: true,
                traffic_light_position: None,
            }),
            window_min_size: Some(size(px(theme::WINDOW_W), px(theme::WINDOW_H))),
            window_background: WindowBackgroundAppearance::Opaque,
            window_decorations: Some(WindowDecorations::Client),
            is_movable: true,
            is_resizable: false,
            is_minimizable: true,
            ..Default::default()
        };

        let log_error = log_error.clone();
        cx.open_window(options, move |window, cx| {
            let app = cx.new(|cx| app::ViMirrorApp::new(cx, log_error.clone()));
            app.read(cx).focus_handle().focus(window);

            app
        })
        .expect("could not open the ViMirror window");
    });
}
