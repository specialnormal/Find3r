//! Every menu inside the window. The same lists serve the toolbar and the context menus.
use super::{tone::Tone, widget};
use crate::{
    action::{self, *},
    contract::{GroupField, SortField, SortOrder, ViewMode},
    finder::Finder,
    state::setting,
};
use gpui::{prelude::*, *};
use gpui_component::{
    Icon, IconName, Selectable, Sizable,
    kbd::Kbd,
    menu::{DropdownMenu, PopupMenu, PopupMenuItem},
    tooltip::Tooltip,
};
use std::rc::Rc;

/// One line of a menu.
pub enum Entry {
    Item {
        name: SharedString,
        action: Box<dyn Action>,
        /// It has a tick.
        on: bool,
        able: bool,
    },
    Line,
    Sub {
        name: SharedString,
        list: Rc<[Entry]>,
    },
}
impl Entry {
    fn new(name: impl Into<SharedString>, action: impl Action) -> Self {
        Self::Item {
            name: name.into(),
            action: Box::new(action),
            on: false,
            able: true,
        }
    }
    fn when(mut self, able: bool) -> Self {
        if let Self::Item { able: own, .. } = &mut self {
            *own = able;
        }
        self
    }
    fn tick(mut self, on: bool) -> Self {
        if let Self::Item { on: own, .. } = &mut self {
            *own = on;
        }
        self
    }
    pub fn name(&self) -> &str {
        match self {
            Self::Item { name, .. } => name,
            Self::Line => "",
            Self::Sub { name, .. } => name,
        }
    }
}

/// Puts the entries into a menu whose commands go to `focus`.
pub fn fill(
    menu: PopupMenu,
    list: &[Entry],
    focus: &FocusHandle,
    window: &mut Window,
    cx: &mut Context<PopupMenu>,
) -> PopupMenu {
    let menu = menu.action_context(focus.clone()).min_w(px(190.));
    let choice = list
        .iter()
        .any(|entry| matches!(entry, Entry::Item { on: true, .. }));
    list.iter().fold(menu, |menu, entry| match entry {
        Entry::Item {
            name,
            action,
            on,
            able,
        } if choice => {
            let (name, on) = (name.clone(), *on);
            let (hint, focus) = (action.boxed_clone(), focus.clone());
            let line = PopupMenuItem::element(move |window, _| {
                view_choice(&name, on, hint.as_ref(), &focus, window)
            });
            menu.item(line.action(action.boxed_clone()).disabled(!able))
        }
        Entry::Item {
            name, action, able, ..
        } => menu.menu_with_enable(name.clone(), action.boxed_clone(), *able),
        Entry::Line => menu.separator(),
        Entry::Sub { name, list } => {
            let (list, focus) = (list.clone(), focus.clone());
            menu.submenu(name.clone(), window, cx, move |menu, window, cx| {
                fill(menu, &list, &focus, window, cx)
            })
        }
    })
}

/// A line of a menu whose lines have ticks. It looks like the ones GPUI Component draws, but a test can find its tick.
fn view_choice(
    name: &SharedString,
    on: bool,
    action: &dyn Action,
    focus: &FocusHandle,
    window: &Window,
) -> Div {
    let hint = Kbd::binding_for_action_in(action, focus, window)
        .or_else(|| Kbd::binding_for_action(action, None, window));
    let tick = div().flex_none().size(px(12.)).when(on, |d| {
        d.debug_selector(|| format!("tick-{name}"))
            .child(Icon::new(IconName::Check).xsmall())
    });
    widget::row()
        .flex_1()
        .gap(px(4.))
        .child(tick)
        .child(div().flex_1().child(name.clone()))
        .children(hint.map(|hint| {
            hint.p_0()
                .ml(px(12.))
                .flex_nowrap()
                .border_0()
                .bg(transparent_white())
        }))
}

/// Which menu a toolbar button opens.
#[derive(Clone, Copy, PartialEq)]
pub enum Kind {
    View,
    Group,
    Sort,
    /// Files or a folder, where the system cannot ask for both at once.
    Upload,
    /// What a Mac has in its menu bar.
    Main,
}

/// The entries of a menu bar's menu. What the system itself would fill in is left out.
fn entry(item: Vec<MenuItem>) -> Vec<Entry> {
    let one = |item| match item {
        MenuItem::Separator => Some(Entry::Line),
        MenuItem::Submenu(menu) => Some(Entry::Sub {
            name: menu.name,
            list: entry(menu.items).into(),
        }),
        MenuItem::SystemMenu(_) => None,
        MenuItem::Action { name, action, .. } => Some(Entry::Item {
            name,
            action,
            on: false,
            able: true,
        }),
    };
    item.into_iter().filter_map(one).collect()
}

