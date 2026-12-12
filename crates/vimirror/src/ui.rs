use std::time::Duration;

use gpui::{div, prelude::*, px, svg, Animation, AnimationExt, Context, FontWeight, MouseButton, SharedString, Window, WindowControlArea};

use crate::app::{format_elapsed, EditTarget, ViMirrorApp};
use crate::theme;

impl ViMirrorApp {
    fn backdrop(&self) -> impl IntoElement {
        div()
            .absolute()
            .inset_0()
            .overflow_hidden()
            .bg(theme::background())
            .child(div().absolute().top(px(110.0)).left(px(-170.0)).size(px(340.0)).rounded_full().bg(theme::blob_violet()))
            .child(div().absolute().bottom(px(-220.0)).right(px(60.0)).size(px(380.0)).rounded_full().bg(theme::blob_blue()))
            .child(div().absolute().top(px(160.0)).right(px(-140.0)).size(px(260.0)).rounded_full().bg(theme::blob_pink()))
    }

    fn brand(&self) -> impl IntoElement {
        div()
            .flex()
            .items_center()
            .gap_3()
            .child(
                div()
                    .size(px(38.0))
                    .flex()
                    .items_center()
                    .justify_center()
                    .rounded_2xl()
                    .bg(theme::accent_soft())
                    .border_1()
                    .border_color(theme::border())
                    .shadow_sm()
                    .child(svg().path("icons/cat.svg").size_5().text_color(theme::accent())),
            )
            .child(
                div()
                    .flex()
                    .flex_col()
                    .child(div().text_lg().font_weight(FontWeight::BOLD).text_color(theme::ink()).child("ViMirror"))
                    .child(div().text_xs().text_color(theme::muted()).child("by ftoolz.org")),
            )
    }

    fn window_button(&self, cx: &mut Context<Self>, id: &'static str, icon: &'static str, close: bool) -> impl IntoElement {
        div()
            .id(id)
            .size(px(32.0))
            .flex()
            .items_center()
            .justify_center()
            .rounded_full()
            .bg(theme::glass_soft())
            .border_1()
            .border_color(theme::border())
            .shadow_sm()
            .cursor_pointer()
            .window_control_area(if close { WindowControlArea::Close } else { WindowControlArea::Min })
            .hover(move |style| {
                style
                    .bg(if close { theme::danger_soft() } else { theme::glass_hover() })
                    .border_color(if close { theme::danger() } else { theme::accent() })
            })
            .active(|style| style.opacity(0.82))
            .on_click(cx.listener(move |_this, _event, window, _cx| {
                if close {
                    window.remove_window();
                } else {
                    window.minimize_window();
                }
            }))
            .child(svg().path(icon).size_4().text_color(theme::ink()))
    }

    fn status_pill(&self) -> impl IntoElement {
        let running = self.is_running();
        let (fill, fg, label) = if running {
            (theme::accent(), theme::white(1.0), "Running")
        } else {
            (theme::danger_soft(), theme::danger(), "Stopped")
        };

        div()
            .h(px(28.0))
            .px_3()
            .flex()
            .items_center()
            .gap_2()
            .rounded_full()
            .bg(fill)
            .border_1()
            .border_color(theme::border())
            .shadow_sm()
            .text_xs()
            .font_weight(FontWeight::BOLD)
            .text_color(fg)
            .child(svg().path("icons/activity.svg").size_4().text_color(fg))
            .child(label)
    }

