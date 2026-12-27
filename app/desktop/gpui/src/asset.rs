//! Icons compiled into the binary.
use gpui::{AssetSource, Result, SharedString};
use std::borrow::Cow;

macro_rules! icon {
    ($($name:literal),* $(,)?) => {
        const ICON: &[(&str, &[u8])] = &[$((
            concat!("icons/", $name, ".svg"),
            include_bytes!(concat!("../icon/", $name, ".svg")),
        )),*];
    };
}
// The `icons/` prefix is the one gpui-component asks for.
icon!(
    "activity",
    "archive-color",
    "audio-color",
    "bucket",
    "check",
    "chevron-down",
    "chevron-left",
    "chevron-right",
    "chevron-up",
    "circle-x",
    "close",
    "columns",
    "download",
    "eye",
    "eye-off",
    "file-color",
    "folder-add",
    "folder-color",
    "gallery",
    "grid",
    "group",
    "image-color",
    "info",
    "list",
    "menu",
    "pause",
    "pdf-color",
    "play",
    "plus",
    "refresh",
    "search",
    "server",
    "sidebar",
    "sort",
    "sound",
    "sound-off",
    "text-color",
    "trash",
    "upload",
    "video-color",
    "warning",
    "window-close",
    "window-maximize",
    "window-minimize",
    "window-restore",
);

pub struct Asset;

impl AssetSource for Asset {
    fn load(&self, path: &str) -> Result<Option<Cow<'static, [u8]>>> {
        if path == "icons/find3r.png" {
            return Ok(Some(Cow::Borrowed(include_bytes!(
                "../../../web/icon-96.png"
            ))));
        }
        Ok(ICON
            .iter()
            .find(|(name, _)| *name == path)
            .map(|(_, bytes)| Cow::Borrowed(*bytes)))
    }
    fn list(&self, path: &str) -> Result<Vec<SharedString>> {
        Ok(ICON
            .iter()
            .filter(|(name, _)| name.starts_with(path))
            .map(|(name, _)| SharedString::from(*name))
            .collect())
    }
}
