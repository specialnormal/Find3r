//! One Finder window. On a Mac it has native traffic lights, a transparent title bar and the system's blur. On Windows
//! and Linux it draws its own buttons and is opaque, because dragging a blurred window lags on Windows and Linux has no
//! blur that every desktop knows.
use crate::{action, finder::Finder, host::Host, state::setting, view::tone};
use gpui::{prelude::*, *};
use gpui_component::{Root, Theme};
use std::path::PathBuf;

/// Run once, before the first window.
pub fn prepare(cx: &mut App) {
    gpui_component::init(cx);
    tone::apply(cx);
    action::bind(Host::OWN, cx);
    cx.set_menus(action::menu(Host::OWN, setting::buy(Host::OWN).is_some()));
}

/// Below this the toolbar has no room for its buttons. Windows also has the window's own there.
pub fn smallest(host: Host) -> Size<Pixels> {
    size(host.pick(px(860.), px(960.)), px(420.))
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
        window_background: Host::OWN.pick(
            WindowBackgroundAppearance::Blurred,
            WindowBackgroundAppearance::Opaque,
        ),
        window_min_size: Some(smallest(Host::OWN)),
        // Asked for on Linux only. The other systems never look at it.
        window_decorations: Some(WindowDecorations::Client),
        app_id: Some("find3r-edge".into()),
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
