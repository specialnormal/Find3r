//! GPUI offers on Linux what the other systems need their own calls for.

pub fn drag_window(window: &gpui::Window) {
    window.start_window_move();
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
