//! Quick Look: images and text here, everything else by its facts.
use super::{
    tone::Tone,
    widget::{self, Weight, button, col, icon, picture, row, scrim},
};
use crate::{contract::Row, finder::Finder};
use gpui::{prelude::*, *};
use std::{
    fs::File,
    io::{self, Read},
    path::{Path, PathBuf},
    sync::Arc,
};
use unicode_segmentation::UnicodeSegmentation;

#[derive(Default)]
pub struct Look {
    pub row: Option<Row>,
    pub scene: Scene,
}

#[derive(Clone, Default)]
pub enum Scene {
    #[default]
    Loading,
    Opening,
    Image(PathBuf),
    Text {
        line: Arc<[SharedString]>,
        cut: bool,
    },
    Plain,
    Failed(String),
}

/// Longer lines continue below, so that one enormous line cannot stall drawing.
const WRAP: usize = 110;

/// Reads at most `limit` bytes. Runs off the main thread.
pub fn read_text(path: &Path, limit: u64) -> io::Result<Arc<[SharedString]>> {
    let mut byte = Vec::new();
    File::open(path)?.take(limit).read_to_end(&mut byte)?;
    // A copy that was cut may end inside a character.
    if let Err(error) = std::str::from_utf8(&byte)
        && error.error_len().is_none()
    {
        byte.truncate(error.valid_up_to());
    }
    Ok(wrap(&String::from_utf8_lossy(&byte)))
}
fn wrap(text: &str) -> Arc<[SharedString]> {
    let mut line = Vec::new();
    for source in text.trim_start_matches('\u{FEFF}').lines() {
        let source = source.replace('\t', "    ");
        let cluster: Vec<&str> = source.graphemes(true).collect();
        if cluster.is_empty() {
            line.push(SharedString::default());
        }
        line.extend(cluster.chunks(WRAP).map(|part| part.concat().into()));
    }
    line.into()
}

/// Files that open in a viewer and cannot run anything. The bucket is untrusted and the
/// temporary copy carries no quarantine flag, so a `.command` or `.app` must never open.
pub fn safe_to_open(name: &str) -> bool {
    const SAFE: [&str; 26] = [
        "png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "heic", "tif", "tiff", "pdf", "txt",
        "md", "csv", "json", "log", "mp3", "m4a", "wav", "ogg", "flac", "mp4", "m4v", "mov",
        "webm", "aac",
    ];
    Path::new(name)
        .extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| SAFE.contains(&extension.to_ascii_lowercase().as_str()))
}

/// The picture for a row, by its extension.
pub fn art(row: &Row) -> &'static str {
    if row.is_folder() {
        return "folder";
    }
    let name = row.name().to_ascii_lowercase();
    match name.rsplit_once('.').map(|(_, extension)| extension) {
        Some(
            "png" | "jpg" | "jpeg" | "gif" | "webp" | "avif" | "bmp" | "heic" | "tif" | "tiff"
            | "svg",
        ) => "image",
        Some("mp4" | "m4v" | "mov" | "webm" | "mkv" | "avi") => "video",
        Some("mp3" | "m4a" | "wav" | "ogg" | "flac" | "aac") => "audio",
        Some("pdf") => "pdf",
        Some("zip" | "gz" | "tgz" | "tar" | "7z" | "rar" | "zst" | "xz" | "bz2" | "dmg") => {
            "archive"
        }
        Some(
            "txt" | "md" | "csv" | "json" | "log" | "xml" | "yml" | "yaml" | "toml" | "html" | "ts"
            | "js" | "rs" | "py" | "sh",
        ) => "text",
        _ => "file",
    }
}

