//! Commands, their keys and the menu bar.
use crate::{
    contract::Feature,
    host::Host,
    state::setting::{support, word},
};
use gpui::{Action, App, KeyBinding, Menu, MenuItem, OsAction, SystemMenuType, actions};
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
    Setting => Setting,
    About => Setting,
    GetHelp => Setting,
    Buy => Setting,
    Upload => Upload,
    UploadFolder => UploadFolder,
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
    Feature::LookPdf,
    Feature::LookAudio,
    Feature::LookVideo,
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
    Feature::Update,
    Feature::Report,
    Feature::CacheClear,
];
/// What this app cannot do. The shared list of features declares the same, with the reasons.
pub const GAP: &[Feature] = &[Feature::UploadReselect, Feature::SignIn];

/// The whole window while no question is open.
pub const WINDOW: &str = "Finder";
/// The file list, when it has the keyboard.
pub const CONTENT: &str = "Content";
/// A question or an inline rename. Only Escape is bound.
pub const BUSY: &str = "Busy";

/// `secondary` is Command on a Mac and Control elsewhere. Of two keys for one command, menus show the later one.
pub fn bind(host: Host, cx: &mut App) {
    macro_rules! key {
        ($($context:ident { $($key:literal => $action:expr),* $(,)? })*) => {
            cx.bind_keys([$($(KeyBinding::new($key, $action, Some($context))),*),*])
        };
    }
    cx.bind_keys([
        KeyBinding::new("secondary-q", Quit, None),
        KeyBinding::new("secondary-w", Close, None),
        KeyBinding::new("secondary-m", Minimize, None),
    ]);
    key! {
        WINDOW {
            "secondary-[" => Back, "secondary-]" => Forward, "secondary-r" => Reload,
            "secondary-1" => IconView, "secondary-2" => ListView, "secondary-3" => ColumnView,
            "secondary-4" => GalleryView, "secondary-j" => ViewOption, "secondary-alt-s" => Sidebar,
            "secondary-f" => Find, "secondary-shift-n" => NewFolder, "secondary-i" => Info,
            "secondary-u" => Upload, "secondary-alt-j" => JobPanel, "secondary-," => Setting, "escape" => Leave,
        }
        CONTENT {
            "secondary-up" => Parent, "secondary-down" => Open, "secondary-o" => Open,
            "enter" => Rename, "secondary-y" => QuickLook, "secondary-backspace" => Delete,
            "secondary-c" => Copy, "secondary-v" => Paste, "secondary-alt-v" => MoveHere,
            "secondary-a" => SelectAll, "up" => Up, "down" => Down, "left" => Left,
            "right" => Right, "shift-up" => ExtendUp, "shift-down" => ExtendDown,
            "shift-left" => ExtendLeft, "shift-right" => ExtendRight, "home" => First,
            "end" => Last, "pageup" => PageUp, "pagedown" => PageDown,
        }
        BUSY { "escape" => Leave }
    };
    match host {
        Host::Mac => key! { CONTENT { "alt-up" => First, "alt-down" => Last } },
        Host::Windows => key! {
            WINDOW {
                "f5" => Reload, "alt-left" => Back, "alt-right" => Forward,
                "secondary-shift-u" => UploadFolder,
            }
            CONTENT { "f2" => Rename, "delete" => Delete, "alt-up" => Parent }
        },
    }
}

