//! Commands, their keys and the menu bar.
use gpui::{App, KeyBinding, Menu, MenuItem, OsAction, SystemMenuType, actions};
use gpui_component::input;

actions!(
    find3r,
    [
        Quit,
        Close,
        Minimize,
        Zoom,
        Back,
        Forward,
        Parent,
        Open,
        Reload,
        ListView,
        IconView,
        ColumnView,
        Sidebar,
        Find,
        Leave,
        Rename,
        QuickLook,
        Info,
        NewFolder,
        NewRemote,
        Upload,
        Download,
        Delete,
        Copy,
        Paste,
        MoveHere,
        SelectAll,
        Up,
        Down,
        Left,
        Right,
        ExtendUp,
        ExtendDown,
        ExtendLeft,
        ExtendRight,
        First,
        Last,
        PageUp,
        PageDown,
        JobPanel,
        Restart
    ]
);

/// The whole window while no question is open.
pub const WINDOW: &str = "Finder";
/// The file list, when it has the keyboard.
pub const CONTENT: &str = "Content";
/// A question or an inline rename. Only Escape is bound.
pub const BUSY: &str = "Busy";

pub fn bind(cx: &mut App) {
    macro_rules! key {
        ($($context:ident { $($key:literal => $action:expr),* $(,)? })*) => {
            cx.bind_keys([$($(KeyBinding::new($key, $action, Some($context))),*),*]);
        };
    }
    cx.bind_keys([
        KeyBinding::new("cmd-q", Quit, None),
        KeyBinding::new("cmd-w", Close, None),
        KeyBinding::new("cmd-m", Minimize, None),
    ]);
    key! {
        WINDOW {
            "cmd-[" => Back, "cmd-]" => Forward, "cmd-r" => Reload, "cmd-1" => IconView,
            "cmd-2" => ListView, "cmd-3" => ColumnView, "cmd-alt-s" => Sidebar, "cmd-f" => Find, "cmd-shift-n" => NewFolder, "cmd-i" => Info,
            "cmd-u" => Upload, "cmd-alt-j" => JobPanel, "escape" => Leave,
        }
        CONTENT {
            "cmd-up" => Parent, "cmd-down" => Open, "cmd-o" => Open, "enter" => Rename,
            "cmd-y" => QuickLook, "cmd-backspace" => Delete, "cmd-c" => Copy, "cmd-v" => Paste,
            "cmd-alt-v" => MoveHere, "cmd-a" => SelectAll, "up" => Up, "down" => Down,
            "left" => Left, "right" => Right, "shift-up" => ExtendUp, "shift-down" => ExtendDown,
            "shift-left" => ExtendLeft, "shift-right" => ExtendRight, "home" => First,
            "end" => Last, "alt-up" => First, "alt-down" => Last, "pageup" => PageUp,
            "pagedown" => PageDown,
        }
        BUSY { "escape" => Leave }
    }
}

pub fn menu(cx: &mut App) {
    let menu = |name: &'static str, items| Menu {
        name: name.into(),
        items,
    };
    cx.set_menus(vec![
        menu(
            "Find3r",
            vec![
                MenuItem::os_submenu("Services", SystemMenuType::Services),
                MenuItem::separator(),
                MenuItem::action("Quit Find3r", Quit),
            ],
        ),
        menu(
            "File",
            vec![
                MenuItem::action("New Folder", NewFolder),
                MenuItem::action("New Remote…", NewRemote),
                MenuItem::action("Open", Open),
                MenuItem::separator(),
                MenuItem::action("Upload…", Upload),
                MenuItem::action("Download To…", Download),
                MenuItem::separator(),
                MenuItem::action("Get Info", Info),
                MenuItem::action("Rename", Rename),
                MenuItem::action("Quick Look", QuickLook),
                MenuItem::separator(),
                MenuItem::action("Delete…", Delete),
                MenuItem::separator(),
                MenuItem::action("Close Window", Close),
            ],
        ),
        menu(
            "Edit",
            vec![
                MenuItem::os_action("Cut", input::Cut, OsAction::Cut),
                MenuItem::action("Copy", Copy),
                MenuItem::action("Paste", Paste),
                MenuItem::action("Move Items Here", MoveHere),
                MenuItem::separator(),
                MenuItem::action("Select All", SelectAll),
                MenuItem::action("Filter", Find),
            ],
        ),
        menu(
            "View",
            vec![
                MenuItem::action("as Icons", IconView),
                MenuItem::action("as List", ListView),
                MenuItem::action("as Columns", ColumnView),
                MenuItem::separator(),
                MenuItem::action("Show or Hide Sidebar", Sidebar),
                MenuItem::action("Reload", Reload),
                MenuItem::action("Show or Hide Jobs", JobPanel),
            ],
        ),
        menu(
            "Go",
            vec![
                MenuItem::action("Back", Back),
                MenuItem::action("Forward", Forward),
                MenuItem::action("Enclosing Folder", Parent),
            ],
        ),
        menu(
            "Window",
            vec![
                MenuItem::action("Minimize", Minimize),
                MenuItem::action("Zoom", Zoom),
                MenuItem::separator(),
                MenuItem::action("Restart Service", Restart),
            ],
        ),
    ]);
}