    fn header(&self, cx: &mut Context<Self>) -> impl IntoElement {
        // One drag hitbox over the whole header, top padding included. It stops
        // before the min and close buttons: GPUI returns the first matching
        // window control hitbox, so a drag area under the buttons would win
        // over Min and Close on Windows. Windows drags through the Drag area
        // (HTCAPTION) and start_window_move is a no-op there, Linux needs the
        // mouse-down call instead.
        div()
            .relative()
            .h(px(theme::HEADER_H))
            .flex_shrink_0()
            .flex()
            .items_center()
            .gap_3()
            .child(
                div()
                    .id("window-drag")
                    .absolute()
                    .top(px(-theme::CARD_PAD))
                    .left(px(-theme::CARD_PAD))
                    .bottom(px(0.0))
                    .right(px(80.0))
                    .window_control_area(WindowControlArea::Drag)
                    .on_mouse_down(MouseButton::Left, |_event, window, _cx| window.start_window_move()),
            )
            .child(self.brand())
            .child(div().flex_1())
            .child(self.status_pill())
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_2()
                    .child(self.window_button(cx, "window-min", "icons/minus.svg", false))
                    .child(self.window_button(cx, "window-close", "icons/x.svg", true)),
            )
    }

    fn panel(&self) -> gpui::Div {
        div()
            .flex()
            .flex_col()
            .gap(px(theme::KEY_GAP))
            .px(px(theme::DISPLAY_PAD_X))
            .py(px(theme::DISPLAY_PAD_Y))
            .rounded_2xl()
            .bg(theme::glass_strong())
            .border_1()
            .border_color(theme::border())
            .shadow_sm()
    }

    fn panel_title(&self, icon: &'static str, title: &'static str) -> impl IntoElement {
        div()
            .flex()
            .items_center()
            .gap_2()
            .child(svg().path(icon).size_4().text_color(theme::accent()))
            .child(div().text_sm().font_weight(FontWeight::BOLD).text_color(theme::ink()).child(title))
    }

    fn stat_tile(&self, label: &'static str, value: String) -> impl IntoElement {
        div()
            .flex_1()
            .flex()
            .flex_col()
            .items_center()
            .gap_0()
            .py_1()
            .rounded_2xl()
            .bg(theme::glass_soft())
            .border_1()
            .border_color(theme::border())
            .child(div().text_lg().font_weight(FontWeight::BOLD).text_color(theme::ink()).child(value))
            .child(div().text_xs().text_color(theme::muted()).child(label))
    }

    fn icon_button(&self, cx: &mut Context<Self>, id: &'static str, icon: &'static str, action: &'static str) -> impl IntoElement {
        div()
            .id(id)
            .size(px(30.0))
            .flex()
            .items_center()
            .justify_center()
            .rounded_full()
            .bg(theme::glass_soft())
            .border_1()
            .border_color(theme::border())
            .shadow_sm()
            .cursor_pointer()
            .hover(|style| style.bg(theme::glass_hover()).border_color(theme::accent()))
            .active(|style| style.opacity(0.82))
            .on_click(cx.listener(move |this, _event, window, cx| this.press(action, window, cx)))
            .child(svg().path(icon).size_4().text_color(theme::ink()))
    }

    fn status_panel(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let running = self.is_running();
        let headline = if running { "Listening for profiles" } else { "Server is stopped" };
        let detail = match &self.notice {
            Some(notice) => notice.clone(),
            None => match &self.error {
                Some(error) => error.clone(),
                None if running => "Host and viewer profiles can join rooms through this server.".to_string(),
                None => "Press Start when you want profiles to connect.".to_string(),
            },
        };
        let detail_color = if self.notice.is_some() {
            theme::accent()
        } else if self.error.is_some() {
            theme::danger()
        } else {
            theme::muted()
        };

        self.panel()
            .child(self.panel_title("icons/server.svg", "Status"))
            .child(div().text_size(px(24.0)).font_weight(FontWeight::BOLD).text_color(theme::ink()).child(headline))
            .child(div().text_sm().line_clamp(2).text_color(detail_color).child(detail))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_2()
                    .child(
                        div()
                            .flex_1()
                            .truncate()
                            .text_base()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(theme::ink())
                            .child(self.server_url()),
                    )
                    .when(self.copied, |row| row.child(div().text_xs().text_color(theme::muted()).child("Copied")))
                    .child(self.icon_button(cx, "copy-url", if self.copied { "icons/check.svg" } else { "icons/copy.svg" }, "COPY")),
            )
            .child(
                div()
                    .flex()
                    .gap(px(theme::KEY_GAP))
                    .child(self.stat_tile("Connections", self.connections.to_string()))
                    .child(self.stat_tile("Rooms", self.rooms.len().to_string()))
                    .child(self.stat_tile("Uptime", self.uptime_label())),
            )
    }

    fn press_effect(&self, action: &'static str, primary: bool) -> impl IntoElement {
        let seq = self.press_seq;
        let tint = if primary { theme::white(0.85) } else { theme::accent() };

        div()
            .absolute()
            .size_full()
            .flex()
            .items_center()
            .justify_center()
            .child(div().rounded_full().bg(theme::white(0.55)).with_animation(
                SharedString::from(format!("ripple-{action}-{seq}")),
                Animation::new(Duration::from_millis(460)),
                move |element, delta| element.opacity((1.0 - delta) * 0.75).size(px(14.0 + delta * 104.0)),
            ))
            .child(
                div()
                    .absolute()
                    .flex()
                    .items_center()
                    .justify_center()
                    .child(svg().path("icons/paw.svg").size_5().text_color(tint))
                    .with_animation(SharedString::from(format!("paw-{action}-{seq}")), Animation::new(Duration::from_millis(460)), move |element, delta| {
                        element.opacity((1.0 - delta) * 0.85).mt(px(-delta * 14.0))
                    }),
            )
    }

    fn control_button(&self, cx: &mut Context<Self>, label: &'static str, icon: &'static str, action: &'static str, kind: ControlKind) -> impl IntoElement {
        let (bg, fg, hover) = match kind {
            ControlKind::Primary => (theme::accent(), theme::white(1.0), theme::accent_hover()),
            ControlKind::Danger => (theme::danger_soft(), theme::danger(), theme::glass_hover()),
            ControlKind::Glass => (theme::glass_soft(), theme::ink(), theme::glass_hover()),
        };
        let pressed = self.pressed == Some(action);

        div()
            .id(SharedString::from(format!("control-{action}")))
            .relative()
            .overflow_hidden()
            .flex_1()
            .h(px(36.0))
            .flex()
            .items_center()
            .justify_center()
            .gap_2()
            .rounded_2xl()
            .bg(bg)
            .border_1()
            .border_color(theme::border())
            .shadow_sm()
            .text_color(fg)
            .text_sm()
            .font_weight(FontWeight::BOLD)
            .cursor_pointer()
            .hover(move |style| style.bg(hover).border_color(theme::accent()))
            .active(|style| style.opacity(0.82))
            .on_click(cx.listener(move |this, _event, window, cx| this.press(action, window, cx)))
            .when(pressed, |button| button.child(self.press_effect(action, kind == ControlKind::Primary)))
            .child(svg().path(icon).size_4().text_color(fg))
            .child(label)
    }

    fn controls_panel(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let running = self.is_running();

        self.panel()
            .child(self.panel_title("icons/wifi.svg", "Controls"))
            .child(
                div()
                    .flex()
                    .gap(px(theme::KEY_GAP))
                    .when(running, |row| row.child(self.control_button(cx, "Stop", "icons/square.svg", "STOP", ControlKind::Danger)))
                    .when(!running, |row| row.child(self.control_button(cx, "Start", "icons/play.svg", "START", ControlKind::Primary)))
                    .child(self.control_button(cx, "Restart", "icons/rotate-cw.svg", "RESTART", ControlKind::Glass)),
            )
            .child(
                div()
                    .flex()
                    .gap(px(theme::KEY_GAP))
                    .child(self.control_button(cx, "Open viewer", "icons/globe.svg", "OPEN_VIEWER", ControlKind::Primary))
                    .child(self.control_button(cx, "Extract extension", "icons/list.svg", "EXTRACT", ControlKind::Glass)),
            )
            .child(
                div()
                    .flex()
                    .gap(px(theme::KEY_GAP))
                    .child(self.control_button(cx, "Copy viewer URL", "icons/copy.svg", "COPY_VIEWER", ControlKind::Glass))
                    .child(self.control_button(cx, "Copy server URL", "icons/server.svg", "COPY", ControlKind::Glass)),
            )
    }

    fn bind_button(&self, cx: &mut Context<Self>, label: &'static str, icon: &'static str, action: &'static str, selected: bool) -> impl IntoElement {
        let fg = if selected { theme::white(1.0) } else { theme::muted() };

        div()
            .id(SharedString::from(format!("bind-{action}")))
            .flex_1()
            .h(px(30.0))
            .flex()
            .items_center()
            .justify_center()
            .gap_2()
            .rounded_full()
            .bg(if selected { theme::accent() } else { theme::white(0.0) })
            .text_color(fg)
            .text_sm()
            .font_weight(FontWeight::BOLD)
            .cursor_pointer()
            .hover(move |style| style.bg(if selected { theme::accent_hover() } else { theme::glass_hover() }))
            .active(|style| style.opacity(0.82))
            .on_click(cx.listener(move |this, _event, window, cx| this.press(action, window, cx)))
            .child(svg().path(icon).size_4().text_color(fg))
            .child(label)
    }

    fn settings_panel(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let local = self.bind.is_loopback();
        let network = self.bind.is_unspecified();
        let bind_label = if self.edit_target == Some(EditTarget::Bind) {
            format!("{}|", self.edit_text)
        } else {
            self.bind.to_string()
        };
        let port_label = if self.edit_target == Some(EditTarget::Port) {
            format!("{}|", self.edit_text)
        } else {
            self.port.to_string()
        };
        let settings_note = if self.settings_mismatch() {
            format!(
                "Saved {}, still running on {}. Press Restart, then use the saved URL in the extension.",
                self.configured_server_url(),
                self.server_url()
            )
        } else {
            "Bind and port are saved. Use the exact server URL above in the extension.".to_string()
        };

        self.panel()
            .child(self.panel_title("icons/sliders.svg", "Settings"))
            .child(
                div()
                    .flex()
                    .p_1()
                    .rounded_full()
                    .bg(theme::white(0.42))
                    .border_1()
                    .border_color(theme::border())
                    .shadow_sm()
                    .child(self.bind_button(cx, "This PC", "icons/house.svg", "BIND_LOCAL", local))
                    .child(self.bind_button(cx, "Network", "icons/globe.svg", "BIND_LAN", network)),
            )
            .child(
                div()
                    .id("edit-bind")
                    .h(px(36.0))
                    .flex()
                    .items_center()
                    .justify_between()
                    .px_3()
                    .rounded_2xl()
                    .bg(theme::glass_soft())
                    .border_1()
                    .border_color(theme::border())
                    .cursor_pointer()
                    .hover(|style| style.bg(theme::glass_hover()).border_color(theme::accent()))
                    .on_click(cx.listener(|this, _event, window, cx| this.press("EDIT_BIND", window, cx)))
                    .child(div().text_xs().font_weight(FontWeight::BOLD).text_color(theme::muted()).child("CUSTOM BIND"))
                    .child(div().text_sm().font_weight(FontWeight::BOLD).text_color(theme::ink()).child(bind_label)),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(div().text_xs().font_weight(FontWeight::BOLD).text_color(theme::muted()).child("PORT"))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap_2()
                            .child(self.icon_button(cx, "port-down", "icons/minus.svg", "PORT_DOWN"))
                            .child(
                                div()
                                    .id("edit-port")
                                    .w(px(76.0))
                                    .h(px(30.0))
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .rounded_full()
                                    .bg(theme::glass_soft())
                                    .border_1()
                                    .border_color(theme::border())
                                    .cursor_pointer()
                                    .hover(|style| style.bg(theme::glass_hover()).border_color(theme::accent()))
                                    .on_click(cx.listener(|this, _event, window, cx| this.press("EDIT_PORT", window, cx)))
                                    .text_lg()
                                    .font_weight(FontWeight::BOLD)
                                    .text_color(theme::ink())
                                    .child(port_label),
                            )
                            .child(self.icon_button(cx, "port-up", "icons/plus.svg", "PORT_UP")),
                    ),
            )
            .child(
                div()
                    .text_xs()
                    .line_clamp(2)
                    .text_color(if self.settings_mismatch() { theme::danger() } else { theme::muted() })
                    .child(settings_note),
            )
    }

    fn room_row(&self, cx: &mut Context<Self>, code: String, host: Option<String>, viewer: Option<String>) -> impl IntoElement {
        let host_label = host.unwrap_or_else(|| "waiting".to_string());
        let viewer_label = viewer.unwrap_or_else(|| "waiting".to_string());
        let paired = host_label != "waiting" && viewer_label != "waiting";

        div()
            .flex()
            .items_center()
            .gap_3()
            .px_3()
            .py_1()
            .rounded_2xl()
            .bg(theme::glass_soft())
            .border_1()
            .border_color(theme::border())
            .child(div().text_base().font_weight(FontWeight::BOLD).text_color(theme::ink()).child(code.clone()))
            .child(div().flex_1().truncate().text_sm().text_color(theme::muted()).child(format!("{host_label}  ->  {viewer_label}")))
            .child(self.room_action(cx, code.clone(), "icons/copy.svg", false))
            .child(self.room_action(cx, code.clone(), "icons/globe.svg", true))
            .child(
                div()
                    .h(px(28.0))
                    .px_3()
                    .flex()
                    .items_center()
                    .rounded_full()
                    .bg(if paired { theme::accent_soft() } else { theme::scientific() })
                    .border_1()
                    .border_color(theme::border())
                    .text_xs()
                    .font_weight(FontWeight::BOLD)
                    .text_color(theme::ink())
                    .child(if paired { "Paired" } else { "Waiting" }),
            )
    }

    fn room_action(&self, cx: &mut Context<Self>, code: String, icon: &'static str, open: bool) -> impl IntoElement {
        div()
            .id(gpui::SharedString::from(format!("room-{}-{}", if open { "open" } else { "copy" }, code)))
            .size(px(30.0))
            .flex()
            .items_center()
            .justify_center()
            .rounded_full()
            .bg(theme::glass_soft())
            .border_1()
            .border_color(theme::border())
            .cursor_pointer()
            .hover(|style| style.bg(theme::glass_hover()).border_color(theme::accent()))
            .active(|style| style.opacity(0.82))
            .on_click(cx.listener(move |this, _event, _window, cx| {
                if open {
                    this.open_room_viewer(&code);
                } else {
                    this.copy_room_code(&code, cx);
                }

                cx.notify();
            }))
            .child(svg().path(icon).size_4().text_color(theme::ink()))
    }

    fn rooms_panel(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let rooms: Vec<_> = self.rooms.iter().take(6).cloned().collect();
        let empty = rooms.is_empty();

        self.panel()
            .flex_1()
            .min_h(px(0.0))
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(self.panel_title("icons/users.svg", "Rooms"))
                    .child(div().text_xs().font_weight(FontWeight::BOLD).text_color(theme::muted()).child(format!("{} active", self.rooms.len()))),
            )
            .when(empty, |panel| {
                panel.child(
                    div()
                        .flex_1()
                        .flex()
                        .flex_col()
                        .items_center()
                        .justify_center()
                        .gap_2()
                        .child(svg().path("icons/paw.svg").size_6().text_color(theme::accent()))
                        .child(div().text_base().font_weight(FontWeight::SEMIBOLD).text_color(theme::ink()).child("No rooms yet"))
                        .child(div().text_sm().text_color(theme::muted()).child("Start sharing in a profile and the room appears here.")),
                )
            })
            .children(rooms.into_iter().map(|room| self.room_row(cx, room.code, room.host, room.viewer)))
    }

    fn logs_panel(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let logs: Vec<_> = self.logs.iter().rev().take(5).cloned().collect();
        let empty = logs.is_empty();

        self.panel()
            .h(px(162.0))
            .flex_shrink_0()
            .child(
                div().flex().items_center().justify_between().child(self.panel_title("icons/list.svg", "Logs")).child(
                    div()
                        .id("open-log")
                        .h(px(28.0))
                        .px_3()
                        .flex()
                        .items_center()
                        .gap_2()
                        .rounded_full()
                        .bg(theme::glass_soft())
                        .border_1()
                        .border_color(theme::border())
                        .shadow_sm()
                        .text_xs()
                        .font_weight(FontWeight::BOLD)
                        .text_color(theme::ink())
                        .cursor_pointer()
                        .hover(|style| style.bg(theme::glass_hover()).border_color(theme::accent()))
                        .active(|style| style.opacity(0.82))
                        .on_click(cx.listener(|this, _event, window, cx| this.press("OPEN_LOG", window, cx)))
                        .child(svg().path("icons/file-text.svg").size_4().text_color(theme::ink()))
                        .child("Open log"),
                ),
            )
            .when(empty, |panel| panel.child(div().text_sm().text_color(theme::muted()).child("Server events will appear here.")))
            .children(logs.into_iter().map(|entry| {
                div()
                    .flex()
                    .items_center()
                    .gap_3()
                    .child(
                        div()
                            .w(px(48.0))
                            .text_xs()
                            .font_weight(FontWeight::BOLD)
                            .text_color(theme::muted())
                            .child(format_elapsed(entry.elapsed_secs)),
                    )
                    .child(div().flex_1().truncate().text_sm().text_color(theme::ink()).child(entry.message))
            }))
    }

    fn footer(&self, cx: &mut Context<Self>) -> impl IntoElement {
        div()
            .h(px(theme::FOOTER_H))
            .flex_shrink_0()
            .flex()
            .items_center()
            .justify_between()
            .text_xs()
            .text_color(theme::muted())
            .child("Copyright 2026 ftoolz.org")
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_2()
                    .child(concat!("v", env!("CARGO_PKG_VERSION")))
                    .child(self.icon_button(cx, "about-open", "icons/info.svg", "ABOUT")),
            )
    }

    fn about_overlay(&self, cx: &mut Context<Self>) -> impl IntoElement {
        div()
            .id("about-overlay")
            .absolute()
            .inset_0()
            .flex()
            .items_center()
            .justify_center()
            .bg(gpui::hsla(0.72, 0.24, 0.18, 0.42))
            .on_click(cx.listener(|this, _event, window, cx| this.press("CLOSE_ABOUT", window, cx)))
            .child(
                div()
                    .w(px(360.0))
                    .flex()
                    .flex_col()
                    .gap_4()
                    .p(px(theme::CARD_PAD))
                    .rounded_3xl()
                    .bg(theme::glass_strong())
                    .border_1()
                    .border_color(theme::border())
                    .shadow_lg()
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .child(self.brand())
                            .child(self.icon_button(cx, "about-close", "icons/x.svg", "CLOSE_ABOUT")),
                    )
                    .child(
                        div()
                            .text_sm()
                            .text_color(theme::muted())
                            .child("Runs the built-in ViMirror server and web viewer, and extracts the browser extension for install. Video travels peer to peer when the network allows it."),
                    )
                    .child(div().text_sm().text_color(theme::ink()).child(concat!("Version ", env!("CARGO_PKG_VERSION"))))
                    .child(div().text_xs().text_color(theme::muted()).child("Copyright 2026 ftoolz.org. All rights reserved.")),
            )
    }
}

