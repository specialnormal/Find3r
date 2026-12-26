//! The file list and the icon grid. Only visible rows are drawn, and only they are fetched.
use super::{
    carry,
    look::art,
    menu,
    tone::Tone,
    widget::{self, SMALL, TEXT, Weight, button, col, picture, row},
};
use crate::{
    action,
    contract::{IconSize, Location, Row, SortField, ViewMode},
    finder::{Finder, LIST_METRIC, icon_metric},
    press::{Spot, named_row},
    state::{layout::Piece, listing::Row as _, place, preset},
};
use gpui::{prelude::*, *};
use gpui_component::{input::Input, menu::ContextMenuExt, scroll::Scrollbar};
use std::{ops::Range, rc::Rc};

/// Width of an icon's cell, and of its picture.
fn cell(size: IconSize) -> (f32, f32) {
    match size {
        IconSize::Small => (92., 36.),
        IconSize::Medium => (116., 60.),
        IconSize::Large => (152., 92.),
    }
}
type Column = (SortField, &'static str, Pixels);

/// Columns that fit. The name keeps at least 180 points; Kind goes first, then Size.
fn column(room: Pixels, bucket: bool) -> Vec<Column> {
    let mut rest = vec![
        (SortField::Modified, "Date Modified", px(176.)),
        (SortField::Size, "Size", px(90.)),
        (SortField::Kind, "Kind", px(150.)),
    ];
    if bucket {
        rest.clear();
    }
    let used = |rest: &[Column]| rest.iter().fold(px(0.), |sum, column| sum + column.2);
    while !rest.is_empty() && room - used(&rest) < px(180.) {
        rest.pop();
    }
    let name = room - used(&rest);
    rest.insert(0, (SortField::Name, "Name", name));
    rest
}

impl Finder {
    pub fn view_content(
        &mut self,
        room: Pixels,
        window: &Window,
        tone: Tone,
        cx: &mut Context<Self>,
    ) -> Div {
        let at = self.active();
        let count = self.pane().listing.count();
        let root = self.location().is_none();
        let shape = self.shape();
        let gallery = shape == ViewMode::Gallery;
        self.pane[at].across = match shape {
            ViewMode::List | ViewMode::Column | ViewMode::Gallery => 1,
            ViewMode::Icon => {
                let (width, _) = cell(self.style.icon_size);
                ((f32::from(room) - 16.) / width).max(1.) as usize
            }
        };
        let split = shape == ViewMode::Column && self.place().is_some();
        if let Some(index) = self.pane[at].keep.take_if(|_| !split && !gallery) {
            self.show(at, index);
        }
        let column: Rc<[Column]> = column(room, root).into();
        let message = |text: String| {
            col()
                .debug_selector(|| "message".into())
                .size_full()
                .items_center()
                .justify_center()
                .gap(px(12.))
                .p(px(24.))
                .text_color(tone.dim)
                .child(div().max_w(px(460.)).text_center().child(text))
        };
        let body = if self.place().is_none() {
            let word = preset::word();
            let title = div()
                .text_size(px(17.))
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(tone.text)
                .child(word.welcome_title.as_str());
            col()
                .size_full()
                .items_center()
                .justify_center()
                .gap(px(12.))
                .p(px(24.))
                .text_color(tone.dim)
                .child(title)
                .child(
                    div()
                        .max_w(px(420.))
                        .text_center()
                        .child(word.welcome.as_str()),
                )
                .child(button(
                    "first-remote",
                    word.add.as_str(),
                    Weight::Main,
                    !self.dead,
                    tone,
                    cx.listener(|this, _, window, cx| this.new_remote(window, cx)),
                ))
                .into_any_element()
        } else if split {
            self.view_all_column(room, window, tone, cx)
        } else if let Some(fault) = self.pane().fault.clone() {
            message(fault)
                .child(button(
                    "retry",
                    "Try Again",
                    Weight::Plain,
                    !self.dead,
                    tone,
                    cx.listener(|this, _, _, cx| this.reload(cx)),
                ))
                .into_any_element()
        } else if count == 0 && self.pane().opening {
            message("Loading…".into()).into_any_element()
        } else if count == 0 {
            message(self.nothing(at).into()).into_any_element()
        } else if gallery {
            self.view_gallery(room, window, tone, cx)
        } else {
            let layout = self.layout(at);
            let column = column.clone();
            let list = uniform_list(
                "list",
                layout.unit(),
                cx.processor(move |this, unit: Range<usize>, window, cx| {
                    let part = |this: &Self, row, cx: &mut Context<Self>| {
                        this.view_part(row, &column, window, tone, cx)
                    };
                    this.view_unit(at, unit, tone, window, cx, part)
                }),
            );
            div()
                .size_full()
                .relative()
                .child(list.size_full().track_scroll(self.pane().scroll.clone()))
                .child(
                    div()
                        .absolute()
                        .top_0()
                        .right_0()
                        .bottom_0()
                        .w(px(12.))
                        .child(Scrollbar::vertical(&self.pane().scroll)),
                )
                .into_any_element()
        };
        let focus = self.focus.clone();
        let this = cx.entity();
        let blank = Rc::new(Spot::blank(self.pane().place.clone()));
        let (down, click, point, drop) = (blank.clone(), blank.clone(), blank.clone(), blank);
        let context = if self.busy() {
            action::BUSY
        } else {
            action::CONTENT
        };
        let area = div()
            .id("content")
            .flex_1()
            .min_h_0()
            .w_full()
            .bg(tone.content)
            .key_context(context)
            .track_focus(&self.focus)
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(move |this, _, window, _| {
                    window.focus(&this.focus);
                    // Each column has its own empty part.
                    if !split {
                        this.press.start(Spot::clone(&down));
                    }
                }),
            )
            // Rows stop their clicks.
            .debug_selector(|| "content".into())
            .on_click(cx.listener(move |this, _, _, cx| {
                if !split {
                    this.click_blank(&click, cx)
                }
            }))
            .on_mouse_down(
                MouseButton::Right,
                cx.listener(move |this, _, _, cx| {
                    if !split {
                        this.point_blank(&point, cx)
                    }
                }),
            )
            .on_key_down(cx.listener(Self::key))
            // Each column takes its own.
            .can_drop(move |value, _, _| !split && value.is::<ExternalPaths>())
            .drag_over::<ExternalPaths>(move |style, _, _, _| {
                style.border_2().border_color(tone.accent)
            })
            .on_drop(cx.listener(move |this, path: &ExternalPaths, _, cx| {
                if !this.busy() && !this.dead {
                    let target = drop.place.as_ref().and_then(Location::of);
                    this.upload_into(target, (this.outside.dropped)(path), cx)
                }
            }))
            .child(body)
            .context_menu(move |menu, window, cx| {
                // Asked now, because the click that opens the menu may first have moved the selection.
                let list = this.read(cx).context_menu();
                menu::fill(menu, &list, &focus, window, cx)
            });
        col()
            .flex_1()
            .min_h_0()
            .w_full()
            .bg(tone.content)
            .when(shape == ViewMode::List && count > 0, |d| {
                d.child(self.view_head(&column, tone, cx))
            })
            .child(area)
    }

    /// Why there are no rows although nothing went wrong.
    pub(super) fn nothing(&self, at: usize) -> &'static str {
        if self.searching() {
            return if self.pane[at].empty() {
                "No path here or in a subfolder starts with this text. Upper and lower case must match."
            } else {
                "Loading…"
            };
        }
        if at == self.active() && !self.search.filter().is_empty() {
            return "No names match the filter.";
        }
        "This folder is empty."
    }

    /// Draws some units of a pane. A line taller than a unit hangs from the unit it starts at, or from the first
    /// one in sight, so nothing has to be stored for each of 250,000 rows.
    pub(super) fn view_unit(
        &mut self,
        at: usize,
        unit: Range<usize>,
        tone: Tone,
        window: &Window,
        cx: &mut Context<Self>,
        part: impl Fn(&Self, Range<usize>, &mut Context<Self>) -> AnyElement,
    ) -> Vec<Div> {
        let layout = self.layout(at);
        let height = layout.unit_height();
        let blank = || div().relative().w_full().h(px(height));
        // The list measures its first unit on every draw. That is no reason to fetch the first rows.
        if unit == (0..1) && layout.unit() > 1 {
            return vec![blank()];
        }
        self.need(at, layout.within(unit.clone()), cx);
        let mut piece = layout.piece(unit.clone()).into_iter().peekable();
        unit.map(|unit| {
            let mut slot = blank();
            while let Some((start, piece)) = piece.next_if(|(start, _)| *start <= unit) {
                let part = match piece {
                    Piece::Head { span } => self.view_group(at, span, window, tone),
                    Piece::Line { row } => part(self, row, cx),
                };
                let above = (unit - start) as f32 * height;
                slot = slot.child(
                    div()
                        .absolute()
                        .left_0()
                        .top(px(-above))
                        .w_full()
                        .child(part),
                );
            }
            slot
        })
        .collect()
    }
    /// The name of a group above its rows. It is not a row: a click on it is a click on empty space.
    fn view_group(&self, at: usize, span: usize, window: &Window, tone: Tone) -> AnyElement {
        let label = self.pane[at].label(span).to_owned();
        let (height, edge) = match self.shape() {
            ViewMode::Icon => (icon_metric(self.style.icon_size).head, 16.),
            ViewMode::Column => (LIST_METRIC.head, 12.),
            ViewMode::List | ViewMode::Gallery => (LIST_METRIC.head, 16.),
        };
        let name = widget::fitted(&label, SMALL, px(self.width(at) - 40.), window);
        row()
            .debug_selector(|| format!("head-{at}-{label}"))
            .h(px(height))
            .w_full()
            .px(px(edge))
            .bg(tone.bar)
            .border_b_1()
            .border_color(tone.line)
            .whitespace_nowrap()
            .text_size(SMALL)
            .text_color(tone.dim)
            .child(
                div()
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(tone.text.opacity(0.8))
                    .child(name),
            )
            .into_any_element()
    }
    fn view_part(
        &self,
        index: Range<usize>,
        column: &Rc<[Column]>,
        window: &Window,
        tone: Tone,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        if self.shape() != ViewMode::Icon {
            return self.view_line(index.start, column, window, tone, cx);
        }
        row()
            .h(px(icon_metric(self.style.icon_size).line))
            .px(px(8.))
            .items_start()
            .children(index.map(|index| self.view_cell(index, window, tone, cx)))
            .into_any_element()
    }

    /// What every row does, in whichever view: it is chosen, opened, dragged, and takes rows if it is a folder.
    pub(super) fn gear(
        &self,
        element: Stateful<Div>,
        at: usize,
        item: &Row,
        window: &Window,
        tone: Tone,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let spot = Rc::new(Spot::row(self.pane[at].place.clone(), item.key()));
        let (down, click, point) = (spot.clone(), spot.clone(), spot.clone());
        let renamed = matches!(&self.rename, Some(rename) if rename.key == item.key());
        let bucket = self.pane[at].location().is_some();
        let place = self.pane[at]
            .place
            .as_ref()
            .filter(|_| item.is_folder() && item.addressable());
        let place = place.map(|place| place.inside(item.key()));
        let lands = matches!(&place, Some(place) if self.lands(place, window, cx));
        element
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(move |this, _, _, _| this.press.start(Spot::clone(&down))),
            )
            .on_click(cx.listener(move |this, event: &ClickEvent, _, cx| {
                cx.stop_propagation();
                this.click(&click, event, cx)
            }))
            .on_mouse_down(
                MouseButton::Right,
                cx.listener(move |this, _, _, cx| this.pointed = this.point(&point, cx)),
            )
            .when(bucket && item.addressable() && !renamed, |d| {
                carry::source(d, spot, cx)
            })
            .when_some(place, |d, place| carry::target(d, place, Some(at), cx))
            .when(lands, |d| d.bg(tone.accent.opacity(0.28)))
    }
    /// A row's name as it is drawn, cut to its room.
    pub(super) fn view_title(
        &self,
        at: usize,
        item: &Row,
        size: Pixels,
        room: Pixels,
        window: &Window,
    ) -> Div {
        let name = item.name();
        div()
            .debug_selector(|| format!("name-{at}-{name}"))
            .child(widget::fitted(name, size, room, window))
    }

    fn key(&mut self, event: &KeyDownEvent, _: &mut Window, cx: &mut Context<Self>) {
        let key = &event.keystroke;
        let held = key.modifiers;
        if self.busy() || held.platform || held.control || held.alt || held.function {
            return;
        }
        let Some(text) = key.key_char.as_deref() else {
            return;
        };
        if text.chars().any(char::is_control) {
            return;
        }
        if self.look.is_some() && text != " " {
            if key.key == "p" && self.play(cx) {
                cx.stop_propagation();
            }
            return;
        }
        if !self.typed(text, cx) {
            self.toggle_look(cx);
        }
        cx.stop_propagation();
    }

    /// Selection and focus colors for a row: background, text, second text.
    pub(super) fn paint(
        &self,
        index: usize,
        row: &Row,
        window: &Window,
        tone: Tone,
    ) -> (bool, Hsla, Hsla, Hsla) {
        let on = self.selection.has(&self.pane().listing, index, row.key());
        let lit = window.is_window_active() && self.focus.is_focused(window);
        let faint = if row.addressable() {
            tone.text
        } else {
            tone.dim
        };
        match (on, lit) {
            (true, true) => (
                true,
                tone.accent,
                tone.on_accent,
                tone.on_accent.opacity(0.85),
            ),
            (true, false) => (true, tone.idle, tone.text, tone.dim),
            (false, _) => (false, transparent_black(), faint, tone.dim),
        }
    }

    /// What shows a row as selected. The parity check believes in a selection only where it finds this.
    pub(super) fn highlight<E: Styled + InteractiveElement>(
        element: E,
        at: usize,
        index: usize,
        color: Hsla,
    ) -> E {
        element
            .bg(color)
            .debug_selector(|| format!("on-{at}-{index}"))
    }

    pub(super) fn rename_field(&self, row: &Row, tone: Tone) -> Option<Div> {
        let rename = self
            .rename
            .as_ref()
            .filter(|rename| rename.key == row.key())?;
        Some(
            div()
                .debug_selector(|| "field-Rename".into())
                .w_full()
                .rounded(px(4.))
                .bg(tone.field)
                .text_color(tone.text)
                .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                .child(
                    Input::new(&rename.input)
                        .h(px(20.))
                        .text_size(TEXT)
                        .px(px(3.)),
                ),
        )
    }

    fn view_line(
        &self,
        index: usize,
        column: &[Column],
        window: &Window,
        tone: Tone,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let at = self.active();
        let stripe = index % 2 == 1;
        let base = row()
            .id(named_row("row", index, self.pane().listing.row(index)))
            .debug_selector(|| format!("row-{at}-{index}"))
            .h(px(LIST_METRIC.line))
            .w_full()
            .when(stripe, |d| d.bg(tone.stripe));
        let Some(item) = self.pane().listing.row(index) else {
            // Its place is known, its content is on the way.
            return base
                .child(
                    div()
                        .ml(px(40.))
                        .w(px(150. + (index * 37 % 90) as f32))
                        .h(px(8.))
                        .rounded_full()
                        .bg(tone.hover),
                )
                .into_any_element();
        };
        let (on, back, text, dim) = self.paint(index, item, window, tone);
        let cell = |at: usize| {
            div()
                .w(column[at].2)
                .flex_none()
                .px(px(8.))
                .text_color(dim)
                .whitespace_nowrap()
                .overflow_hidden()
        };
        let name = column[0].2;
        // What a search found may lie anywhere below the folder it began in.
        let folder = self.place().filter(|_| self.searching()).and_then(|place| {
            let folder = place::parent(item.key()).strip_prefix(place.prefix.as_str())?;
            (!folder.is_empty()).then(|| place::decode(folder.trim_end_matches('/')))
        });
        let room = name - px(50.);
        let room = if folder.is_some() { room * 0.6 } else { room };
        let base = base.relative().when(on, |d| {
            d.child(Self::highlight(div().absolute().inset_0(), at, index, back))
        });
        self.gear(base, at, item, window, tone, cx)
            .child(
                row()
                    .w(name)
                    .flex_none()
                    .pl(px(16.))
                    .pr(px(8.))
                    .gap(px(6.))
                    .text_color(text)
                    .child(picture(art(item), 18.))
                    .child(match self.rename_field(item, tone) {
                        Some(field) => field,
                        None => row()
                            .flex_1()
                            .min_w_0()
                            .gap(px(8.))
                            .whitespace_nowrap()
                            .child(self.view_title(at, item, TEXT, room, window))
                            .children(folder.map(|folder| {
                                let room = name - px(58.) - room;
                                div()
                                    .text_size(SMALL)
                                    .text_color(dim)
                                    .child(widget::fitted(&folder, SMALL, room, window))
                            })),
                    }),
            )
            .children(
                column
                    .iter()
                    .enumerate()
                    .skip(1)
                    .map(|(at, (field, _, width))| match (field, item) {
                        (SortField::Modified, Row::Object { modified, .. }) => {
                            cell(at).child(modified.label.clone())
                        }
                        (SortField::Size, Row::Object { size, .. }) => {
                            cell(at).text_right().child(widget::size(*size))
                        }
                        (SortField::Size, _) => cell(at).text_right().child("--"),
                        (SortField::Kind, Row::Object { label, .. }) => {
                            cell(at).child(widget::fitted(label, TEXT, *width - px(18.), window))
                        }
                        (SortField::Kind, _) => cell(at).child("Folder"),
                        _ => cell(at).child("--"),
                    }),
            )
            .into_any_element()
    }

    fn view_cell(
        &self,
        index: usize,
        window: &Window,
        tone: Tone,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let at = self.active();
        let (width, art_size) = cell(self.style.icon_size);
        let base = col()
            .id(named_row("cell", index, self.pane().listing.row(index)))
            .debug_selector(|| format!("row-{at}-{index}"))
            .w(px(width))
            .h(px(icon_metric(self.style.icon_size).line))
            .flex_none()
            .items_center()
            .pt(px(8.))
            .gap(px(4.));
        let Some(item) = self.pane().listing.row(index) else {
            return base
                .child(div().size(px(art_size)).rounded(px(10.)).bg(tone.hover))
                .into_any_element();
        };
        let (on, back, text, _) = self.paint(index, item, window, tone);
        let base = base.rounded(px(8.));
        let base = self.gear(base, at, item, window, tone, cx);
        base.child(
            div()
                .p(px(4.))
                .rounded(px(8.))
                .when(on, |d| d.bg(tone.text.opacity(0.1)))
                .child(picture(art(item), art_size)),
        )
        .child(match self.rename_field(item, tone) {
            Some(field) => field,
            None => div()
                .max_w(px(width - 8.))
                .px(px(5.))
                .rounded(px(4.))
                .when(on, |d| Self::highlight(d, at, index, back))
                .text_color(text)
                .text_size(px(12.))
                .whitespace_nowrap()
                .child(self.view_title(at, item, px(12.), px(width - 22.), window)),
        })
        .children(match item {
            Row::Object { size, name, .. } if self.style.item_info => Some(
                div()
                    .debug_selector(|| format!("fact-{at}-{name}"))
                    .text_size(SMALL)
                    .text_color(tone.dim)
                    .child(widget::size(*size)),
            ),
            _ => None,
        })
        .into_any_element()
    }
}

#[cfg(test)]
mod test {
    use super::column;
    use gpui::px;

    #[test]
    fn a_narrow_window_gives_up_kind_then_size_and_never_the_name() {
        let title = |room: f32| -> Vec<&str> {
            column(px(room), false)
                .iter()
                .map(|column| column.1)
                .collect()
        };
        assert_eq!(title(900.), ["Name", "Date Modified", "Size", "Kind"]);
        assert_eq!(title(500.), ["Name", "Date Modified", "Size"]);
        assert_eq!(title(300.), ["Name"]);
        assert_eq!(column(px(900.), true).len(), 1);
    }
}
