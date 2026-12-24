//! Folders side by side, each with the way to the next one marked, and the chosen file's details at the end.
use super::{
    carry,
    look::art,
    panel::copied,
    tone::Tone,
    widget::{self, SMALL, TEXT, Weight, button, col, icon, picture, row},
};
use crate::{
    carry::Load,
    contract::{ListingPhase, Location, Row},
    finder::{Finder, LIST_METRIC},
    press::{Spot, named_by, named_row},
    state::{column, listing::Row as _, text},
};
use gpui::{prelude::*, *};
use gpui_component::scroll::Scrollbar;
use std::{ops::Range, rc::Rc};

/// The details after the last column.
const SUMMARY: f32 = 260.;
/// How far from a column's edge the pointer still takes hold of it.
const GRIP: Pixels = px(7.);

/// The edge of a column while it is dragged.
struct Edge(usize);
/// Nothing follows the pointer. The column itself moves.
struct Ghost;
impl Render for Ghost {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        div()
    }
}

/// One direction for each scroll container, or a slanted gesture would move both.
fn one_way<E: Styled>(mut element: E) -> E {
    element.style().restrict_scroll_to_axis = Some(true);
    element
}

/// What a row stands for.
#[derive(Clone, Copy, PartialEq)]
enum Mark {
    None,
    /// Selected, in the column with the keyboard.
    Chosen,
    /// Leads to the next column.
    Trail,
}

impl Finder {
    pub fn view_all_column(
        &mut self,
        room: Pixels,
        window: &Window,
        tone: Tone,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let summary = self.summary().cloned();
        let mut width: Vec<_> = (0..self.pane.len()).map(|at| self.width(at)).collect();
        width.extend(summary.iter().map(|_| SUMMARY));
        // A narrower window must not hide the column with the keyboard.
        let resized = std::mem::replace(&mut self.room, room) != room;
        if std::mem::take(&mut self.follow) || resized {
            let now = -f32::from(self.side.offset().x);
            let next = column::sideways(&width, self.active(), now, room.into());
            self.side.set_offset(point(px(-next), px(0.)));
        }
        let pane: Vec<_> = (0..self.pane.len())
            .map(|at| self.view_column(at, window, tone, cx).into_any_element())
            .collect();
        let strip = div()
            .id("columns")
            .flex()
            .size_full()
            .overflow_x_scroll()
            .track_scroll(&self.side)
            .children(pane)
            .children(summary.map(|item| self.view_summary(&item, window, tone, cx)));
        div()
            .size_full()
            .relative()
            .child(one_way(strip))
            .child(
                div()
                    .absolute()
                    .left_0()
                    .right_0()
                    .bottom_0()
                    .h(px(12.))
                    .child(Scrollbar::horizontal(&self.side)),
            )
            .into_any_element()
    }

