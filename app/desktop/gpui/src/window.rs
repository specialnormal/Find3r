//! One Finder window: native traffic lights, a transparent title bar and the system's blur.
use crate::{action, finder::Finder, view::tone};
use gpui::{prelude::*, *};
use gpui_component::{Root, Theme};
use std::path::PathBuf;

/// Run once, before the first window.
pub fn prepare(cx: &mut App) {
    gpui_component::init(cx);
    tone::apply(cx);
    action::bind(cx);
    action::menu(cx);
}

pub fn open(program: PathBuf, cx: &mut App) -> Result<WindowHandle<Root>> {
    let bounds = Bounds::centered(None, size(px(1080.), px(680.)), cx);
    let option = WindowOptions {
        window_bounds: Some(WindowBounds::Windowed(bounds)),
        titlebar: Some(TitlebarOptions {
            title: Some("Find3r".into()),
            appears_transparent: true,
            traffic_light_position: Some(point(px(18.), px(18.))),
        }),
        window_background: WindowBackgroundAppearance::Blurred,
        window_min_size: Some(size(px(860.), px(420.))),
        ..Default::default()
    };
    cx.open_window(option, |window, cx| {
        window
            .observe_window_appearance(|window, cx| {
                Theme::sync_system_appearance(Some(window), cx);
                tone::apply(cx);
                window.refresh();
            })
            .detach();
        let finder = cx.new(|cx| Finder::new(program, window, cx));
        let guard = finder.downgrade();
        window.on_window_should_close(cx, move |_, cx| {
            guard
                .update(cx, |finder, cx| finder.may_quit(cx))
                .unwrap_or(true)
        });
        cx.new(|cx| Root::new(finder, window, cx))
    })
}
