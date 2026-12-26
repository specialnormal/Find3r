// A release opens no console of its own. Its stderr still goes where whoever started it sends it.
#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]
use find3r_gpui::{asset::Asset, native, service, viewer, window};
use gpui::Application;

fn main() {
    if viewer::serve() {
        return;
    }
    Application::new().with_assets(Asset).run(|cx| {
        window::prepare(cx);
        cx.on_window_closed(|cx| cx.quit()).detach();
        match window::open(service::program(), cx) {
            Ok(open) => {
                cx.activate(true);
                // It fails only for a window that is closed already.
                let _ = open.update(cx, |_, window, cx| native::rouse(window, cx));
                #[cfg(feature = "drive")]
                find3r_gpui::drive::start(open, cx);
            }
            Err(error) => {
                eprintln!("Find3r could not open its window: {error}");
                cx.quit();
            }
        }
    });
}