    fn view_column(
        &mut self,
        at: usize,
        window: &Window,
        tone: Tone,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let width = px(self.width(at));
        let serial = self.pane[at].serial;
        let count = self.pane[at].listing.count();
        if let Some(index) = self.pane[at].keep.take() {
            self.show(at, index);
        }
        let pane = &self.pane[at];
        let scroll = pane.scroll.clone();
        let body = if count > 0 {
            let list = uniform_list(
                ("column", serial),
                self.layout(at).unit(),
                cx.processor(move |this, range: Range<usize>, window, cx| {
                    let door = this.door(at);
                    let part = |this: &Self, row: Range<usize>, cx: &mut Context<Self>| {
                        this.view_entry(at, row.start, door.as_deref(), window, tone, cx)
                    };
                    this.view_unit(at, range, tone, window, cx, part)
                }),
            );
            div()
                .size_full()
                .relative()
                .child(one_way(list.size_full().track_scroll(scroll.clone())))
                .child(
                    div()
                        .absolute()
                        .top_0()
                        .right_0()
                        .bottom_0()
                        .w(px(12.))
                        .child(Scrollbar::vertical(&scroll)),
                )
                .into_any_element()
        } else {
            self.view_blank(at, tone, cx).into_any_element()
        };
        let edge = div()
            .id("edge")
            .debug_selector(|| format!("edge-{at}"))
            .absolute()
            .top_0()
            .bottom_0()
            .right(px(0.))
            .w(GRIP)
            .cursor_col_resize()
            // Otherwise the press would also be a click on the column.
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .on_click(|_, _, cx| cx.stop_propagation())
            .on_drag(Edge(at), |_, _, _, cx| cx.new(|_| Ghost));
        let blank = Rc::new(Spot::blank(self.pane[at].place.clone()));
        let (down, click, point, drop) = (blank.clone(), blank.clone(), blank.clone(), blank);
        // Rows on their way take a column as a whole only in its empty part and between folders.
        let place = self.pane[at]
            .place
            .clone()
            .filter(|place| place.bucket.is_some());
        let lands = matches!(&place, Some(place) if self.lands(place, window, cx));
        col()
            .id(named_by("pane", self.pane[at].place.as_ref()))
            .debug_selector(|| format!("pane-{at}"))
            .relative()
            .flex_none()
            .w(width)
            .h_full()
            .border_r_1()
            .border_color(tone.line)
            .on_drag_move(
                cx.listener(move |this, event: &DragMoveEvent<Edge>, _, cx| {
                    if event.drag(cx).0 == at {
                        let width = event.event.position.x - event.bounds.left();
                        this.widen(at, width.into(), cx);
                    }
                }),
            )
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(move |this, _, _, _| this.press.start(Spot::clone(&down))),
            )
            // Rows stop their clicks.
            .on_click(cx.listener(move |this, _, _, cx| this.click_blank(&click, cx)))
            .on_mouse_down(
                MouseButton::Right,
                cx.listener(move |this, _, _, cx| this.point_blank(&point, cx)),
            )
            .when_some(place, |d, place| carry::target(d, place, None, cx))
            .when(lands, |d| d.bg(tone.accent.opacity(0.12)))
            .can_drop(|value, _, _| value.is::<ExternalPaths>() || value.is::<Load>())
            .drag_over::<ExternalPaths>(move |style, _, _, _| style.bg(tone.accent.opacity(0.12)))
            .on_drop(cx.listener(move |this, path: &ExternalPaths, _, cx| {
                if !this.busy() && !this.dead {
                    let target = drop.place.as_ref().and_then(Location::of);
                    this.upload_into(target, (this.outside.dropped)(path), cx)
                }
            }))
            .child(div().flex_1().min_h_0().w_full().child(body))
            .children(self.view_foot(at, tone, cx))
            .child(edge)
    }

    /// Instead of rows.
    fn view_blank(&self, at: usize, tone: Tone, cx: &mut Context<Self>) -> Div {
        let pane = &self.pane[at];
        let failure = pane.meta.as_ref().and_then(|meta| {
            let failed = meta.phase == ListingPhase::Failed;
            failed.then(|| meta.failure.as_ref().map(text::typed).unwrap_or_default())
        });
        let fault = pane.fault.clone().or(failure);
        let opening = pane.opening || matches!(&pane.meta, Some(meta) if !meta.complete);
        let (text, again) = match fault {
            Some(fault) => (fault, true),
            None if opening => {
                let slow = pane.slow || pane.meta.is_some() || pane.location().is_none();
                (if slow { "Loading…" } else { "" }.into(), false)
            }
            None if pane.asleep() => ("Click to load this folder again.".into(), false),
            None if pane.location().is_none() && self.search.filter().is_empty() => {
                ("No buckets".into(), false)
            }
            None => (self.nothing(at).into(), false),
        };
        col()
            .size_full()
            .items_center()
            .justify_center()
            .gap(px(12.))
            .p(px(14.))
            .text_color(tone.dim)
            .child(div().max_w_full().text_center().line_clamp(8).child(text))
            .when(again, |d| d.child(self.view_retry(at, tone, cx)))
    }
    fn view_retry(&self, at: usize, tone: Tone, cx: &mut Context<Self>) -> Stateful<Div> {
        let place = self.pane[at].place.clone();
        button(
            ("retry", at),
            "Try Again",
            Weight::Plain,
            !self.dead,
            tone,
            cx.listener(move |this, _, _, cx| {
                cx.stop_propagation();
                if let Some(at) = this.pane_at(place.as_ref()) {
                    this.retry(at, cx)
                }
            }),
        )
    }

    /// Below the rows, while there are more of them than the column shows.
    fn view_foot(&self, at: usize, tone: Tone, cx: &mut Context<Self>) -> Option<Div> {
        let pane = &self.pane[at];
        let meta = pane.meta.as_ref().filter(|_| pane.listing.count() > 0)?;
        let loaded = widget::number(meta.loaded_count);
        let later = self.later(at);
        let text = match (copied(meta), meta.phase) {
            (Some(copy), _) => format!("{loaded}, {copy}"),
            (None, ListingPhase::Complete) => return None,
            (None, ListingPhase::Idle) => format!("{loaded} so far.{later}"),
            (None, ListingPhase::Loading) => format!("{loaded} so far, loading…{later}"),
            (None, ListingPhase::Paused) => format!("The first {loaded}. More exist."),
            (None, ListingPhase::Full) => {
                format!(
                    "The first {loaded}, the most Find3r lists. Search by prefix to find the rest."
                )
            }
            (None, ListingPhase::Crowded) => {
                format!("The first {loaded}. Close other folders to load more.")
            }
            (None, ListingPhase::Failed) => format!(
                "{loaded}, then loading failed. {}",
                meta.failure.as_ref().map(text::typed).unwrap_or_default()
            ),
        };
        let place = pane.place.clone();
        let more = (meta.phase == ListingPhase::Paused).then(|| {
            button(
                ("load", at),
                "Load More",
                Weight::Plain,
                !self.dead,
                tone,
                cx.listener(move |this, _, _, cx| {
                    cx.stop_propagation();
                    if let Some(at) = this.pane_at(place.as_ref()) {
                        this.more(at, cx)
                    }
                }),
            )
        });
        let again = (meta.phase == ListingPhase::Failed).then(|| self.view_retry(at, tone, cx));
        Some(
            col()
                .flex_none()
                .items_center()
                .gap(px(6.))
                .p(px(8.))
                .border_t_1()
                .border_color(tone.line)
                .bg(tone.bar)
                .text_size(SMALL)
                .text_color(tone.dim)
                .child(div().max_w_full().text_center().line_clamp(4).child(text))
                .children(more.or(again)),
        )
    }

    fn view_entry(
        &self,
        at: usize,
        index: usize,
        door: Option<&str>,
        window: &Window,
        tone: Tone,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let base = row()
            .id(named_row("entry", index, self.pane[at].listing.row(index)))
            .debug_selector(|| format!("row-{at}-{index}"))
            .h(px(LIST_METRIC.line))
            .w_full()
            .px(px(5.));
        let Some(item) = self.pane[at].listing.row(index) else {
            return base
                .child(
                    div()
                        .ml(px(28.))
                        .w(px(60. + (index * 37 % 60) as f32))
                        .h(px(8.))
                        .rounded_full()
                        .bg(tone.hover),
                )
                .into_any_element();
        };
        let active = at == self.active();
        let chosen = active
            && self
                .selection
                .has(&self.pane[at].listing, index, item.key());
        let mark = match chosen {
            true => Mark::Chosen,
            false if door == Some(item.key()) => Mark::Trail,
            false => Mark::None,
        };
        let lit = window.is_window_active() && self.focus.is_focused(window);
        let plain = if item.addressable() {
            tone.text
        } else {
            tone.dim
        };
        let (back, text) = match mark {
            Mark::Chosen if lit => (tone.accent, tone.on_accent),
            Mark::Chosen => (tone.idle, tone.text),
            Mark::Trail => (tone.trail, plain),
            Mark::None => (transparent_black(), plain),
        };
        // Beside the name: the edges, the picture, and a folder's arrow.
        let room = px(self.width(at) - if item.is_folder() { 68. } else { 52. });
        self.gear(base, at, item, window, tone, cx)
            .child(
                row()
                    .size_full()
                    .px(px(7.))
                    .gap(px(6.))
                    .rounded(px(5.))
                    .map(|d| match mark {
                        Mark::Chosen => Self::highlight(d, at, index, back),
                        Mark::Trail | Mark::None => d.bg(back),
                    })
                    .text_color(text)
                    .child(match self.pane[at].location() {
                        Some(_) => picture(art(item), 18.).into_any_element(),
                        None => {
                            let color = match mark {
                                Mark::None => tone.glyph,
                                Mark::Chosen | Mark::Trail => text,
                            };
                            icon("bucket", 15., color).into_any_element()
                        }
                    })
                    .child(match self.rename_field(item, tone).filter(|_| active) {
                        Some(field) => field,
                        None => div()
                            .flex_1()
                            .min_w_0()
                            .whitespace_nowrap()
                            .child(self.view_title(at, item, TEXT, room, window)),
                    })
                    .when(item.is_folder(), |d| {
                        d.child(icon("chevron-right", 10., text.opacity(0.6)))
                    }),
            )
            .into_any_element()
    }

    /// The selected file, after the last column.
    fn view_summary(
        &self,
        item: &Row,
        window: &Window,
        tone: Tone,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let room = px(SUMMARY - 32.);
        let fact = match item {
            Row::Object {
                label,
                size,
                modified,
                ..
            } => vec![
                format!("{label} — {}", widget::size(*size)),
                modified.label.clone(),
            ],
            Row::Folder { .. } => Vec::new(),
        };
        col()
            .id("summary")
            .debug_selector(|| "summary".into())
            .flex_none()
            .w(px(SUMMARY))
            .h_full()
            .overflow_y_scroll()
            .items_center()
            .gap(px(8.))
            .px(px(16.))
            .py(px(28.))
            .child(picture(art(item), 112.))
            .child(
                div()
                    .w_full()
                    .pt(px(6.))
                    .text_center()
                    .font_weight(FontWeight::SEMIBOLD)
                    .line_clamp(4)
                    .debug_selector(|| format!("summary-{}", item.name()))
                    .child(widget::fitted(item.name(), TEXT, room * 3., window)),
            )
            .children(fact.into_iter().map(|text| {
                div()
                    .max_w_full()
                    .text_center()
                    .text_size(SMALL)
                    .text_color(tone.dim)
                    .child(text)
            }))
            .child(
                button(
                    "summary-look",
                    "Quick Look",
                    Weight::Plain,
                    !self.dead,
                    tone,
                    cx.listener(|this, _, _, cx| this.toggle_look(cx)),
                )
                .mt(px(8.)),
            )
    }
}