impl Finder {
    pub fn view_look(&self, window: &Window, tone: Tone, cx: &mut Context<Self>) -> Option<Div> {
        let look = self.look.as_ref()?;
        let row_ = look.row.as_ref()?;
        let view = window.viewport_size();
        let width = (view.width - px(96.)).min(px(980.)).max(px(320.));
        let height = (view.height - px(96.)).max(px(240.));
        let fact = |text: String| {
            col()
                .debug_selector(|| "look-icon".into())
                .size_full()
                .items_center()
                .justify_center()
                .gap(px(12.))
                .child(picture(art(row_), 128.))
                .child(div().text_color(tone.dim).child(text))
        };
        let body = match &look.scene {
            Scene::Loading => fact("Loading…".into()),
            Scene::Opening => fact("Downloading a copy to open…".into()),
            Scene::Failed(why) => fact(why.clone()),
            Scene::Plain => fact(match row_ {
                Row::Folder { .. } => "Folder".into(),
                Row::Object {
                    size,
                    label,
                    modified,
                    ..
                } => format!("{label} · {} · {}", widget::size(*size), modified.label),
            }),
            Scene::Image(path) => {
                let dim = tone.dim;
                let base = row().debug_selector(|| "look-image".into());
                base.size_full().justify_center().p(px(12.)).child(
                    img(path.clone())
                        .size_full()
                        .object_fit(ObjectFit::ScaleDown)
                        .with_fallback(move || {
                            row()
                                .size_full()
                                .justify_center()
                                .text_color(dim)
                                .child("This image cannot be shown here.")
                                .into_any_element()
                        }),
                )
            }
            Scene::Text { line, cut } => {
                let text = line.clone();
                col()
                    .debug_selector(|| "look-text".into())
                    .size_full()
                    .child(
                        uniform_list("look-text", line.len(), move |range, _, _| {
                            range
                                .filter_map(|index| text.get(index).cloned())
                                .map(|line| {
                                    div().h(px(18.)).px(px(16.)).whitespace_nowrap().child(line)
                                })
                                .collect::<Vec<_>>()
                        })
                        .flex_1()
                        .font_family("Menlo")
                        .text_size(px(12.)),
                    )
                    .when(*cut, |d| {
                        d.child(
                            div()
                                .px(px(16.))
                                .py(px(6.))
                                .text_color(tone.dim)
                                .child("Only the beginning is shown."),
                        )
                    })
            }
        };
        let can_open = !row_.is_folder()
            && safe_to_open(row_.name())
            && !matches!(look.scene, Scene::Opening | Scene::Loading);
        let target = row_.clone();
        let title = widget::fitted(row_.name(), widget::TEXT, width - px(220.), window);
        Some(
            scrim(tone).child(
                col()
                    .occlude()
                    .w(width)
                    .h(height)
                    .rounded(px(12.))
                    .overflow_hidden()
                    .bg(tone.content)
                    .border_1()
                    .border_color(tone.line)
                    .shadow_xl()
                    .text_color(tone.text)
                    .text_size(widget::TEXT)
                    .child(
                        row()
                            .h(px(44.))
                            .flex_none()
                            // The sheet clips to a rectangle, so its corners are ours to round.
                            .rounded_t(px(11.))
                            .px(px(12.))
                            .gap(px(10.))
                            .bg(tone.bar)
                            .border_b_1()
                            .border_color(tone.line)
                            .child(
                                div()
                                    .id("look-close")
                                    .p(px(4.))
                                    .rounded(px(6.))
                                    .hover(move |d| d.bg(tone.hover))
                                    .child(icon("close", 14., tone.text))
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        if this.look.is_some() {
                                            this.toggle_look(cx);
                                        }
                                    })),
                            )
                            .child(
                                div()
                                    .flex_1()
                                    .min_w_0()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .child(title),
                            )
                            .when(can_open, |d| {
                                d.child(button(
                                    "look-open",
                                    "Open in App",
                                    Weight::Plain,
                                    true,
                                    tone,
                                    cx.listener(move |this, _, _, cx| {
                                        this.open_outside(target.clone(), cx)
                                    }),
                                ))
                            }),
                    )
                    .child(div().flex_1().min_h_0().child(body)),
            ),
        )
    }
}

#[cfg(test)]
mod test {
    use super::{safe_to_open, wrap};

    #[test]
    fn nothing_that_can_run_is_opened() {
        for name in [
            "a.command",
            "a.app",
            "a.sh",
            "a.terminal",
            "a.html",
            "a.svg",
            "a",
            "pdf",
            "x.pdf.command",
            "a.webloc",
            "a.pkg",
        ] {
            assert!(!safe_to_open(name), "{name}");
        }
        assert!(safe_to_open("รายงาน.PDF") && safe_to_open("/tmp/x/photo.jpeg"));
    }

    #[test]
    fn text_is_split_into_bounded_lines_without_breaking_clusters() {
        let line = wrap(&format!("\u{FEFF}a\n\n{}\r\nend", "กี่".repeat(150)));
        assert_eq!(line.len(), 5);
        assert_eq!(line[0], "a");
        assert_eq!(line[2], "กี่".repeat(110));
        assert_eq!(line[4], "end");
    }
}
