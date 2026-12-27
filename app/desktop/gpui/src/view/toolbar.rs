//! The unified toolbar. Its empty parts move the window.
use super::{
    caption,
    menu::{Kind, Trigger, fill},
    sidebar::BAR,
    tone::Tone,
    widget::{self, Weight, button, col, icon, row, tool},
};
use crate::{
    contract::{GroupField, SortField, ViewMode},
    finder::Finder,
    host::Host,
    search::Scope,
    state::setting::{Why, support, word},
};
use gpui::{prelude::*, *};
use gpui_component::{input::Input, menu::DropdownMenu};

impl Finder {
    pub fn view_toolbar(
        &self,
        room: Pixels,
        window: &Window,
        tone: Tone,
        cx: &mut Context<Self>,
    ) -> Div {
        let host = self.outside.host;
        let mac = host == Host::Mac;
        let bucket = self.location().is_some() && !self.dead;
        let some = !self.selection.is_empty();
        let has_update = self.desktop.offer().is_some() && !self.dead;
        let room = room - if has_update { px(90.) } else { px(0.) };
        let tight = room < px(760.);
        let taken = if self.filtering { px(664.) } else { px(556.) };
        let taken = taken - if tight { px(24.) } else { px(0.) };
        // Without the sidebar, the traffic lights are here, or the menu button.
        let lights = if self.sidebar || !mac {
            px(0.)
        } else {
            px(72.)
        };
        let caption = if self.has_caption(window) {
            caption::WIDTH
        } else {
            px(0.)
        };
        let menu = if mac || self.sidebar { px(0.) } else { px(42.) };
        let own = caption + menu;
        let left = room - taken - lights - own;
        // Keep Update and the filter clear of the window buttons, even with the sidebar open.
        let compact = has_update && self.filtering && left < px(0.);
        let inset = if compact { px(1.) } else { px(2.) };
        let group = |d: Div| {
            d.gap(inset)
                .p(inset)
                .rounded(px(9.))
                .bg(tone.hover.opacity(0.6))
        };
        // The path bar and the window's own title say it too.
        let title = if left > px(44.) {
            widget::fitted(&self.title(), px(15.), left, window)
        } else {
            SharedString::default()
        };
        let menu = |kind, id, icon: &str, hint, (able, on), cx: &mut Context<Self>| {
            let trigger = Trigger::new(id, icon, hint, able, on, tone)
                .when(compact, |button| button.w(px(32.)).gap(px(1.)));
            self.with_menu(trigger, kind, able, cx)
        };
        let active = self.board.active();
        self.handle(row().h(BAR).w_full().flex_none(), window)
            .pl(px(12.) + lights)
            .pr(if caption > px(0.) {
                caption + px(4.)
            } else {
                px(12.)
            })
            .gap(if compact {
                px(3.)
            } else if tight {
                px(6.)
            } else {
                px(10.)
            })
            .bg(tone.bar)
            .border_b_1()
            .border_color(tone.line)
            .children((!self.sidebar).then(|| self.view_main(tone, cx)).flatten())
            .child(tool(
                "sidebar",
                "sidebar",
                host.pick(
                    "Show or Hide Sidebar (⌥⌘S)",
                    "Show or Hide Sidebar (Ctrl+Alt+S)",
                ),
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
                        host.pick("Back (⌘[)", "Back (Alt+Left)"),
                        self.history.can_back(),
                        false,
                        tone,
                        cx.listener(|this, _, _, cx| this.travel(false, cx)),
                    ))
                    .child(tool(
                        "forward",
                        "chevron-right",
                        host.pick("Forward (⌘])", "Forward (Alt+Right)"),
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
                    .child(menu(
                        Kind::View,
                        "view-menu",
                        match self.style.view {
                            ViewMode::Icon => "grid",
                            ViewMode::List => "list",
                            ViewMode::Column => "columns",
                            ViewMode::Gallery => "gallery",
                        },
                        host.pick("View (⌘1 to ⌘4)", "View (Ctrl+1 to Ctrl+4)"),
                        (true, false),
                        cx,
                    ))
                    .child(menu(
                        Kind::Group,
                        "group-menu",
                        "group",
                        "Group By",
                        (bucket, self.style.group != GroupField::None),
                        cx,
                    ))
                    .child(menu(
                        Kind::Sort,
                        "sort-menu",
                        "sort",
                        "Sort By",
                        (bucket, false),
                        cx,
                    )),
            )
            .child(
                group(row())
                    .child(tool(
                        "new-folder",
                        "folder-add",
                        host.pick("New Folder (⇧⌘N)", "New Folder (Ctrl+Shift+N)"),
                        bucket,
                        false,
                        tone,
                        cx.listener(|this, _, window, cx| this.ask_folder(window, cx)),
                    ))
                    .child(if mac {
                        tool(
                            "upload",
                            "upload",
                            "Upload (⌘U)",
                            bucket,
                            false,
                            tone,
                            cx.listener(|this, _, _, cx| this.choose_upload(false, cx)),
                        )
                        .into_any_element()
                    } else {
                        let able = (bucket, false);
                        menu(Kind::Upload, "upload", "upload", "Upload", able, cx)
                            .into_any_element()
                    })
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
                        host.pick("Delete… (⌘⌫)", "Delete… (Delete)"),
                        bucket && some && !self.busy(),
                        false,
                        tone,
                        cx.listener(|this, _, _, cx| this.delete(cx)),
                    ))
                    .child(tool(
                        "info",
                        "info",
                        host.pick("Get Info (⌘I)", "Get Info (Ctrl+I)"),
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
                    .w(if compact { px(96.) } else { px(140.) })
                    .min_w(px(96.))
                    .rounded(px(8.))
                    .bg(tone.field)
                    .occlude()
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
                    host.pick("Filter (⌘F)", "Filter (Ctrl+F)"),
                    self.place().is_some(),
                    false,
                    tone,
                    cx.listener(|this, _, window, cx| this.find(window, cx)),
                )
                .into_any_element()
            })
            .when(has_update, |bar| {
                bar.child(
                    button(
                        "update",
                        "Update",
                        Weight::Main,
                        true,
                        tone,
                        cx.listener(|this, _, _, cx| this.show_update(cx)),
                    )
                    .occlude()
                    .w(px(78.)),
                )
            })
    }

    /// A button that opens a menu.
    pub(super) fn with_menu(
        &self,
        trigger: Trigger,
        kind: Kind,
        able: bool,
        cx: &mut Context<Self>,
    ) -> Div {
        let (this, focus) = (cx.entity(), self.focus.clone());
        // Otherwise the press would start moving the window.
        div().flex_none().occlude().map(|d| {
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
            // Settings cannot open without a helper, so the way to help stands here.
            let line = line(tone.danger, self.why.text(self.outside.host).into()).child(button(
                "get-help",
                support().help.as_str(),
                Weight::Plain,
                true,
                tone,
                cx.listener(|this, _, _, cx| this.open_help(cx)),
            ));
            // Nothing that is tried again here could read it.
            if self.why == Why::Newer {
                return Some(line.child(button(
                    "newer-page",
                    word().download.as_str(),
                    Weight::Main,
                    true,
                    tone,
                    cx.listener(|this, _, _, cx| this.open_release(cx)),
                )));
            }
            let again = if self.why == Why::Other {
                "Restart"
            } else {
                "Try Again"
            };
            return Some(line.child(button(
                "restart",
                again,
                Weight::Main,
                true,
                tone,
                cx.listener(|this, _, _, cx| this.restart(cx)),
            )));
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
