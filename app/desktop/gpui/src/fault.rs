//! Tells the helper where the window panicked. The helper decides whether anybody else hears of it.
use crate::service;
use serde_json::{Value, json};
use std::{
    cell::Cell,
    sync::atomic::{AtomicUsize, Ordering},
};

/// The longest path that the contract takes.
const PATH: usize = 256;

thread_local! {
    /// Never cleared: what panics while it unwinds, or while it is told, says nothing new.
    static TOLD: Cell<bool> = const { Cell::new(false) };
}
static TURN: AtomicUsize = AtomicUsize::new(0);

/// The payload of `ReportPanic`.
pub fn word(path: &str, line: u32, column: u32) -> Value {
    if path.len() > PATH {
        return json!({"place":null});
    }
    json!({"place":{"path":path,"line":line,"column":column}})
}

/// From now on a panic is told before it goes on, whether it unwinds or ends the process.
///
/// Only its place is read. Its message can hold the name of a file, so it goes nowhere but to stderr, as before.
pub fn watch() {
    let before = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |panic| {
        before(panic);
        if TOLD.try_with(|told| told.replace(true)).unwrap_or(true) {
            return;
        }
        let payload = panic.location().map_or(json!({"place":null}), |place| {
            word(place.file(), place.line(), place.column())
        });
        service::farewell(TURN.fetch_add(1, Ordering::Relaxed), "ReportPanic", payload);
    }));
}
