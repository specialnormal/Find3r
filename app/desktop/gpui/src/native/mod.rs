//! What GPUI 0.2.2 does not offer, once for each system with the same names. The only unsafe code in the app.
#[cfg(target_os = "macos")]
mod mac;
#[cfg(target_os = "macos")]
mod mac_film;
#[cfg(target_os = "macos")]
mod mac_object;
#[cfg(target_os = "macos")]
mod mac_paper;
#[cfg(target_os = "macos")]
pub use mac::*;
#[cfg(target_os = "macos")]
pub use mac_film::{Film, listen, wake};
#[cfg(target_os = "macos")]
pub use mac_paper::Paper;
#[cfg(windows)]
mod windows;
#[cfg(windows)]
mod windows_film;
#[cfg(windows)]
mod windows_paper;
#[cfg(windows)]
pub use windows::*;
#[cfg(windows)]
pub use windows_film::{Film, listen, wake};
#[cfg(windows)]
pub use windows_paper::Paper;
#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "linux")]
mod linux_viewer;
#[cfg(target_os = "linux")]
pub use linux::*;
#[cfg(target_os = "linux")]
pub use linux_viewer::{Film, Paper, listen, wake};
