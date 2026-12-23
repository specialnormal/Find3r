//! Folders side by side, each with the way to the next one marked, and the chosen file's details at the end.
use super::{
    look::art,
    tone::Tone,
    widget::{self, SMALL, TEXT, Weight, button, col, icon, picture, row},
};
use crate::{
    contract::{ListingPhase, Row},
    finder::{Finder, LIST_METRIC},
    state::{column, listing::Row as _, text},
};
use gpui::{prelude::*, *};
use gpui_component::scroll::Scrollbar;
use std::ops::Range;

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
            .map(|at| self.view_column(at, tone, cx).into_any_element())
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

    fn view_column(&mut self, at: usize, tone: Tone, cx: &mut Context<Self>) -> Stateful<Div> {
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
                    this.view_name(at, range, window, tone, cx)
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
            .id(("edge", at))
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
        col()
            .id(("pane", at))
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
            // Rows stop their clicks, so this one landed on empty space.
            .on_click(cx.listener(move |this, _, _, cx| this.click_blank(at, cx)))
            .on_mouse_down(
                MouseButton::Right,
                cx.listener(move |this, _, _, cx| this.enter(at, cx)),
            )
            .can_drop(|value, _, _| value.is::<ExternalPaths>())
            .drag_over::<ExternalPaths>(move |style, _, _, _| style.bg(tone.accent.opacity(0.12)))
            .on_drop(cx.listener(move |this, path: &ExternalPaths, _, cx| {
                if !this.busy() && !this.dead {
                    this.upload_into(at, path.paths().to_vec(), cx)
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
            None if at == self.active() && !self.arrangement.filter.is_empty() => {
                ("No names match the filter.".into(), false)
            }
            None if pane.location().is_none() => ("No buckets".into(), false),
            None => ("This folder is empty.".into(), false),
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
        button(
            ("retry", at),
            "Try Again",
            Weight::Plain,
            !self.dead,
            tone,
            cx.listener(move |this, _, _, cx| {
                cx.stop_propagation();
                this.retry(at, cx)
            }),
        )
    }

    /// Below the rows, while there are more of them than the column shows.
    fn view_foot(&self, at: usize, tone: Tone, cx: &mut Context<Self>) -> Option<Div> {
        let pane = &self.pane[at];
        let meta = pane.meta.as_ref().filter(|_| pane.listing.count() > 0)?;
        let loaded = widget::number(meta.loaded_count);
        let text = match meta.phase {
            ListingPhase::Complete | ListingPhase::Idle => return None,
            ListingPhase::Loading => format!("{loaded} so far, loading…"),
            ListingPhase::Paused | ListingPhase::Full => format!("The first {loaded}. More exist."),
            ListingPhase::Crowded => {
                format!("The first {loaded}. Close other folders to load more.")
            }
            ListingPhase::Failed => format!(
                "{loaded}, then loading failed. {}",
                meta.failure.as_ref().map(text::typed).unwrap_or_default()
            ),
        };
        let more = (meta.phase == ListingPhase::Paused).then(|| {
            button(
                ("load", at),
                "Load More",
                Weight::Plain,
                !self.dead,
                tone,
                cx.listener(move |this, _, _, cx| {
                    cx.stop_propagation();
                    this.more(at, cx)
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

    fn view_name(
        &mut self,
        at: usize,
        range: Range<usize>,
        window: &Window,
        tone: Tone,
        cx: &mut Context<Self>,
    ) -> Vec<AnyElement> {
        // The list measures its first row on every draw. That is no reason to fetch the first page.
        if range == (0..1) && self.pane[at].listing.count() > 1 {
            return vec![div().w_full().h(px(LIST_METRIC.line)).into_any_element()];
        }
        self.need(at, range.clone(), cx);
        let door = self.door(at);
        range
            .map(|index| self.view_entry(at, index, door.as_deref(), window, tone, cx))
            .collect()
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
            .id(("entry", index))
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
        base.child(
            row()
                .size_full()
                .px(px(7.))
                .gap(px(6.))
                .rounded(px(5.))
                .bg(back)
                .text_color(text)
                .child(match self.pane[at].location() {
                    Some(_) => picture(art(item), 18.).into_any_element(),
                    None => {
                        let color = match mark {
                            Mark::None => tone.accent,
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
                        .child(widget::fitted(item.name(), TEXT, room, window)),
                })
                .when(item.is_folder(), |d| {
                    d.child(icon("chevron-right", 10., text.opacity(0.6)))
                }),
        )
        .on_click(cx.listener(move |this, event: &ClickEvent, _, cx| {
            cx.stop_propagation();
            this.click(at, index, event, cx)
        }))
        .on_mouse_down(
            MouseButton::Right,
            cx.listener(move |this, _, _, cx| this.point(at, index, cx)),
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
