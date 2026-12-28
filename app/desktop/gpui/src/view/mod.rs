//! Drawing. Each file adds one part of the window to `Finder`.
pub mod caption;
pub mod carry;
pub mod column;
pub mod content;
pub mod film;
pub mod form;
pub mod gallery;
pub mod look;
pub mod menu;
pub mod option;
pub mod panel;
pub mod paper;
pub mod setting;
pub mod sheet;
pub mod sidebar;
pub mod tone;
pub mod toolbar;
mod upgrade;
pub mod widget;

use crate::{
    action::{self, *},
    carry::Load,
    contract::{GroupField, SortField, SortOrder, ViewMode},
    finder::Finder,
    state::layout::Step,
};
use gpui::{prelude::*, *};
use tone::Tone;
use widget::{TEXT, col};

impl Render for Finder {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let tone = Tone::of(cx);
        if self
            .desktop
            .opening
            .ask(self.status.is_some() && !self.dead)
        {
            let finder = cx.weak_entity();
            window.on_next_frame(move |_, cx| {
                let _ = finder.update(cx, |finder, cx| {
                    let told = !finder.dead
                        && !finder.client.service().is_mute()
                        && finder
                            .status
                            .as_ref()
                            .is_some_and(|status| crate::update::started(&status.version));
                    finder.desktop.opening.drawn(told);
                    if told {
                        finder.begin_updates(cx);
                    }
                });
            });
        }
        self.offer_ready_update(cx);
        self.tell_shown(cx);
        // A form that closes takes its field along, and keys without a target would do nothing.
        let busy = self.busy();
        let closed = std::mem::replace(&mut self.asked, busy) && !busy;
        if closed && !self.filter.focus_handle(cx).is_focused(window) {
            window.focus(&self.focus);
        }
        if !self.filtering && !self.filter.read(cx).value().is_empty() {
            self.filter
                .update(cx, |field, cx| field.set_value("", window, cx));
        }
        let title = self.title();
        if window.window_title() != title {
            window.set_window_title(&title);
        }
        let whole =
            window.viewport_size().width - if self.sidebar { sidebar::WIDTH } else { px(0.) };
        let (side, taken) = self.view_side(whole, window, tone, cx);
        let room = whole - taken;
        let context = if self.busy() {
            action::BUSY
        } else {
            action::WINDOW
        };
        let main = col()
            .flex_1()
            .min_w_0()
            .h_full()
            .bg(tone.content)
            .child(self.view_toolbar(whole, window, tone, cx))
            .children(self.view_banner(tone, cx))
            .children(self.view_scope(whole, tone, cx))
            .child(
                div()
                    .flex()
                    .flex_1()
                    .min_h_0()
                    .child(
                        col()
                            .relative()
                            .w(room)
                            .flex_none()
                            .h_full()
                            .child(self.view_content(room, window, tone, cx))
                            .children(self.view_path(room, window, tone, cx))
                            .child(self.view_status(room, window, tone, cx))
                            .children(self.view_option(tone, cx)),
                    )
                    .children(side),
            );
        // Commands go through this one place, so a question or an inline rename blocks them all.
        macro_rules! on {
            ($element:expr, $($action:ident => |$this:ident, $window:ident, $cx:ident| $body:expr),* $(,)?) => {
                $element$(.on_action(cx.listener(|$this, _: &$action, $window, $cx| {
                    if !$this.busy() { $body }
                    let _ = &$window;
                })))*
            };
        }
        let root = div()
            .flex()
            .size_full()
            .relative()
            .text_size(TEXT)
            .text_color(tone.text)
            .key_context(context)
            .capture_any_mouse_down(cx.listener(|this, _, _, _| this.press.reset()))
            // The first to hear of each move. A place under the pointer speaks after it.
            .on_drag_move(cx.listener(|this, _: &DragMoveEvent<Load>, _, cx| this.hover(None, cx)))
            // A key turns a move into a copy.
            .on_modifiers_changed(cx.listener(|this, _, _, cx| {
                if this.carry.is_some() {
                    cx.notify()
                }
            }))
            .on_action(cx.listener(|this, _: &Leave, window, cx| {
                if !cx.stop_active_drag(window) {
                    this.dismiss(window, cx)
                }
            }))
            // A field reports Enter as an event and passes the key on. Unclaimed, the key
            // would type a line break into a one-line name.
            .on_action(|_: &gpui_component::input::Enter, _, _| {})
            .on_action(cx.listener(|this, _: &Restart, _, cx| this.restart(cx)))
            // Not a command about files: help is there over any sheet, and without a helper.
            .on_action(cx.listener(|this, _: &GetHelp, _, cx| this.open_help(cx)))
            .on_action(cx.listener(|this, _: &Buy, _, cx| this.open_buy(cx)))
            .on_action(cx.listener(|this, _: &Quit, _, cx| {
                if this.may_quit(cx) {
                    cx.quit()
                }
            }))
            .on_action(cx.listener(|this, _: &Close, _, cx| {
                if this.may_quit(cx) {
                    cx.quit()
                }
            }))
            .on_action(cx.listener(|_, _: &Minimize, window, _| window.minimize_window()))
            .on_action(cx.listener(|_, _: &Zoom, window, _| window.zoom_window()));
        let root = on!(root,
            Back => |this, window, cx| this.travel(false, cx),
            Forward => |this, window, cx| this.travel(true, cx),
            Parent => |this, window, cx| this.parent(cx),
            Open => |this, window, cx| this.open_row(cx),
            Reload => |this, window, cx| this.reload(cx),
            ListView => |this, window, cx| this.set_view(ViewMode::List, cx),
            IconView => |this, window, cx| this.set_view(ViewMode::Icon, cx),
            ColumnView => |this, window, cx| this.set_view(ViewMode::Column, cx),
            GalleryView => |this, window, cx| this.set_view(ViewMode::Gallery, cx),
            ViewOption => |this, window, cx| this.toggle_option(cx),
            GroupNone => |this, window, cx| this.restyle(|style| style.group = GroupField::None, cx),
            GroupName => |this, window, cx| this.restyle(|style| style.group = GroupField::Name, cx),
            GroupKind => |this, window, cx| this.restyle(|style| style.group = GroupField::Kind, cx),
            GroupModified => |this, window, cx| this.restyle(|style| style.group = GroupField::Modified, cx),
            GroupSize => |this, window, cx| this.restyle(|style| style.group = GroupField::Size, cx),
            SortName => |this, window, cx| this.sort_by(SortField::Name, cx),
            SortKind => |this, window, cx| this.sort_by(SortField::Kind, cx),
            SortModified => |this, window, cx| this.sort_by(SortField::Modified, cx),
            SortSize => |this, window, cx| this.sort_by(SortField::Size, cx),
            SortUp => |this, window, cx| this.restyle(|style| style.order = SortOrder::Ascending, cx),
            SortDown => |this, window, cx| this.restyle(|style| style.order = SortOrder::Descending, cx),
            Sidebar => |this, window, cx| this.toggle_sidebar(cx),
            Find => |this, window, cx| this.find(window, cx),
            Rename => |this, window, cx| this.start_rename(window, cx),
            QuickLook => |this, window, cx| this.toggle_look(cx),
            Info => |this, window, cx| this.toggle_info(cx),
            NewFolder => |this, window, cx| this.ask_folder(window, cx),
            About => |this, window, cx| this.open_setting(cx),
            Setting => |this, window, cx| this.open_setting(cx),
            NewRemote => |this, window, cx| this.new_remote(window, cx),
            Upload => |this, window, cx| this.choose_upload(false, cx),
            UploadFolder => |this, window, cx| this.choose_upload(true, cx),
            Download => |this, window, cx| this.choose_download(cx),
            Delete => |this, window, cx| this.delete(cx),
            Copy => |this, window, cx| this.copy(cx),
            Paste => |this, window, cx| this.paste(false, cx),
            MoveHere => |this, window, cx| this.paste(true, cx),
            SelectAll => |this, window, cx| this.select_all(cx),
            Up => |this, window, cx| this.step(Step::Up, false, cx),
            Down => |this, window, cx| this.step(Step::Down, false, cx),
            ExtendUp => |this, window, cx| this.step(Step::Up, true, cx),
            ExtendDown => |this, window, cx| this.step(Step::Down, true, cx),
            Left => |this, window, cx| this.sideways(Step::Left, false, cx),
            Right => |this, window, cx| this.sideways(Step::Right, false, cx),
            ExtendLeft => |this, window, cx| this.sideways(Step::Left, true, cx),
            ExtendRight => |this, window, cx| this.sideways(Step::Right, true, cx),
            First => |this, window, cx| this.step(Step::First, false, cx),
            Last => |this, window, cx| this.step(Step::Last, false, cx),
            PageUp => |this, window, cx| this.page(false, cx),
            PageDown => |this, window, cx| this.page(true, cx),
            JobPanel => |this, window, cx| { this.panel = !this.panel; cx.notify() },
        );
        let side = self.sidebar.then(|| self.view_sidebar(window, tone, cx));
        root.children(side)
            .child(main)
            .children(self.view_look(window, tone, cx))
            .children(self.view_form(tone, cx))
            .children(self.view_sheet(window, tone, cx))
            .children(self.view_update(window, tone, cx))
            .children(self.view_caption(window, tone))
            .children(self.view_edge(window))
    }
}
