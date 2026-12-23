//! Stands in until the Windows port: the window cannot be dragged by its toolbar, and no script can drive it.

pub fn drag_window() {}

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