/// The menu bar of a Mac. GPUI draws none on Windows, so the window's menu button opens the same list there.
/// `sold` says whether this copy may lead to the page that sells Find3r.
pub fn menu(host: Host, sold: bool) -> Vec<Menu> {
    let menu = |name: &'static str, items| Menu {
        name: name.into(),
        items,
    };
    let mac = host == Host::Mac;
    let mut file = vec![
        MenuItem::action("New Folder", NewFolder),
        MenuItem::action("New Remote…", NewRemote),
        MenuItem::action("Open", Open),
        MenuItem::separator(),
    ];
    file.extend(
        upload(host)
            .into_iter()
            .map(|(name, action)| MenuItem::Action {
                name: name.into(),
                action,
                os_action: None,
            }),
    );
    file.extend([
        MenuItem::action("Download To…", Download),
        MenuItem::separator(),
        MenuItem::action("Get Info", Info),
        MenuItem::action("Rename", Rename),
        MenuItem::action("Quick Look", QuickLook),
        MenuItem::separator(),
        MenuItem::action("Delete…", Delete),
        MenuItem::separator(),
    ]);
    let setting = || MenuItem::action(word().open.as_str(), Setting);
    if mac {
        file.push(MenuItem::action("Close Window", Close));
    } else {
        file.extend([
            setting(),
            MenuItem::separator(),
            MenuItem::action("Exit", Quit),
        ]);
    }
    let mut edit = vec![
        MenuItem::action("Copy", Copy),
        MenuItem::action("Paste", Paste),
        MenuItem::action("Move Items Here", MoveHere),
        MenuItem::separator(),
        MenuItem::action("Select All", SelectAll),
        MenuItem::action("Filter", Find),
    ];
    let mut list = Vec::new();
    if mac {
        // It acts on the field with the keyboard. A menu in the window acts on the list.
        edit.insert(0, MenuItem::os_action("Cut", input::Cut, OsAction::Cut));
        list.push(menu(
            "Find3r",
            vec![
                MenuItem::action("About Find3r", About),
                MenuItem::separator(),
                setting(),
                MenuItem::separator(),
                MenuItem::os_submenu("Services", SystemMenuType::Services),
                MenuItem::separator(),
                MenuItem::action("Quit Find3r", Quit),
            ],
        ));
    }
    list.extend([
        menu("File", file),
        menu("Edit", edit),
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
                MenuItem::action(host.pick("Zoom", "Maximize or Restore"), Zoom),
                MenuItem::separator(),
                MenuItem::action("Restart Service", Restart),
            ],
        ),
    ]);
    let mut help = vec![MenuItem::action(support().help.as_str(), GetHelp)];
    if sold {
        help.push(MenuItem::action(support().buy.as_str(), Buy));
    }
    list.push(menu("Help", help));
    list
}

/// The commands that choose what to upload. The dialog of macOS takes files and folders alike. The one of Windows takes
/// nothing but folders as soon as it may choose any.
pub fn upload(host: Host) -> Vec<(&'static str, Box<dyn Action>)> {
    match host {
        Host::Mac => vec![("Upload…", Box::new(Upload))],
        Host::Windows => vec![
            ("Upload Files…", Box::new(Upload)),
            ("Upload Folder…", Box::new(UploadFolder)),
        ],
    }
}

#[cfg(test)]
mod test {
    use super::{Feature, GAP, GESTURE, Host, MAP};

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
    fn the_last_menu_helps_and_sells_only_what_is_for_sale() {
        for host in [Host::Mac, Host::Windows] {
            let of = |sold| {
                let menu = super::menu(host, sold).pop().unwrap();
                assert_eq!(menu.name.as_ref(), "Help");
                let name = |item| match item {
                    super::MenuItem::Action { name, .. } => name.to_string(),
                    _ => unreachable!(),
                };
                menu.items.into_iter().map(name).collect::<Vec<_>>()
            };
            assert_eq!(of(false), ["Get Help"]);
            assert_eq!(of(true), ["Get Help", "Buy Find3r"]);
        }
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
        // Each platform names the list of its gaps, because the two of this window share one.
        let text = include_str!("../../../../shared/config/feature.config.ts");
        let own = Host::OWN.pick("[Platform.MAC]: ", "[Platform.WINDOWS]: ");
        let list = text.split_once(own).unwrap().1.lines().next().unwrap();
        let start = format!("const {} = {{", list.trim_end_matches(','));
        let gap = text.split_once(&start).unwrap().1;
        let gap = gap.split_once("\n}").unwrap().0;
        let gap: Vec<_> = gap
            .split("[Feature.")
            .skip(1)
            .filter_map(|part| part.split_once(']'))
            .map(|(name, _)| name.to_lowercase().replace('_', "-"))
            .collect();
        assert_eq!(GAP.iter().map(name).collect::<Vec<_>>(), gap);
    }
}
