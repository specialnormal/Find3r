//! The unified toolbar. Its empty parts move the window.
use super::{
    menu::{Kind, Trigger, fill},
    sidebar::BAR,
    tone::Tone,
    widget::{self, Weight, button, col, icon, row, tool},
};
use crate::{
    contract::{GroupField, SortField, ViewMode},
    finder::Finder,
    native,
    search::Scope,
};
use gpui::{prelude::*, *};
use gpui_component::{input::Input, menu::DropdownMenu};

/// Makes an element behave like a title bar.
pub fn handle(bar: Div) -> Stateful<Div> {
    bar.id("title-bar")
        .on_mouse_down(MouseButton::Left, |event, window, _| {
            if event.click_count == 2 {
                window.titlebar_double_click();
            } else {
                native::drag_window();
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
        let tight = room < px(760.);
        let taken = if self.filtering { px(664.) } else { px(556.) };
        let taken = taken - if tight { px(24.) } else { px(0.) };
        let left = room - taken - if self.sidebar { px(0.) } else { px(72.) };
        // The path bar and the window's own title say it too.
        let title = if left > px(44.) {
            widget::fitted(&self.title(), px(15.), left, window)
        } else {
            SharedString::default()
        };
        let active = self.board.active();
        handle(row().h(BAR).w_full().flex_none())
            // Without the sidebar, the traffic lights are here.
            .pl(if self.sidebar { px(12.) } else { px(84.) })
            .pr(px(12.))
            .gap(if tight { px(6.) } else { px(10.) })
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
                    .child(self.view_menu(
                        Kind::View,
                        "view-menu",
                        match self.style.view {
                            ViewMode::Icon => "grid",
                            ViewMode::List => "list",
                            ViewMode::Column => "columns",
                            ViewMode::Gallery => "gallery",
                        },
                        "View (⌘1 to ⌘4)",
                        (true, false),
                        tone,
                        cx,
                    ))
                    .child(self.view_menu(
                        Kind::Group,
                        "group-menu",
                        "group",
                        "Group By",
                        (bucket, self.style.group != GroupField::None),
                        tone,
                        cx,
                    ))
                    .child(self.view_menu(
                        Kind::Sort,
                        "sort-menu",
                        "sort",
                        "Sort By",
                        (bucket, false),
                        tone,
                        cx,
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
                    .debug_selector(|| "field-Filter".into())
                    .w(px(140.))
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

    #[allow(clippy::too_many_arguments)]
    fn view_menu(
        &self,
        kind: Kind,
        id: &'static str,
        icon: &str,
        hint: &'static str,
        (able, on): (bool, bool),
        tone: Tone,
        cx: &mut Context<Self>,
    ) -> Div {
        let trigger = Trigger::new(id, icon, hint, able, on, tone);
        let (this, focus) = (cx.entity(), self.focus.clone());
        div()
            // Otherwise the press would start moving the window.
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .map(|d| {
                if !able {
                    return d.child(trigger);
                }
                d.child(trigger.dropdown_menu(move |menu, window, cx| {
                    let list = this.read(cx).menu(kind);
                    fill(menu, &list, &focus, window, cx)
                }))
            })
    }

    pub fn set_view(&mut self, view: ViewMode, cx: &mut Context<Self>) {
        if self.style.view == view {
            return;
        }
        let split = [self.style.view, view].contains(&ViewMode::Column) && !self.searching();
        self.style.view = view;
        if let Some(place) = self.place().cloned().filter(|_| split) {
            self.lay(&place, cx);
        }
        let active = self.active();
        let pane = &mut self.pane[active];
        pane.scroll = UniformListScrollHandle::new();
        pane.strip = ScrollHandle::new();
        // Turned into a line once the new view knows how many icons fit across.
        pane.keep = self.selection.at(&pane.listing);
        self.unfold(cx);
        self.enlarge(cx);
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
        let unsure = self.unsure().then(|| {
            line(
                tone.caution,
                if self.stuck() {
                    "Find3r could not select these items. Try again, or select others.".into()
                } else {
                    "Find3r could not check whether the selected items are still there. Until it can, nothing is done with them.".into()
                },
            )
            .child(button(
                "check-again",
                "Try Again",
                Weight::Plain,
                true,
                tone,
                cx.listener(|this, _, _, cx| this.check_again(cx)),
            ))
        });
        let note = self.note.clone().map(|note| {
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
            )
        });
        (unsure.is_some() || note.is_some())
            .then(|| col().flex_none().children(unsure).children(note))
    }

    /// Where the search field looks. Shown once there is something to look for.
    pub fn view_scope(&self, room: Pixels, tone: Tone, cx: &mut Context<Self>) -> Option<Div> {
        if !self.filtering || self.search.text.is_empty() || self.location().is_none() {
            return None;
        }
        let now = self.search.scope;
        let part = |id: &'static str, name: &'static str, scope: Scope, cx: &mut Context<Self>| {
            widget::part(id, name, now == scope, tone)
                .on_click(cx.listener(move |this, _, _, cx| this.seek_in(scope, cx)))
        };
        let hint = match now {
            Scope::Loaded => "Matches any part of a name in this folder.",
            Scope::Prefix => {
                "Matches the start of the path, upper and lower case apart, in subfolders too."
            }
        };
        Some(
            row()
                .h(px(34.))
                .flex_none()
                .px(px(14.))
                .gap(px(8.))
                .bg(tone.bar)
                .border_b_1()
                .border_color(tone.line)
                .text_color(tone.dim)
                .child("Search:")
                .child(part("scope-loaded", "Loaded Items", Scope::Loaded, cx))
                .child(part(
                    "scope-prefix",
                    "Names Starting With",
                    Scope::Prefix,
                    cx,
                ))
                .when(room > px(700.), |d| {
                    d.child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .overflow_hidden()
                            .whitespace_nowrap()
                            .text_size(widget::SMALL)
                            .child(hint),
                    )
                }),
        )
    }

    /// Column titles. Clicking one sorts, clicking it again reverses.
    pub fn view_head(
        &self,
        column: &[(SortField, &'static str, Pixels)],
        tone: Tone,
        cx: &mut Context<Self>,
    ) -> Div {
        let now = &self.style;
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
                    .debug_selector(|| format!("title-{at}"))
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
