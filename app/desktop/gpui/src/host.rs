//! What differs between the systems this window runs on. A window asks the [`Host`] it was given, so a test can play
//! any system on any machine. Keys are the exception: GPUI turns `secondary-` into Command or Control when it is built.
use gpui::Modifiers;
use std::path::PathBuf;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Host {
    Mac,
    Windows,
    Linux,
}

impl Host {
    /// The system this program was built for.
    pub const OWN: Self = if cfg!(windows) {
        Self::Windows
    } else if cfg!(target_os = "macos") {
        Self::Mac
    } else {
        Self::Linux
    };

    /// The one of two that belongs to this system. Linux looks and answers to keys as Windows does.
    pub const fn pick<T: Copy>(self, mac: T, pc: T) -> T {
        match self {
            Self::Mac => mac,
            Self::Windows | Self::Linux => pc,
        }
    }
    /// As `pick`, for a text or a name that is another one on each of the three.
    pub const fn name<T: Copy>(self, mac: T, windows: T, linux: T) -> T {
        match self {
            Self::Mac => mac,
            Self::Windows => windows,
            Self::Linux => linux,
        }
    }
    /// Whether the window draws its own buttons and holds what a Mac has in its menu bar.
    pub const fn draws_caption(self) -> bool {
        self.pick(false, true)
    }
    /// Rows let go of with this key held are copied, as in the system's own file manager.
    pub fn copies(self, held: Modifiers) -> bool {
        self.pick(held.alt, held.control)
    }
    /// A path from the helper as this system writes it. Windows opens files by backslashes only.
    pub fn path(self, path: &str) -> PathBuf {
        match self {
            Self::Mac | Self::Linux => path.into(),
            Self::Windows => path.replace('/', "\\").into(),
        }
    }
}
