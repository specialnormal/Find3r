//! The file list and the icon grid. Only visible rows are drawn, and only they are fetched.
use super::{
    look::art,
    tone::Tone,
    widget::{self, SMALL, TEXT, Weight, button, col, picture, row},
};
use crate::{
    action,
    contract::{Row, SortField},
    finder::{Finder, ICON_METRIC, LIST_METRIC, Mode},
    state::{layout::Piece, listing::Row as _},
};
use gpui::{prelude::*, *};
use gpui_component::{input::Input, menu::ContextMenuExt, scroll::Scrollbar};
use std::{ops::Range, rc::Rc};

const CELL: f32 = 116.;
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
        self.pane[at].across = match self.mode {
            Mode::List | Mode::Column => 1,
            Mode::Icon => ((f32::from(room) - 16.) / CELL).max(1.) as usize,
        };
        let split = self.mode == Mode::Column && self.place().is_some();
        if let Some(index) = self.pane[at].keep.take_if(|_| !split) {
            self.show(at, index);
        }
        let column: Rc<[Column]> = column(room, root).into();
        let message = |text: String| {
            col()
                .size_full()
                .items_center()
                .justify_center()
                .gap(px(12.))
                .p(px(24.))
                .text_color(tone.dim)
                .child(div().max_w(px(460.)).text_center().child(text))
        };
        let body = if self.place().is_none() {
            message("Add a remote to see its buckets.".into())
                .child(button(
                    "first-remote",
                    "Add Remote…",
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
            message(if self.arrangement.filter.is_empty() {
                "This folder is empty.".into()
            } else {
                "No names match the filter.".into()
            })
            .into_any_element()
        } else {
            let layout = self.layout(at);
            let column = column.clone();
            let list = uniform_list(
                "list",
                layout.unit(),
                cx.processor(move |this, unit: Range<usize>, window, cx| {
                    this.view_unit(at, unit, &column, window, tone, cx)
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
                cx.listener(|this, _, window, _| window.focus(&this.focus)),
            )
            // Rows stop their clicks, so this one landed on empty space.
            .on_click(cx.listener(move |this, _, _, cx| {
                if !split {
                    this.select(cx, |selection, _| selection.clear());
                }
            }))
            .on_key_down(cx.listener(Self::key))
            // Each column takes its own.
            .can_drop(move |value, _, _| !split && value.is::<ExternalPaths>())
            .drag_over::<ExternalPaths>(move |style, _, _, _| {
                style.border_2().border_color(tone.accent)
            })
            .on_drop(cx.listener(|this, path: &ExternalPaths, _, cx| {
                if !this.busy() && !this.dead {
                    this.upload(path.paths().to_vec(), cx)
                }
            }))
            .child(body)
            .context_menu(move |menu, _, cx| {
                // Asked now, because the click that opens the menu may first have moved the selection.
                let this = this.read(cx);
                let root = this.location().is_none();
                let one = this.selection.only().is_some();
                let some = !this.selection.is_empty();
                let clip = this.clip.as_ref().map(|clip| clip.count);
                let menu = menu.action_context(focus.clone()).min_w(px(190.));
                let menu = if some {
                    menu.menu_with_disabled("Open", Box::new(action::Open), !one)
                        .menu_with_disabled("Quick Look", Box::new(action::QuickLook), !one || root)
                        .menu("Get Info", Box::new(action::Info))
                        .separator()
                        .menu_with_disabled("Rename", Box::new(action::Rename), !one || root)
                        .menu_with_disabled("Copy", Box::new(action::Copy), root)
                        .menu_with_disabled("Download To…", Box::new(action::Download), root)
                        .separator()
                        .menu_with_disabled("Delete…", Box::new(action::Delete), root)
                } else {
                    menu.menu_with_disabled("New Folder", Box::new(action::NewFolder), root)
                        .menu_with_disabled("Upload…", Box::new(action::Upload), root)
                        .separator()
                        .menu("Get Info", Box::new(action::Info))
                        .menu("Reload", Box::new(action::Reload))
                };
                match clip {
                    Some(count) if !root => menu
                        .separator()
                        .menu(
                            format!("Paste {}", widget::count(count, "Item")),
                            Box::new(action::Paste),
                        )
                        .menu(
                            format!("Move {} Here", widget::count(count, "Item")),
                            Box::new(action::MoveHere),
                        ),
                    _ => menu,
                }
            });
        let _ = window;
        col()
            .flex_1()
            .min_h_0()
            .w_full()
            .bg(tone.content)
            .when(self.mode == Mode::List && count > 0, |d| {
                d.child(self.view_head(&column, tone, cx))
            })
            .child(area)
    }

    /// Draws some units of a pane. A line taller than a unit hangs from the unit it starts at, or from the first
    /// one in sight, so nothing has to be stored for each of 250,000 rows.
    fn view_unit(
        &mut self,
        at: usize,
        unit: Range<usize>,
        column: &Rc<[Column]>,
        window: &Window,
        tone: Tone,
        cx: &mut Context<Self>,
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
                    // Named by the listing once it knows groups.
                    Piece::Head { .. } => blank().into_any_element(),
                    Piece::Line { row } => self.view_part(row, column, window, tone, cx),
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
    fn view_part(
        &self,
        index: Range<usize>,
        column: &Rc<[Column]>,
        window: &Window,
        tone: Tone,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        match self.mode {
            Mode::List | Mode::Column => self.view_line(index.start, column, window, tone, cx),
            Mode::Icon => row()
                .h(px(ICON_METRIC.line))
                .px(px(8.))
                .items_start()
                .children(index.map(|index| self.view_cell(index, window, tone, cx)))
                .into_any_element(),
        }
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
            return;
        }
        if !self.typed(text, cx) {
            self.toggle_look(cx);
        }
        cx.stop_propagation();
    }

    /// Selection and focus colors for a row: background, text, second text.
    fn paint(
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

    pub(super) fn rename_field(&self, row: &Row, tone: Tone) -> Option<Div> {
        let rename = self
            .rename
            .as_ref()
            .filter(|rename| rename.key == row.key())?;
        Some(
            div()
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
        let stripe = index % 2 == 1;
        let base = row()
            .id(("row", index))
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
        base.when(on, |d| d.bg(back))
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
                        None => div()
                            .flex_1()
                            .min_w_0()
                            .whitespace_nowrap()
                            .child(widget::fitted(item.name(), TEXT, name - px(50.), window)),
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
            .on_click(cx.listener(move |this, event: &ClickEvent, _, cx| {
                cx.stop_propagation();
                this.click(this.active(), index, event, cx)
            }))
            .on_mouse_down(
                MouseButton::Right,
                cx.listener(move |this, _, _, cx| this.point(this.active(), index, cx)),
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
        let base = col()
            .id(("cell", index))
            .w(px(CELL))
            .h(px(ICON_METRIC.line))
            .flex_none()
            .items_center()
            .pt(px(8.))
            .gap(px(4.));
        let Some(item) = self.pane().listing.row(index) else {
            return base
                .child(div().size(px(56.)).rounded(px(10.)).bg(tone.hover))
                .into_any_element();
        };
        let (on, back, text, _) = self.paint(index, item, window, tone);
        base.child(
            div()
                .p(px(4.))
                .rounded(px(8.))
                .when(on, |d| d.bg(tone.text.opacity(0.1)))
                .child(picture(art(item), 60.)),
        )
        .child(match self.rename_field(item, tone) {
            Some(field) => field,
            None => div()
                .max_w(px(CELL - 8.))
                .px(px(5.))
                .rounded(px(4.))
                .when(on, |d| d.bg(back))
                .text_color(text)
                .text_size(px(12.))
                .whitespace_nowrap()
                .child(widget::fitted(item.name(), px(12.), px(CELL - 22.), window)),
        })
        .child(
            div()
                .text_size(SMALL)
                .text_color(tone.dim)
                .child(match item {
                    Row::Object { size, .. } => widget::size(*size),
                    Row::Folder { .. } => String::new(),
                }),
        )
        .on_click(cx.listener(move |this, event: &ClickEvent, _, cx| {
            cx.stop_propagation();
            this.click(this.active(), index, event, cx)
        }))
        .on_mouse_down(
            MouseButton::Right,
            cx.listener(move |this, _, _, cx| this.point(this.active(), index, cx)),
        )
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
