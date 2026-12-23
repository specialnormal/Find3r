//! The gallery: one file large, and the others in a strip that is drawn from their names alone.
use super::{
    look::{art, safe_to_open},
    tone::Tone,
    widget::{self, SMALL, TEXT, Weight, button, col, picture, row},
};
use crate::{
    contract::Row,
    finder::Finder,
    gallery::{Large, Stage},
    press::named_row,
    state::strip::CELL,
};
use gpui::{prelude::*, *};
use gpui_component::scroll::Scrollbar;

/// The strip with the names of the groups, the items and the scrollbar.
const STRIP: f32 = 118.;
const HEAD: f32 = 20.;

impl Finder {
    pub fn view_gallery(
        &mut self,
        room: Pixels,
        window: &Window,
        tone: Tone,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let at = self.active();
        let strip = self.strip();
        // `keep` waits for a width, and this is it. A new width keeps the selected icon in sight.
        let (offset, before) = self.pane[at].sight();
        let resized = before > 0. && (before - f32::from(room)).abs() > 0.5;
        if resized && let Some(index) = self.selection.at(&self.pane[at].listing) {
            let next = strip.reveal(index, offset, room.into());
            self.pane[at].strip.set_offset(point(px(-next), px(0.)));
        }
        if let Some(index) = self.pane[at].keep.take() {
            let next = strip.reveal(index, 0., room.into());
            self.pane[at].strip.set_offset(point(px(-next), px(0.)));
        }
        let (offset, _) = self.pane[at].sight();
        let sight = strip.within(offset, room.into());
        self.need(at, sight.clone(), cx);
        let head = strip.group(&self.pane[at].span());
        let head = head
            .into_iter()
            .filter(|(_, column)| column.start < sight.end && column.end > sight.start)
            .map(|(span, column)| {
                // The name stays in sight as long as something of its group is.
                let left = strip.left(column.start).max(offset);
                let end = strip.left(column.end);
                let label = self.pane[at].label(span).to_owned();
                let width = px((end - left).max(0.));
                div()
                    .debug_selector(|| format!("head-{at}-{label}"))
                    .absolute()
                    .top_0()
                    .left(px(left))
                    .w(width)
                    .h(px(HEAD))
                    .pl(px(8.))
                    .pt(px(4.))
                    .overflow_hidden()
                    .whitespace_nowrap()
                    .text_size(SMALL)
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(tone.dim)
                    .child(widget::fitted(&label, SMALL, width - px(10.), window))
            })
            .collect::<Vec<_>>();
        let cell: Vec<_> = sight
            .map(|index| self.view_small(index, window, tone, cx))
            .collect();
        let scroll = self.pane[at].strip.clone();
        col()
            .size_full()
            .child(
                div()
                    .flex_1()
                    .min_h_0()
                    .w_full()
                    .child(self.view_large(room, window, tone, cx)),
            )
            .child(
                div()
                    .relative()
                    .flex_none()
                    .w_full()
                    .h(px(STRIP))
                    .border_t_1()
                    .border_color(tone.line)
                    .bg(tone.bar)
                    .child(
                        div()
                            .id("strip")
                            .debug_selector(|| "strip".into())
                            .size_full()
                            .overflow_x_scroll()
                            .track_scroll(&scroll)
                            .child(
                                div()
                                    .relative()
                                    .flex_none()
                                    .h_full()
                                    .w(px(strip.width()))
                                    .children(head)
                                    .children(cell),
                            ),
                    )
                    .child(
                        div()
                            .absolute()
                            .left_0()
                            .right_0()
                            .bottom_0()
                            .h(px(12.))
                            .child(Scrollbar::horizontal(&scroll)),
                    ),
            )
            .into_any_element()
    }

    /// One item of the strip: an icon by its name and nothing from its contents.
    fn view_small(
        &self,
        index: usize,
        window: &Window,
        tone: Tone,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let at = self.active();
        let base = col()
            .id(named_row("small", index, self.pane().listing.row(index)))
            .debug_selector(|| format!("row-{at}-{index}"))
            .absolute()
            .top(px(HEAD))
            .left(px(index as f32 * CELL))
            .w(px(CELL))
            .h(px(STRIP - HEAD - 14.))
            .items_center()
            .pt(px(4.))
            .gap(px(4.));
        let Some(item) = self.pane().listing.row(index) else {
            return base
                .child(div().size(px(40.)).rounded(px(8.)).bg(tone.hover))
                .into_any_element();
        };
        let (on, back, text, _) = self.paint(index, item, window, tone);
        let base = self.gear(base, at, item, window, tone, cx);
        base.child(
            div()
                .p(px(3.))
                .rounded(px(8.))
                .when(on, |d| d.bg(tone.text.opacity(0.1)))
                .child(picture(art(item), 42.)),
        )
        .child(match self.rename_field(item, tone) {
            Some(field) => field,
            None => div()
                .max_w(px(CELL - 6.))
                .px(px(4.))
                .rounded(px(4.))
                .when(on, |d| Self::highlight(d, at, index, back))
                .text_color(text)
                .text_size(SMALL)
                .whitespace_nowrap()
                .child(self.view_title(at, item, SMALL, px(CELL - 16.), window)),
        })
        .into_any_element()
    }

