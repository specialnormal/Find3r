//! The unified toolbar. Its empty parts move the window.
use super::{
    sidebar::BAR,
    tone::Tone,
    widget::{self, Weight, button, icon, row, tool},
};
use crate::{
    contract::SortField,
    finder::{Finder, Mode},
    mac,
};
use gpui::{prelude::*, *};
use gpui_component::input::Input;

/// Makes an element behave like a title bar.
pub fn handle(bar: Div) -> Stateful<Div> {
    bar.id("title-bar")
        .on_mouse_down(MouseButton::Left, |event, window, _| {
            if event.click_count == 2 {
                window.titlebar_double_click();
            } else {
                mac::drag_window();
            }
        })
}

impl Finder {
    pub fn view_toolbar(
        &self,
        room: Pixels,
        window: &Window,
        tone: Tone,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let bucket = self.location().is_some() && !self.dead;
        let some = !self.selection.is_empty();
        let group = |d: Div| {
            d.gap(px(2.))
                .p(px(2.))
                .rounded(px(9.))
                .bg(tone.hover.opacity(0.6))
        };
        let title = widget::fitted(
            &self.title(),
            px(15.),
            (room - px(536.) - if self.sidebar { px(0.) } else { px(72.) }).max(px(48.)),
            window,
        );
        let active = self.board.active();
        handle(row().h(BAR).w_full().flex_none())
            // Without the sidebar, the traffic lights are here.
            .pl(if self.sidebar { px(12.) } else { px(84.) })
            .pr(px(12.))
            .gap(px(10.))
            .bg(tone.bar)
            .border_b_1()
            .border_color(tone.line)
            .child(tool(
                "sidebar",
                "sidebar",
                "Show or Hide Sidebar (⌥⌘S)",
                true,
                false,
                tone,
                cx.listener(|this, _, _, cx| this.toggle_sidebar(cx)),
            ))
            .child(
                group(row())
                    .child(tool(
                        "back",
                        "chevron-left",
                        "Back (⌘[)",
                        self.history.can_back(),
                        false,
                        tone,
                        cx.listener(|this, _, _, cx| this.travel(false, cx)),
                    ))
                    .child(tool(
                        "forward",
                        "chevron-right",
                        "Forward (⌘])",
                        self.history.can_forward(),
                        false,
                        tone,
                        cx.listener(|this, _, _, cx| this.travel(true, cx)),
                    )),
            )
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .text_size(px(15.))
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(title),
            )
            .child(
                group(row())
                    .child(tool(
                        "icons",
                        "grid",
                        "Icons (⌘1)",
                        true,
                        self.mode == Mode::Icon,
                        tone,
                        cx.listener(|this, _, _, cx| this.set_mode(Mode::Icon, cx)),
                    ))
                    .child(tool(
                        "list",
                        "list",
                        "List (⌘2)",
                        true,
                        self.mode == Mode::List,
                        tone,
                        cx.listener(|this, _, _, cx| this.set_mode(Mode::List, cx)),
                    ))
                    .child(tool(
                        "columns",
                        "columns",
                        "Columns (⌘3)",
                        true,
                        self.mode == Mode::Column,
                        tone,
                        cx.listener(|this, _, _, cx| this.set_mode(Mode::Column, cx)),
                    )),
            )
            .child(
                group(row())
                    .child(tool(
                        "new-folder",
                        "folder-add",
                        "New Folder (⇧⌘N)",
                        bucket,
                        false,
                        tone,
                        cx.listener(|this, _, window, cx| this.ask_folder(window, cx)),
                    ))
                    .child(tool(
                        "upload",
                        "upload",
                        "Upload (⌘U)",
                        bucket,
                        false,
                        tone,
                        cx.listener(|this, _, _, cx| this.choose_upload(cx)),
                    ))
                    .child(tool(
                        "download",
                        "download",
                        "Download To…",
                        bucket && some,
                        false,
                        tone,
                        cx.listener(|this, _, _, cx| this.choose_download(cx)),
                    ))
                    .child(tool(
                        "delete",
                        "trash",
                        "Delete… (⌘⌫)",
                        bucket && some && !self.busy(),
                        false,
                        tone,
                        cx.listener(|this, _, _, cx| this.delete(cx)),
                    ))
                    .child(tool(
                        "info",
                        "info",
                        "Get Info (⌘I)",
                        true,
                        self.inspecting,
                        tone,
                        cx.listener(|this, _, _, cx| this.toggle_info(cx)),
                    ))
                    .child(
                        div()
                            .relative()
                            .child(tool(
                                "jobs",
                                "activity",
                                "Jobs",
                                true,
                                self.panel,
                                tone,
                                cx.listener(|this, _, _, cx| {
                                    this.panel = !this.panel;
                                    cx.notify()
                                }),
                            ))
                            .when(active > 0 || self.board.attention(), |d| {
                                d.child(
                                    div()
                                        .absolute()
                                        .top(px(3.))
                                        .right(px(4.))
                                        .size(px(7.))
                                        .rounded_full()
                                        .bg(if self.board.attention() {
                                            tone.danger
                                        } else {
                                            tone.accent
                                        }),
                                )
                            }),
                    ),
            )
            .child(if self.filtering {
                row()
                    .w(px(150.))
                    .rounded(px(8.))
                    .bg(tone.field)
                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                    .child(
                        Input::new(&self.filter)
                            .h(px(28.))
                            .text_size(widget::TEXT)
                            .cleanable(true)
                            .prefix(icon("search", 13., tone.dim)),
                    )
                    .into_any_element()
            } else {
                tool(
                    "find",
                    "search",
                    "Filter (⌘F)",
                    self.place().is_some(),
                    false,
                    tone,
                    cx.listener(|this, _, window, cx| this.find(window, cx)),
                )
                .into_any_element()
            })
    }

    pub fn set_mode(&mut self, mode: Mode, cx: &mut Context<Self>) {
        if self.mode == mode {
            return;
        }
        let split = [self.mode, mode].contains(&Mode::Column);
        self.mode = mode;
        if let Some(place) = self.place().cloned().filter(|_| split) {
            self.lay(&place, cx);
        }
        let active = self.active();
        let pane = &mut self.pane[active];
        pane.scroll = UniformListScrollHandle::new();
        // Turned into a line once the new view knows how many icons fit across.
        pane.keep = self.selection.at(&pane.listing);
        self.unfold(cx);
        cx.notify();
    }
    pub fn toggle_sidebar(&mut self, cx: &mut Context<Self>) {
        self.sidebar = !self.sidebar;
        self.follow = true;
        cx.notify();
    }

    /// Dead helper and dismissible notes, under the toolbar.
    pub fn view_banner(&self, tone: Tone, cx: &mut Context<Self>) -> Option<Div> {
        let line = |color: Hsla, text: String| {
            row()
                .flex_none()
                .px(px(14.))
                .py(px(7.))
                .gap(px(10.))
                .border_b_1()
                .border_color(tone.line)
                .bg(color.opacity(0.13))
                .child(icon("warning", 15., color))
                .child(div().flex_1().min_w_0().line_clamp(3).child(text))
        };
        if self.dead {
            return Some(
                line(
                    tone.danger,
                    "The Find3r service stopped. Jobs that were running can be resumed after a restart.".into(),
                )
                .child(button(
                    "restart",
                    "Restart",
                    Weight::Main,
                    true,
                    tone,
                    cx.listener(|this, _, _, cx| this.restart(cx)),
                )),
            );
        }
        let note = self.note.clone()?;
        Some(
            line(tone.caution, note).child(
                div()
                    .id("note-close")
                    .p(px(4.))
                    .rounded(px(5.))
                    .hover(move |d| d.bg(tone.hover))
                    .child(icon("close", 12., tone.text))
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.note = None;
                        cx.notify()
                    })),
            ),
        )
    }

    /// Column titles. Clicking one sorts, clicking it again reverses.
    pub fn view_head(
        &self,
        column: &[(SortField, &'static str, Pixels)],
        tone: Tone,
        cx: &mut Context<Self>,
    ) -> Div {
        let now = &self.arrangement;
        // Buckets have only a name, and always come sorted by it.
        let able = self.pane().meta.is_some();
        row()
            .h(px(26.))
            .flex_none()
            .border_b_1()
            .border_color(tone.line)
            .text_size(widget::SMALL)
            .text_color(tone.dim)
            .children(column.iter().enumerate().map(|(at, (field, text, width))| {
                let field = *field;
                let on = able && now.field == field;
                row()
                    .id(("column", at))
                    .h_full()
                    .w(*width)
                    .flex_none()
                    .gap(px(4.))
                    .pl(if at == 0 { px(40.) } else { px(8.) })
                    .pr(px(8.))
                    .when(at > 0, |d| d.border_l_1().border_color(tone.line))
                    .when(on, |d| {
                        d.text_color(tone.text).font_weight(FontWeight::SEMIBOLD)
                    })
                    .child(div().flex_1().child(*text))
                    .when(on, |d| {
                        d.child(icon(
                            match now.order {
                                crate::contract::SortOrder::Ascending => "chevron-up",
                                crate::contract::SortOrder::Descending => "chevron-down",
                            },
                            10.,
                            tone.dim,
                        ))
                    })
                    .when(able, |d| {
                        d.on_click(cx.listener(move |this, _, _, cx| this.sort(field, cx)))
                    })
            }))
    }
}