#[derive(Clone, Copy, PartialEq)]
enum ControlKind {
    Primary,
    Danger,
    Glass,
}

impl Render for ViMirrorApp {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let focused = self.focus_handle().is_focused(window);
        let border = if focused { theme::accent() } else { theme::border() };

        div()
            .size_full()
            .font_family("Catamaran")
            .track_focus(&self.focus_handle())
            .on_key_down(cx.listener(|this, event, window, cx| this.key_down(event, window, cx)))
            .child(
                div()
                    .size_full()
                    .relative()
                    .overflow_hidden()
                    .border_1()
                    .border_color(border)
                    .child(self.backdrop())
                    .child(
                        div()
                            .size_full()
                            .relative()
                            .flex()
                            .flex_col()
                            .gap(px(theme::SECTION_GAP))
                            .p(px(theme::CARD_PAD))
                            .bg(theme::glass())
                            .child(self.header(cx))
                            .child(
                                div()
                                    .flex_1()
                                    .min_h(px(0.0))
                                    .overflow_hidden()
                                    .flex()
                                    .gap(px(theme::SECTION_GAP))
                                    .child(
                                        div()
                                            .w(px(352.0))
                                            .flex_shrink_0()
                                            .min_h(px(0.0))
                                            .overflow_hidden()
                                            .flex()
                                            .flex_col()
                                            .gap(px(theme::SECTION_GAP))
                                            .child(self.status_panel(cx))
                                            .child(self.controls_panel(cx))
                                            .child(self.settings_panel(cx)),
                                    )
                                    .child(
                                        div()
                                            .flex_1()
                                            .min_w(px(0.0))
                                            .min_h(px(0.0))
                                            .overflow_hidden()
                                            .flex()
                                            .flex_col()
                                            .gap(px(theme::SECTION_GAP))
                                            .child(self.rooms_panel(cx))
                                            .child(self.logs_panel(cx)),
                                    ),
                            )
                            .child(self.footer(cx)),
                    )
                    .when(self.show_about, |shell| shell.child(self.about_overlay(cx))),
            )
    }
}
