//! Commands, their keys and the menu bar.
use crate::contract::Feature;
use gpui::{App, KeyBinding, Menu, MenuItem, OsAction, SystemMenuType, actions};
use gpui_component::input;

/// Makes every command together with what it is for. A command without a feature does not compile.
macro_rules! command {
    ($($name:ident => $feature:ident),* $(,)?) => {
        actions!(find3r, [$($name),*]);
        /// The commands and the shared features they belong to.
        pub const MAP: &[(&str, Feature)] = &[$((stringify!($name), Feature::$feature)),*];
    };
}
command! {
    Quit => Window,
    Close => Window,
    Minimize => Window,
    Zoom => Window,
    Back => History,
    Forward => History,
    Parent => Parent,
    Open => Open,
    Reload => Reload,
    IconView => ViewIcon,
    ListView => ViewList,
    ColumnView => ViewColumn,
    GalleryView => ViewGallery,
    ViewOption => ViewOption,
    GroupNone => Group,
    GroupName => Group,
    GroupKind => Group,
    GroupModified => Group,
    GroupSize => Group,
    SortName => Sort,
    SortKind => Sort,
    SortModified => Sort,
    SortSize => Sort,
    SortUp => Sort,
    SortDown => Sort,
    Sidebar => SidebarToggle,
    Find => Filter,
    Leave => Clear,
    Rename => Rename,
    QuickLook => Look,
    Info => Info,
    NewFolder => NewFolder,
    NewRemote => RemoteAdd,
    Upload => Upload,
    Download => Download,
    Delete => Delete,
    Copy => Copy,
    Paste => Copy,
    MoveHere => Move,
    SelectAll => SelectAll,
    Up => Select,
    Down => Select,
    Left => Select,
    Right => Select,
    First => Select,
    Last => Select,
    PageUp => Select,
    PageDown => Select,
    ExtendUp => SelectRange,
    ExtendDown => SelectRange,
    ExtendLeft => SelectRange,
    ExtendRight => SelectRange,
    JobPanel => JobPanel,
    Restart => Reconnect,
}

/// What a person does without a command: with the pointer, in a field, a menu of its own or by waiting.
pub const GESTURE: &[Feature] = &[
    Feature::OpenApp,
    Feature::PathBar,
    Feature::Sidebar,
    Feature::RemotePage,
    Feature::BucketReload,
    Feature::LoadMore,
    Feature::Restore,
    Feature::IconSize,
    Feature::ItemInfo,
    Feature::ColumnDetail,
    Feature::TypeAhead,
    Feature::SearchPrefix,
    Feature::RenameLeave,
    Feature::DragRow,
    Feature::UploadDrop,
    Feature::UploadFolder,
    Feature::DownloadFolder,
    Feature::DownloadAll,
    Feature::GalleryPreview,
    Feature::ImageGuard,
    Feature::InfoFollow,
    Feature::JobControl,
    Feature::JobConflict,
    Feature::JobDetail,
    Feature::RemoteEdit,
    Feature::RemoteRemove,
];
/// What this app cannot do. The shared list of features declares the same, with the reasons.
pub const GAP: &[Feature] = &[
    Feature::LookPdf,
    Feature::LookAudio,
    Feature::LookVideo,
    Feature::UploadReselect,
    Feature::SignIn,
];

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
            "cmd-2" => ListView, "cmd-3" => ColumnView, "cmd-4" => GalleryView, "cmd-j" => ViewOption,
            "cmd-alt-s" => Sidebar, "cmd-f" => Find, "cmd-shift-n" => NewFolder, "cmd-i" => Info,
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
                MenuItem::action("as Gallery", GalleryView),
                MenuItem::separator(),
                MenuItem::submenu(menu(
                    "Group By",
                    vec![
                        MenuItem::action("None", GroupNone),
                        MenuItem::separator(),
                        MenuItem::action("Name", GroupName),
                        MenuItem::action("Kind", GroupKind),
                        MenuItem::action("Date Modified", GroupModified),
                        MenuItem::action("Size", GroupSize),
                    ],
                )),
                MenuItem::submenu(menu(
                    "Sort By",
                    vec![
                        MenuItem::action("Name", SortName),
                        MenuItem::action("Kind", SortKind),
                        MenuItem::action("Date Modified", SortModified),
                        MenuItem::action("Size", SortSize),
                        MenuItem::separator(),
                        MenuItem::action("Ascending", SortUp),
                        MenuItem::action("Descending", SortDown),
                    ],
                )),
                MenuItem::action("Show or Hide View Options", ViewOption),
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

#[cfg(test)]
mod test {
    use super::{Feature, GAP, GESTURE, MAP};

    /// The values of one object in `shared/config/feature.config.ts`, in order.
    fn shared(start: &str, end: &str) -> Vec<String> {
        let text = include_str!("../../../../shared/config/feature.config.ts");
        let text = text.split_once(start).unwrap().1.split_once(end).unwrap().0;
        text.lines()
            .filter(|line| !line.trim_start().starts_with("//"))
            .filter_map(|line| line.split('"').nth(1).map(str::to_owned))
            .collect()
    }
    fn name(feature: &Feature) -> String {
        serde_json::to_value(feature)
            .unwrap()
            .as_str()
            .unwrap()
            .into()
    }

    #[test]
    fn the_features_are_those_both_apps_share() {
        let own: Vec<_> = Feature::ALL.iter().map(name).collect();
        assert_eq!(own, shared("export const Feature = {", "} as const"));
    }

    #[test]
    fn every_feature_is_a_command_or_a_gesture_or_a_declared_gap() {
        for feature in Feature::ALL {
            let command = MAP.iter().any(|(_, own)| own == feature);
            let way = [command, GESTURE.contains(feature), GAP.contains(feature)];
            let count = way.iter().filter(|way| **way).count();
            assert_eq!(count, 1, "{feature:?}");
        }
        let text = include_str!("../../../../shared/config/feature.config.ts");
        let mac = text.split_once("[Platform.MAC]: {").unwrap().1;
        let gap = mac.split_once("\n  }").unwrap().0;
        let gap: Vec<_> = gap
            .split("[Feature.")
            .skip(1)
            .filter_map(|part| part.split_once(']'))
            .map(|(name, _)| name.to_lowercase().replace('_', "-"))
            .collect();
        assert_eq!(GAP.iter().map(name).collect::<Vec<_>>(), gap);
    }
}