impl Finder {
    fn way_up(&self, able: bool) -> impl Iterator<Item = Entry> + use<> {
        let list = action::upload(self.outside.host).into_iter();
        list.map(move |(name, action)| Entry::Item {
            name: name.into(),
            action,
            on: false,
            able,
        })
    }
    pub fn menu(&self, kind: Kind) -> Vec<Entry> {
        match kind {
            Kind::Upload => self.way_up(true).collect(),
            Kind::Main => {
                let host = self.outside.host;
                let menu = action::menu(host, setting::buy(host).is_some());
                entry(menu.into_iter().map(MenuItem::submenu).collect())
            }
            Kind::View => {
                let now = self.style.view;
                vec![
                    Entry::new("as Icons", IconView).tick(now == ViewMode::Icon),
                    Entry::new("as List", ListView).tick(now == ViewMode::List),
                    Entry::new("as Columns", ColumnView).tick(now == ViewMode::Column),
                    Entry::new("as Gallery", GalleryView).tick(now == ViewMode::Gallery),
                ]
            }
            Kind::Group => {
                let now = self.style.group;
                vec![
                    Entry::new("None", GroupNone).tick(now == GroupField::None),
                    Entry::Line,
                    Entry::new("Name", GroupName).tick(now == GroupField::Name),
                    Entry::new("Kind", GroupKind).tick(now == GroupField::Kind),
                    Entry::new("Date Modified", GroupModified).tick(now == GroupField::Modified),
                    Entry::new("Size", GroupSize).tick(now == GroupField::Size),
                ]
            }
            Kind::Sort => {
                let (field, order) = (self.style.field, self.style.order);
                vec![
                    Entry::new("Name", SortName).tick(field == SortField::Name),
                    Entry::new("Kind", SortKind).tick(field == SortField::Kind),
                    Entry::new("Date Modified", SortModified).tick(field == SortField::Modified),
                    Entry::new("Size", SortSize).tick(field == SortField::Size),
                    Entry::Line,
                    Entry::new("Ascending", SortUp).tick(order == SortOrder::Ascending),
                    Entry::new("Descending", SortDown).tick(order == SortOrder::Descending),
                ]
            }
        }
    }

    /// The context menu: about the selection, or about the folder when nothing is selected.
    pub fn context_menu(&self) -> Vec<Entry> {
        let root = self.location().is_none();
        let mut list = if self.selection.is_empty() {
            let mut list = vec![Entry::new("New Folder", NewFolder).when(!root)];
            list.extend(self.way_up(!root));
            list
        } else {
            let one = self.selection.only().is_some();
            vec![
                Entry::new("Open", Open).when(one),
                Entry::new("Quick Look", QuickLook).when(one && !root),
                Entry::new("Get Info", Info),
                Entry::Line,
                Entry::new("Rename", Rename).when(one && !root),
                Entry::new("Copy", Copy).when(!root),
                Entry::new("Download To…", Download).when(!root),
                Entry::Line,
                Entry::new("Delete…", Delete).when(!root),
            ]
        };
        if let Some(clip) = self.clip.as_ref().filter(|_| !root) {
            let count = widget::count(clip.count, "Item");
            list.extend([
                Entry::Line,
                Entry::new(format!("Paste {count}"), Paste),
                Entry::new(format!("Move {count} Here"), MoveHere),
            ]);
        }
        if self.selection.is_empty() {
            list.extend([
                Entry::Line,
                Entry::new("Get Info", Info),
                Entry::new("Reload", Reload),
                Entry::Line,
            ]);
            // Buckets always come by name.
            if !root {
                list.extend([
                    Entry::Sub {
                        name: "Group By".into(),
                        list: self.menu(Kind::Group).into(),
                    },
                    Entry::Sub {
                        name: "Sort By".into(),
                        list: self.menu(Kind::Sort).into(),
                    },
                ]);
            }
            let name = if self.choosing {
                "Hide View Options"
            } else {
                "Show View Options"
            };
            list.push(Entry::new(name, action::ViewOption));
        }
        list
    }
}

/// A toolbar button with a menu.
#[derive(IntoElement)]
pub struct Trigger {
    base: Stateful<Div>,
    hint: &'static str,
    open: bool,
    tone: Tone,
}
impl Trigger {
    pub fn new(
        id: &'static str,
        name: &str,
        hint: &'static str,
        able: bool,
        // Something other than the usual is chosen.
        on: bool,
        tone: Tone,
    ) -> Self {
        let color = match (able, on) {
            (false, _) => tone.dim.opacity(0.45),
            (true, true) => tone.glyph,
            (true, false) => tone.text,
        };
        let mut trigger = Self::plain(id, name, hint, tone);
        trigger.base = Self::base(id, name, able, color)
            .w(px(40.))
            .child(widget::icon("chevron-down", 8., color.opacity(0.7)));
        trigger
    }
    /// One whose picture alone says that it opens a menu.
    pub fn plain(id: &'static str, name: &str, hint: &'static str, tone: Tone) -> Self {
        Self {
            base: Self::base(id, name, true, tone.text).w(px(32.)),
            hint,
            open: false,
            tone,
        }
    }
    fn base(id: &'static str, name: &str, able: bool, color: Hsla) -> Stateful<Div> {
        widget::row()
            .id(id)
            .debug_selector(|| widget::found(id, able))
            .flex_none()
            .justify_center()
            .gap(px(3.))
            .h(px(28.))
            .rounded(px(7.))
            .child(widget::icon(name, 17., color))
    }
}
impl Styled for Trigger {
    fn style(&mut self) -> &mut StyleRefinement {
        self.base.style()
    }
}
impl InteractiveElement for Trigger {
    fn interactivity(&mut self) -> &mut Interactivity {
        self.base.interactivity()
    }
}
impl Selectable for Trigger {
    fn selected(mut self, open: bool) -> Self {
        self.open = open;
        self
    }
    fn is_selected(&self) -> bool {
        self.open
    }
}
impl DropdownMenu for Trigger {}
impl RenderOnce for Trigger {
    fn render(self, _: &mut Window, _: &mut App) -> impl IntoElement {
        let tone = self.tone;
        self.base.hover(move |d| d.bg(tone.hover)).map(|d| {
            if self.open {
                return d.bg(tone.idle);
            }
            // It would cover the menu's first line.
            let hint = self.hint;
            d.tooltip(move |window, cx| Tooltip::new(hint).build(window, cx))
        })
    }
}
