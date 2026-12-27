// A release opens no console of its own. Its stderr still goes where whoever started it sends it.
#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]
use find3r_gpui::{asset::Asset, fault, service, viewer, window};
use gpui::Application;

fn main() {
    if find3r_gpui::update::serve() || viewer::serve() {
        return;
    }
    // Not in a viewer: what it chokes on is a file of the user, and the window survives it.
    fault::watch();
    Application::new().with_assets(Asset).run(|cx| {
        window::prepare(cx);
        cx.on_window_closed(|cx| cx.quit()).detach();
        match window::open(service::program(), cx) {
            Ok(_window) => {
                cx.activate(true);
                #[cfg(feature = "drive")]
                find3r_gpui::drive::start(_window, cx);
            }
            Err(error) => {
                eprintln!("Find3r could not open its window: {error}");
                cx.quit();
            }
        }
    });
}
