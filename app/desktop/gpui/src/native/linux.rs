//! GPUI offers on Linux what the other systems need their own calls for.
use std::time::Duration;
use x11rb::{
    connection::Connection,
    errors::ReplyError,
    protocol::xproto::{AtomEnum, ConnectionExt, EXPOSE_EVENT, EventMask, ExposeEvent},
};

pub fn drag_window(window: &gpui::Window) {
    window.start_window_move();
}

/// When the first picture is asked for. A slow desktop may show the window only after the first of them.
const WAKE: [Duration; 3] = [
    Duration::from_millis(100),
    Duration::from_millis(400),
    Duration::from_millis(1500),
];

/// GPUI draws under X11 once it has read that its window is on the screen. That news often comes together with an answer
/// it waits for, and then lies unread until the next event, such as a move of the mouse: until then the window is black.
/// So the window is told, over a connection of its own, that it needs to be drawn. Wayland has no such trouble.
pub fn rouse(_: &gpui::Window, cx: &gpui::App) {
    let timer = cx.background_executor().clone();
    cx.background_executor()
        .spawn(async move {
            let Ok((server, screen)) = x11rb::connect(None) else {
                return;
            };
            for rest in WAKE {
                timer.timer(rest).await;
                if expose(&server, screen).is_err() {
                    return;
                }
            }
        })
        .detach();
}

/// GPUI does not say which of the server's windows is its own, but writes the process on it.
fn expose(server: &impl Connection, screen: usize) -> Result<(), ReplyError> {
    let name = server.intern_atom(false, b"_NET_WM_PID")?.reply()?.atom;
    let mut around = vec![server.setup().roots[screen].root];
    // Below the screen lie the frames of the desktop, and in them the windows.
    for _ in 0..3 {
        let mut inside = Vec::new();
        for one in around {
            // Any of them may close at any time.
            if let Ok(tree) = server.query_tree(one)?.reply() {
                inside.extend(tree.children);
            }
        }
        for &one in &inside {
            let process = server.get_property(false, one, name, AtomEnum::CARDINAL, 0, 1)?;
            let process = process.reply().ok();
            if process.and_then(|found| found.value32()?.next()) == Some(std::process::id()) {
                let event = ExposeEvent {
                    response_type: EXPOSE_EVENT,
                    window: one,
                    ..Default::default()
                };
                return server
                    .send_event(false, one, EventMask::EXPOSURE, event)?
                    .check();
            }
        }
        around = inside;
    }
    Ok(())
}

/// A desktop may refuse to leave the title bar to the window. Two sets of buttons would be one too many.
pub fn framed(window: &gpui::Window) -> bool {
    matches!(window.window_decorations(), gpui::Decorations::Server)
}

#[cfg(feature = "drive")]
#[derive(Clone, Copy)]
pub enum Pointer {
    Press,
    Release,
    Move,
    Drag,
}
#[cfg(feature = "drive")]
#[derive(Clone, Copy)]
pub enum Held {
    Nothing,
    Control,
    Option,
}
#[cfg(feature = "drive")]
pub fn point(_: Pointer, _: f64, _: f64, _: Held) {}
#[cfg(feature = "drive")]
pub fn capture(_: &std::path::Path) -> Result<(), String> {
    Err("not written for Linux yet".into())
}
