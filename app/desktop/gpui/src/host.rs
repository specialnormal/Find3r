//! What differs between the systems this window runs on. A window asks the [`Host`] it was given, so a test can play
//! either system on any machine. Keys are the exception: GPUI turns `secondary-` into Command or Control when it is built.
use gpui::Modifiers;
use std::path::PathBuf;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Host {
    Mac,
    Windows,
}

impl Host {
    /// The system this program was built for.
    pub const OWN: Self = if cfg!(windows) {
        Self::Windows
    } else {
        Self::Mac
    };

    /// The one of two that belongs to this system.
    pub const fn pick<T: Copy>(self, mac: T, windows: T) -> T {
        match self {
            Self::Mac => mac,
            Self::Windows => windows,
        }
    }
    /// Rows let go of with this key held are copied, as in the system's own file manager.
    pub fn copies(self, held: Modifiers) -> bool {
        self.pick(held.alt, held.control)
    }
    /// A path from the helper as this system writes it. Windows opens files by backslashes only.
    pub fn path(self, path: &str) -> PathBuf {
        match self {
            Self::Mac => path.into(),
            Self::Windows => path.replace('/', "\\").into(),
        }
    }
}