    fn view_large(&self, room: Pixels, window: &Window, tone: Tone, cx: &mut Context<Self>) -> Div {
        let hint = |text: String| {
            col()
                .size_full()
                .items_center()
                .justify_center()
                .p(px(24.))
                .text_color(tone.dim)
                .child(div().max_w_full().text_center().child(text))
        };
        let Some(Large { row: item, stage }) = &self.large else {
            return hint(match self.selection.count() {
                0 => "Select an item to see it large.".into(),
                count => format!("{} selected", widget::count(count, "item")),
            });
        };
        let wide = (room - px(64.)).max(px(80.));
        let fact = match item {
            Row::Folder { .. } => "Folder".into(),
            Row::Object {
                label,
                size,
                modified,
                ..
            } => format!("{label} · {} · {}", widget::size(*size), modified.label),
        };
        let caption = col()
            .flex_none()
            .debug_selector(|| "large-caption".into())
            .w_full()
            .items_center()
            .gap(px(2.))
            .px(px(32.))
            .py(px(10.))
            .child(
                div()
                    .max_w_full()
                    .whitespace_nowrap()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(widget::fitted(item.name(), TEXT, wide, window)),
            )
            .child(
                div()
                    .max_w_full()
                    .whitespace_nowrap()
                    .text_size(SMALL)
                    .text_color(tone.dim)
                    .child(widget::fitted(&fact, SMALL, wide, window)),
            );
        let body = match stage {
            // Placed by its edges: from a share of the height it would take its own shape and cover the caption.
            Stage::Image(image) => div()
                .relative()
                .size_full()
                .child(
                    img(image.clone())
                        .debug_selector(|| "large-image".into())
                        .absolute()
                        .inset_0()
                        .size_full()
                        .object_fit(ObjectFit::ScaleDown),
                )
                .into_any_element(),
            Stage::Text { line, cut } => {
                let text = line.clone();
                let list = uniform_list("large-text", line.len(), move |range, _, _| {
                    range
                        .filter_map(|index| text.get(index).cloned())
                        .map(|line| div().h(px(18.)).px(px(16.)).whitespace_nowrap().child(line))
                        .collect::<Vec<_>>()
                });
                col()
                    .debug_selector(|| "large-text".into())
                    .size_full()
                    .rounded(px(8.))
                    .border_1()
                    .border_color(tone.line)
                    .bg(tone.field)
                    .overflow_hidden()
                    .py(px(8.))
                    .child(list.flex_1().font_family(widget::CODE).text_size(px(12.)))
                    .when(*cut, |d| {
                        d.child(
                            div()
                                .px(px(16.))
                                .pt(px(6.))
                                .text_size(SMALL)
                                .text_color(tone.dim)
                                .child("Only the beginning is shown."),
                        )
                    })
                    .into_any_element()
            }
            Stage::Waiting | Stage::Plain { .. } => {
                let (why, look) = match stage {
                    Stage::Plain { why, look } => (why.clone(), *look),
                    _ => (None, false),
                };
                let able = !self.dead;
                let open = !item.is_folder() && item.addressable() && safe_to_open(item.name());
                let plain = matches!(stage, Stage::Plain { .. });
                let file = plain && !item.is_folder() && item.addressable();
                let act = |id: &'static str,
                           name: &'static str,
                           run: fn(&mut Self, &mut Context<Self>),
                           cx: &mut Context<Self>| {
                    button(
                        id,
                        name,
                        Weight::Plain,
                        able,
                        tone,
                        cx.listener(move |this, _, _, cx| {
                            cx.stop_propagation();
                            run(this, cx)
                        }),
                    )
                };
                col()
                    .debug_selector(|| "large-icon".into())
                    .size_full()
                    .items_center()
                    .justify_center()
                    .gap(px(12.))
                    .child(picture(art(item), 128.))
                    .children(why.map(|why| {
                        div()
                            .max_w(px(460.))
                            .text_center()
                            .text_color(tone.dim)
                            .line_clamp(4)
                            .child(why)
                    }))
                    .when(file, |d| {
                        d.child(
                            row()
                                .gap(px(8.))
                                .when(look, |d| {
                                    d.child(act("large-look", "Quick Look", Self::toggle_look, cx))
                                })
                                .when(open, |d| {
                                    d.child(act("large-open", "Open in App", Self::open_row, cx))
                                })
                                .child(act(
                                    "large-download",
                                    "Download To…",
                                    Self::choose_download,
                                    cx,
                                )),
                        )
                    })
                    .into_any_element()
            }
        };
        col()
            .size_full()
            .child(
                div()
                    .flex_1()
                    .min_h_0()
                    .w_full()
                    .px(px(24.))
                    .pt(px(20.))
                    .child(body),
            )
            .child(caption)
    }
}
