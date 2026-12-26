//! Windows moves a window by the part of it that is named as its title bar, see `view/caption.rs`. No script can drive
//! this one yet.

pub fn drag_window(_: &gpui::Window) {}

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
    Err("not written for Windows yet".into())
}

/// Only X11 needs it.
pub fn rouse(_: &gpui::Window, _: &gpui::App) {}

pub fn framed(_: &gpui::Window) -> bool {
    false
}
