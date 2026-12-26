//! What the gallery shows large: one file at a time, read only when it is small and the selection has rested on it.
use crate::{
    client,
    contract::{Preview, PreviewBound, PreviewKind, Row, ViewMode},
    finder::Finder,
    picture,
    state::{listing::Row as _, offer::Offer, text},
    view::{look, widget},
    wire::Failure,
};
use gpui::{prelude::*, *};
use std::{sync::Arc, time::Duration};

/// How long a file stays selected before anything is asked about it.
const REST: Duration = Duration::from_millis(250);
/// The most text the helper copies for the gallery.
const TEXT_LIMIT: u64 = 64 * 1024;

pub struct Large {
    pub row: Row,
    pub stage: Stage,
}
pub enum Stage {
    /// Resting, or on its way.
    Waiting,
    Image(Arc<RenderImage>),
    Text {
        line: Arc<[SharedString]>,
        cut: bool,
    },
    /// Only its icon is shown.
    Plain {
        why: Option<String>,
        /// Quick Look would show more, because there a person asks for it.
        look: bool,
    },
}
impl Stage {
    fn reason(why: impl Into<String>) -> Self {
        let why = Some(why.into());
        Self::Plain { why, look: false }
    }
}

impl Finder {
    /// Follows the selection while the gallery is open. Whatever was on its way for another file is interrupted.
    pub(crate) fn enlarge(&mut self, cx: &mut Context<Self>) {
        let row = match self.shape() {
            ViewMode::Gallery => self.selection.only().cloned(),
            ViewMode::Icon | ViewMode::List | ViewMode::Column => None,
        };
        if self.large.as_ref().map(|large| &large.row) == row.as_ref() {
            return;
        }
        self.large_task = None;
        let object = row
            .as_ref()
            .filter(|row| !row.is_folder() && row.addressable())
            .zip(self.place())
            .and_then(|(row, place)| client::object(place, row.key()));
        let stage = match (&row, &object) {
            (_, Some(_)) => Stage::Waiting,
            (Some(row), None) if !row.is_folder() => {
                Stage::reason("This item's name cannot be used safely.")
            }
            _ => Stage::Plain {
                why: None,
                look: false,
            },
        };
        self.put(row.map(|row| Large { row, stage }), cx);
        let Some(object) = object else { return };
        let client = self.client.clone();
        let viewer = self.outside.viewer.is_some();
        self.large_task = Some(cx.spawn(async move |this, cx| {
            cx.background_executor().timer(REST).await;
            let stage = async {
                let small = |preview: &Preview| preview.automatic;
                let (preview, path) = client.show(&object, PreviewBound::Gallery, small).await?;
                let offer = Offer::of(&preview, viewer);
                let Some(path) = path else {
                    return Ok(match preview.kind {
                        PreviewKind::Image | PreviewKind::Text => {
                            let size = widget::size(preview.size);
                            let why = format!("At {size}, this file is loaded only when you ask.");
                            Stage::Plain {
                                why: Some(why),
                                look: true,
                            }
                        }
                        _ if matches!(offer, Offer::Paper | Offer::Film) => Stage::Plain {
                            why: Some("Quick Look can show this file.".into()),
                            look: true,
                        },
                        _ if let Offer::Large(size) = offer => Stage::reason(look::large(size)),
                        PreviewKind::Pdf | PreviewKind::Audio | PreviewKind::Video => {
                            Stage::reason(
                                "Find3r cannot show this kind of file. Open it in its app.",
                            )
                        }
                        PreviewKind::None => {
                            Stage::reason("There is no preview for this kind of file.")
                        }
                    });
                };
                let read = cx.background_executor();
                if preview.kind == PreviewKind::Image {
                    let image = read.spawn(async move { picture::read(&path) }).await;
                    return Ok(match image {
                        Ok(image) => Stage::Image(Arc::new(image)),
                        Err(refusal) => Stage::reason(refusal.text()),
                    });
                }
                let cut = preview.size > TEXT_LIMIT;
                let line = read.spawn(async move { look::read_text(&path, TEXT_LIMIT) });
                Ok(match line.await {
                    Ok(line) => Stage::Text { line, cut },
                    Err(_) => Stage::reason("The preview file could not be read."),
                })
            }
            .await
            .unwrap_or_else(|failure: Failure| Stage::reason(text::failure(&failure)));
            let _ = this.update(cx, |this, cx| {
                if let Some(large) = this.large.take() {
                    let row = large.row;
                    this.put(Some(Large { row, stage }), cx);
                }
            });
        }));
    }

    /// The only way the large part changes, so that no image outlives its turn, here or on the graphics card.
    fn put(&mut self, next: Option<Large>, cx: &mut Context<Self>) {
        let old = std::mem::replace(&mut self.large, next);
        if let Some(Stage::Image(image)) = old.map(|large| large.stage) {
            picture::release(image, cx);
        }
        cx.notify();
    }
}
