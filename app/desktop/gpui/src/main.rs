use find3r_gpui::{asset::Asset, service, window};
use gpui::Application;

fn main() {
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
