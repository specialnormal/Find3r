//! Plays the scenarios that both apps must pass, with this window's own keys, buttons and menus, and tells what can
//! then be seen. It does not judge: `cmd/parity-check.bun.ts` does. `app/parity/README.md` is its contract.
mod common;
use common::{helper_at, stage::Stage, wait};
use find3r_gpui::{
    contract::{JobAction, JobState, ViewMode},
    finder::{Catalog, Finder, Report},
    gallery,
    host::Host,
    state::place::Place,
    view::{
        look::Scene,
        menu::{Entry, Kind},
        sheet::Sheet,
    },
};
use gpui::{
    Bounds, ExternalPaths, FileDropEvent, Modifiers, MouseButton, MouseDownEvent, MouseUpEvent,
    Pixels, Point, Task, TestAppContext, point, px, size,
};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::{
    cell::RefCell,
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    rc::Rc,
    sync::{
        Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};

// The part of `cmd/parity.ts` that a player needs. Whatever it does not know does not decode.

#[derive(Deserialize)]
struct File {
    scenario: Vec<Scenario>,
}
#[derive(Deserialize)]
struct Scenario {
    name: String,
    start: Value,
    act: Vec<Act>,
}
#[derive(Deserialize)]
struct Act {
    r#do: Vec<Gesture>,
}
#[derive(Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "kebab-case")]
enum Command {
    Open,
    OpenApp,
    Parent,
    Back,
    Forward,
    Reload,
    ReloadBucket,
    OpenRemote,
    LoadMore,
    Reconnect,
    CheckAgain,
    Sidebar,
    ViewIcon,
    ViewList,
    ViewColumn,
    ViewGallery,
    ViewOption,
    Search,
    SearchPrefix,
    SelectAll,
    NewFolder,
    Rename,
    Delete,
    Copy,
    Paste,
    Move,
    Upload,
    UploadFolder,
    Download,
    Look,
    Info,
    JobPanel,
    JobDetail,
    Cancel,
    Resume,
    Dismiss,
    Reselect,
    RemoteAdd,
    RemoteEdit,
    RemoteRemove,
    Setting,
    UpdateCheck,
    UpdateDaily,
    ReportSend,
    CacheClear,
    SignIn,
    Quit,
}
#[derive(Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "kebab-case")]
enum Route {
    Key,
    Toolbar,
    Context,
}
#[derive(Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "kebab-case")]
enum Hold {
    Shift,
    Command,
    Option,
}
#[derive(Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "kebab-case")]
enum Spot {
    Row,
    Column,
    Bucket,
    Step,
}
#[derive(Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "kebab-case")]
enum Choice {
    Sort,
    Order,
    Group,
    IconSize,
    ItemInfo,
    Detail,
}
#[derive(Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "kebab-case")]
enum Field {
    Name,
    Filter,
    Region,
    AccessKey,
    SecretKey,
    Password,
}
#[derive(Deserialize)]
struct Local {
    name: String,
    text: String,
}
#[derive(Deserialize)]
struct Target {
    spot: Spot,
    name: String,
}
#[derive(Deserialize)]
#[serde(tag = "_tag")]
enum Gesture {
    Press {
        command: Command,
        by: Option<Route>,
        on: Option<String>,
        #[serde(default)]
        file: Vec<Local>,
        #[serde(default)]
        attempt: bool,
    },
    Choose {
        menu: Choice,
        item: String,
        by: Option<Route>,
        #[serde(default)]
        quick: bool,
    },
    Click {
        row: String,
        #[serde(default)]
        hold: Vec<Hold>,
    },
    DoubleClick {
        row: String,
    },
    ClickEmpty,
    ClickPlace {
        spot: Spot,
        name: String,
    },
    Key {
        key: String,
        #[serde(default)]
        hold: Vec<Hold>,
    },
    Type {
        text: String,
    },
    Fill {
        field: Field,
        text: String,
    },
    Submit,
    Agree,
    #[serde(rename_all = "camelCase")]
    Answer {
        choice: String,
        every_item: bool,
    },
    Drag {
        row: Vec<String>,
        onto: Target,
        #[serde(default)]
        hold: Vec<Hold>,
        #[serde(default)]
        early: bool,
    },
    DropFile {
        file: Vec<Local>,
        onto: Option<Target>,
    },
    Rest {
        millis: u64,
    },
    Arrive,
    Check {
        answer: bool,
    },
    Lose,
    Regain,
    Restart,
}

/// Nobody can do this here: there is no such control, or it is disabled.
struct Missing;
type Done = Result<(), Missing>;

/// What the file chooser was asked for, and what it answers next.
#[derive(Default)]
struct Chooser {
    answer: Vec<PathBuf>,
    file: bool,
    folder: bool,
}

/// The parts of the window with a fixed name.
const PART: [&str; 23] = [
    "strip",
    "pane-0",
    "title-0",
    "message",
    "check-again",
    "restart",
    "cancel",
    "done",
    "save",
    "view-option",
    "field-Rename",
    "add-remote",
    "close-job",
    "look-image",
    "look-text",
    "look-pdf",
    "look-audio",
    "look-video",
    "look-icon",
    "large-image",
    "large-text",
    "sort-menu",
    "group-menu",
];
/// The buttons of a job.
const ACTION: [(&str, JobAction); 5] = [
    ("Cancel", JobAction::Cancel),
    ("Resume", JobAction::Resume),
    ("Dismiss", JobAction::Dismiss),
    ("Replace", JobAction::Resolve),
    ("Reselect", JobAction::Reselect),
];

struct Player {
    stage: Stage,
    /// Holds this scenario's files: the link to the helper, its start and what a person uploads.
    folder: PathBuf,
    program: PathBuf,
    chooser: Rc<RefCell<Chooser>>,
    /// What was on the screen when the player last looked at all of it.
    glance: Option<HashMap<String, Option<Bounds<Pixels>>>>,
}

/// The scenarios name a Mac's keys. On Windows, Control does what Command and, for a drag, Option do.
fn held(hold: &[Hold]) -> Modifiers {
    let shift = hold.contains(&Hold::Shift);
    let (command, option) = (hold.contains(&Hold::Command), hold.contains(&Hold::Option));
    match Host::OWN {
        Host::Mac => Modifiers {
            shift,
            platform: command,
            alt: option,
            ..Modifiers::default()
        },
        Host::Windows | Host::Linux => Modifiers {
            shift,
            control: command || option,
            ..Modifiers::default()
        },
    }
}
/// The key of a command, for those that have one. Where the system has a key of its own, that one is tried.
fn key(command: Command) -> Option<&'static str> {
    let host = Host::OWN;
    Some(match command {
        Command::Open => "secondary-down",
        Command::Parent => host.pick("secondary-up", "alt-up"),
        Command::Back => host.pick("secondary-[", "alt-left"),
        Command::Forward => host.pick("secondary-]", "alt-right"),
        Command::Reload => host.pick("secondary-r", "f5"),
        Command::Sidebar => "secondary-alt-s",
        Command::ViewIcon => "secondary-1",
        Command::ViewList => "secondary-2",
        Command::ViewColumn => "secondary-3",
        Command::ViewGallery => "secondary-4",
        Command::ViewOption => "secondary-j",
        Command::Search => "secondary-f",
        Command::SelectAll => "secondary-a",
        Command::NewFolder => "secondary-shift-n",
        Command::Rename => host.pick("enter", "f2"),
        Command::Delete => host.pick("secondary-backspace", "delete"),
        Command::Copy => "secondary-c",
        Command::Paste => "secondary-v",
        Command::Move => "secondary-alt-v",
        Command::Upload => "secondary-u",
        Command::UploadFolder => host.pick("secondary-u", "secondary-shift-u"),
        Command::Look => "secondary-y",
        Command::Info => "secondary-i",
        Command::JobPanel => "secondary-alt-j",
        Command::Quit => "secondary-q",
        Command::Setting => "secondary-,",
        _ => return None,
    })
}
/// The button of a command that does not belong to a row, a job or a remote.
fn button(command: Command) -> Option<&'static str> {
    Some(match command {
        Command::Back => "back",
        Command::Forward => "forward",
        Command::Sidebar => "sidebar",
        Command::NewFolder => "new-folder",
        Command::Upload | Command::UploadFolder => "upload",
        Command::Download => "download",
        Command::Delete => "delete",
        Command::Info => "info",
        Command::JobPanel => "jobs",
        Command::Search => "find",
        Command::SearchPrefix => "scope-prefix",
        Command::LoadMore => "more",
        Command::Reconnect => "restart",
        Command::CheckAgain => "check-again",
        Command::RemoteAdd => "add-remote",
        Command::UpdateCheck => "check-update",
        Command::CacheClear => "clear-cache",
        _ => return None,
    })
}
/// The words of a command in a toolbar menu or a context menu.
fn word(command: Command) -> Option<&'static str> {
    Some(match command {
        Command::ViewIcon => "as Icons",
        Command::ViewList => "as List",
        Command::ViewColumn => "as Columns",
        Command::ViewGallery => "as Gallery",
        Command::Open => "Open",
        Command::Look => "Quick Look",
        Command::Info => "Get Info",
        Command::Rename => "Rename",
        Command::Copy => "Copy",
        Command::Paste => "Paste",
        Command::Move => "Move",
        Command::Download => "Download",
        Command::Delete => "Delete",
        Command::NewFolder => "New Folder",
        Command::Upload => "Upload",
        Command::UploadFolder => Host::OWN.pick("Upload", "Upload Folder"),
        Command::Reload => "Reload",
        Command::ViewOption => "Show View Options",
        _ => return None,
    })
}
/// The toolbar button that opens a menu.
fn trigger(kind: Kind) -> &'static str {
    match kind {
        Kind::View => "view-menu",
        Kind::Group => "group-menu",
        Kind::Sort => "sort-menu",
        Kind::Upload => "upload",
        Kind::Main => "menu",
    }
}
/// The words of a choice in the menus.
fn chosen(item: &str) -> &'static str {
    match item {
        "none" => "None",
        "name" => "Name",
        "kind" => "Kind",
        "modified" => "Date Modified",
        "size" => "Size",
        "ascending" => "Ascending",
        "descending" => "Descending",
        other => panic!("nobody can choose {other}"),
    }
}

/// The keys that lead to an entry of an open menu. The first press of Down marks the first line whatever it is, and
/// every further one the next that can be chosen.
fn way(list: &[Entry], word: &str) -> Option<(String, usize)> {
    let at = list
        .iter()
        .position(|entry| entry.name().starts_with(word))?;
    let able = |entry: &Entry| match entry {
        Entry::Item { able, .. } => *able,
        Entry::Line => false,
        Entry::Sub { .. } => true,
    };
    if !able(&list[at]) {
        return None;
    }
    let count = 1 + list[1..=at].iter().filter(|entry| able(entry)).count();
    Some((["down"].repeat(count).join(" "), at))
}

impl Player {
    fn new(at: usize, scenario: &Scenario, cx: &mut TestAppContext) -> Self {
        let folder =
            std::env::temp_dir().join(format!("find3r-parity-{}-{at}", std::process::id()));
        let _ = fs::remove_dir_all(&folder);
        fs::create_dir_all(&folder).unwrap();
        let start = json!({"desk":scenario.start["desk"],"job":scenario.start["job"]});
        fs::write(folder.join("play.json"), start.to_string()).unwrap();
        let program = folder.join("play.stage");
        helper_at(&program);
        let chooser = Rc::default();
        let stage = Stage::over(program.clone(), cx);
        let mut player = Self {
            stage,
            folder,
            program,
            chooser,
            glance: None,
        };
        player.begin();
        player
    }
    /// The rest of opening a window.
    fn begin(&mut self) {
        // Large enough for every row, so that nothing has to be scrolled.
        self.stage.cx.simulate_resize(size(px(1_900.), px(1_300.)));
        let (chooser, dropped) = (self.chooser.clone(), self.chooser.clone());
        self.stage.finder.update(self.stage.cx, |finder, _| {
            finder.outside.choose = Box::new(move |option, _| {
                let mut chooser = chooser.borrow_mut();
                (chooser.file, chooser.folder) = (option.files, option.directories);
                Task::ready(Some(std::mem::take(&mut chooser.answer)))
            });
            finder.outside.open = Box::new(|_, _| {});
            // Nobody but GPUI can make a drop with files in it.
            finder.outside.dropped =
                Box::new(move |_| std::mem::take(&mut dropped.borrow_mut().answer));
        });
        self.settle();
        // What the window reads to open is not the person's doing.
        self.stage.steer("Done", Value::Null);
    }

    /// Goes on until neither side has anything more to say. Pauses run on the test clock.
    fn settle(&mut self) {
        let end = Instant::now() + Duration::from_secs(20);
        let (mut last, mut quiet) = (Value::Null, 0);
        while quiet < 4 {
            assert!(Instant::now() < end, "it does not settle");
            let reading = self.stage.pass(Duration::from_millis(150));
            if self.stage.read(|finder| finder.dead) {
                return;
            }
            let call = self
                .stage
                .read(|finder| finder.client.service().call("Heard", Value::Null));
            let heard = wait(call).unwrap_or(Value::Null);
            quiet = if heard == last && !reading {
                quiet + 1
            } else {
                0
            };
            last = heard;
        }
        self.stage.cx.run_until_parked();
    }

    // Finding things on the screen

    /// Where things are, from the last glance while there is one.
    fn seen(&mut self, name: &[String]) -> Vec<Option<Bounds<Pixels>>> {
        if let Some(glance) = &self.glance {
            let known: Option<Vec<_>> = name.iter().map(|name| glance.get(name).copied()).collect();
            if let Some(known) = known {
                return known;
            }
        }
        self.stage.seen(name)
    }
    /// Finds everything that may be reported at once, since every question draws the window three times.
    fn glance(&mut self) {
        let name: Vec<String> = self.stage.read(|finder| {
            let mut name: Vec<_> = PART.map(str::to_owned).into();
            for (at, pane) in finder.pane.iter().enumerate() {
                let label = (0..pane.span().len()).map(|span| pane.label(span));
                name.extend(label.map(|label| format!("head-{at}-{label}")));
                for index in 0..pane.listing.count() {
                    name.extend([format!("row-{at}-{index}"), format!("on-{at}-{index}")]);
                    let row = pane.listing.row(index).filter(|_| at == finder.active());
                    let part = [format!("fact-{at}"), "summary".into(), "info".into()];
                    let row = row.map(|row| part.map(|part| format!("{part}-{}", row.name())));
                    name.extend(row.into_iter().flatten());
                }
            }
            name.extend((finder.remote.iter()).map(|remote| format!("remote-{}", remote.name())));
            for catalog in finder.catalog.values() {
                if let Catalog::Ready(bucket) = catalog {
                    name.extend(bucket.iter().map(|one| format!("bucket-{}", one.name)));
                }
            }
            for at in 0..finder.board.job().len() {
                name.push(format!("job-{at}"));
                name.extend(ACTION.map(|(word, _)| format!("{word}-{at}")));
            }
            name
        });
        self.glance = None;
        let seen = self.stage.seen(&name);
        self.glance = Some(name.into_iter().zip(seen).collect());
    }
    fn find(&mut self, name: &str) -> Option<Bounds<Pixels>> {
        self.seen(&[name.to_owned()])[0]
    }
    fn has(&mut self, name: &str) -> bool {
        self.find(name).is_some()
    }
    fn center(&mut self, name: &str) -> Result<Point<Pixels>, Missing> {
        self.find(name).map(|seen| seen.center()).ok_or(Missing)
    }
    fn press(&mut self, name: &str) -> Done {
        let at = self.center(name)?;
        self.click(at, 1, Modifiers::default());
        Ok(())
    }
    fn click(&mut self, position: Point<Pixels>, count: usize, modifiers: Modifiers) {
        for click_count in 1..=count {
            self.stage.cx.simulate_event(MouseDownEvent {
                position,
                modifiers,
                button: MouseButton::Left,
                click_count,
                first_mouse: false,
            });
            self.stage.cx.simulate_event(MouseUpEvent {
                position,
                modifiers,
                button: MouseButton::Left,
                click_count,
            });
        }
        self.stage.cx.run_until_parked();
    }
    fn right_click(&mut self, at: Point<Pixels>) {
        let none = Modifiers::default();
        self.stage
            .cx
            .simulate_mouse_down(at, MouseButton::Right, none);
        self.stage
            .cx
            .simulate_mouse_up(at, MouseButton::Right, none);
        self.stage.cx.run_until_parked();
    }
    fn key(&mut self, key: &str) {
        self.stage.key(key);
        self.stage.cx.run_until_parked();
    }

    /// A row by its name, first in the pane with the keyboard.
    fn row(&mut self, name: &str) -> Result<Point<Pixels>, Missing> {
        let (active, count) = self
            .stage
            .read(|finder| (finder.active(), finder.pane.len()));
        let mut order: Vec<_> = (0..count).rev().collect();
        order.sort_by_key(|at| *at != active);
        let order: Vec<_> = order
            .into_iter()
            .map(|at| format!("name-{at}-{name}"))
            .collect();
        let seen = self.seen(&order).into_iter().flatten().next();
        seen.map(|seen| seen.center()).ok_or(Missing)
    }
    /// The space after the rows, of the column that is named or has the keyboard.
    fn empty(&mut self, column: Option<&str>) -> Result<Point<Pixels>, Missing> {
        if self.stage.read(Finder::shape) != ViewMode::Column {
            let seen = self.find("content").ok_or(Missing)?;
            // Not so far right that a menu inside a menu would open to the left.
            return Ok(point(seen.center().x, seen.bottom() - px(40.)));
        }
        let at = self.stage.read(|finder| match column {
            None => Some(finder.active()),
            Some(name) => finder.pane.iter().position(|pane| {
                let title = pane.place.as_ref().and_then(Place::title);
                title.as_deref() == Some(name)
            }),
        });
        let seen = self.find(&format!("pane-{}", at.ok_or(Missing)?));
        let seen = seen.ok_or(Missing)?;
        Ok(point(seen.center().x, seen.bottom() - px(30.)))
    }
    fn step(&mut self, name: &str) -> Result<Point<Pixels>, Missing> {
        let step: Vec<_> = (0..8).map(|at| format!("step-{at}-{name}")).collect();
        let seen = self.seen(&step).into_iter().flatten().next();
        seen.map(|seen| seen.center()).ok_or(Missing)
    }
    fn spot(&mut self, spot: Spot, name: &str) -> Result<Point<Pixels>, Missing> {
        match spot {
            Spot::Row => self.row(name),
            Spot::Column => self.empty(Some(name)),
            Spot::Bucket => self.center(&format!("bucket-{name}")),
            Spot::Step => self.step(name),
        }
    }

    // Menus

    /// Takes an entry of the menu that has just opened, by the keyboard.
    fn take(&mut self, list: &[Entry], word: &str) -> Done {
        let Some((way, _)) = way(list, word) else {
            self.key("escape");
            return Err(Missing);
        };
        self.key(&way);
        self.key("enter");
        Ok(())
    }
    fn by_toolbar(&mut self, kind: Kind, word: &str) -> Done {
        let list = self.stage.read(|finder| finder.menu(kind));
        self.press(trigger(kind))?;
        self.take(&list, word)
    }
    /// The entries of a toolbar menu that are drawn with a tick. Nothing while the menu cannot be opened without
    /// taking the keyboard from a field or a question.
    fn ticked(&mut self, kind: Kind) -> Vec<String> {
        let finder = self.stage.finder.clone();
        let free = self.stage.cx.update(|window, cx| {
            let finder = finder.read(cx);
            finder.focus.is_focused(window) && !finder.busy() && finder.look.is_none()
        });
        if !free || self.press(trigger(kind)).is_err() {
            return Vec::new();
        }
        let name: Vec<_> = self.stage.read(|finder| {
            let list = finder.menu(kind);
            let name = list.iter().map(|entry| entry.name().to_owned());
            name.filter(|name| !name.is_empty()).collect()
        });
        let selector: Vec<_> = name.iter().map(|name| format!("tick-{name}")).collect();
        let seen = self.stage.seen_in_menu(&selector);
        self.key("escape");
        let tick = name.into_iter().zip(seen);
        tick.filter_map(|(name, seen)| {
            seen?;
            Some(match name.as_str() {
                "Date Modified" => "modified".into(),
                name => name.to_lowercase(),
            })
        })
        .collect()
    }
    /// From the menu of a row, or of the empty space. `sub` names the menu inside it.
    fn by_context(&mut self, on: Option<&str>, sub: Option<&str>, word: &str) -> Done {
        let at = match on {
            Some(name) => self.row(name)?,
            None => self.empty(None)?,
        };
        self.right_click(at);
        let list = self.stage.read(Finder::context_menu);
        let Some(sub) = sub else {
            return self.take(&list, word);
        };
        let (down, at) = way(&list, sub).ok_or(Missing)?;
        let Entry::Sub { list: inner, .. } = &list[at] else {
            return Err(Missing);
        };
        self.key(&down);
        // Opens it with its first line marked.
        self.key("right");
        let (down, _) = way(inner, word).ok_or(Missing)?;
        let further = down.strip_prefix("down").unwrap_or_default().trim_start();
        if !further.is_empty() {
            self.key(further);
        }
        self.key("enter");
        Ok(())
    }
    /// Edit, Reload Buckets and Remove, in this order.
    fn by_remote(&mut self, on: Option<&str>, at: usize) -> Done {
        let spot = self.center(&format!("remote-{}", on.ok_or(Missing)?))?;
        self.right_click(spot);
        self.key(&["down"].repeat(at).join(" "));
        self.key("enter");
        Ok(())
    }

    // Gestures

    fn local(&self, file: &[Local]) -> Vec<PathBuf> {
        let mut top = Vec::new();
        for Local { name, text } in file {
            let path = self.folder.join("local").join(name);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, text).unwrap();
            let first = Path::new(name).components().next().unwrap();
            top.push(self.folder.join("local").join(first));
        }
        top.dedup();
        top
    }
    /// The button of one job in the panel, which has to be open for that.
    fn on_job(&mut self, on: Option<&str>, word: &str) -> Done {
        let name = on.ok_or(Missing)?;
        if !self.has("close-job") {
            self.press("jobs")?;
        }
        let at = self
            .stage
            .read(|finder| finder.board.job().iter().position(|job| job.label == name));
        self.press(&format!("{word}-{}", at.ok_or(Missing)?))
    }

    fn command(
        &mut self,
        command: Command,
        by: Option<Route>,
        on: Option<&str>,
        file: &[Local],
    ) -> Done {
        self.chooser.borrow_mut().answer = match command {
            Command::Download => vec![self.folder.clone()],
            _ => self.local(file),
        };
        match command {
            Command::OpenRemote => {
                return self.press(&format!("remote-{}", on.ok_or(Missing)?));
            }
            Command::RemoteEdit => return self.by_remote(on, 1),
            Command::ReloadBucket => return self.by_remote(on, 2),
            Command::RemoteRemove => return self.by_remote(on, 3),
            Command::Cancel => return self.on_job(on, "Cancel"),
            Command::Resume => return self.on_job(on, "Resume"),
            Command::Dismiss => return self.on_job(on, "Dismiss"),
            Command::JobDetail => return self.on_job(on, "Details"),
            Command::Reselect => return self.on_job(on, "Reselect"),
            Command::SignIn => return self.press("sign-in"),
            Command::UpdateDaily | Command::ReportSend => {
                let name = if command == Command::ReportSend {
                    "send"
                } else {
                    "daily"
                };
                let seen = self.find(name).ok_or(Missing)?;
                let at = seen.origin + point(px(8.), seen.size.height / 2.);
                self.click(at, 1, Modifiers::default());
                return Ok(());
            }
            Command::OpenApp => {
                let name = if self.has("look-open") {
                    "look-open"
                } else {
                    "large-open"
                };
                return self.press(name);
            }
            _ => {}
        }
        if by == Some(Route::Context) || (by.is_none() && on.is_some()) {
            return self.by_context(on, None, word(command).ok_or(Missing)?);
        }
        let named = button(command).filter(|_| by != Some(Route::Key));
        let keyed = key(command).filter(|_| by != Some(Route::Toolbar));
        let upload = matches!(command, Command::Upload | Command::UploadFolder);
        match (keyed, named) {
            (Some(key), _) => self.key(key),
            // Two commands share the button where one dialog cannot do both.
            (None, Some(_)) if upload && Host::OWN != Host::Mac => {
                self.by_toolbar(Kind::Upload, word(command).ok_or(Missing)?)?
            }
            (None, Some(name)) => self.press(name)?,
            (None, None) => self.by_toolbar(Kind::View, word(command).ok_or(Missing)?)?,
        }
        // It counts only if the panel lets such things be chosen.
        let chooser = self.chooser.borrow();
        match command {
            Command::Upload if !chooser.file => Err(Missing),
            Command::UploadFolder if !chooser.folder => Err(Missing),
            _ => Ok(()),
        }
    }
    fn choose(&mut self, menu: Choice, item: &str, by: Option<Route>) -> Done {
        let (kind, sub) = match menu {
            Choice::Sort | Choice::Order => (Kind::Sort, "Sort By"),
            Choice::Group => (Kind::Group, "Group By"),
            Choice::IconSize => return self.press(&format!("size-{item}")),
            Choice::ItemInfo | Choice::Detail => {
                let style = self.stage.read(|finder| finder.style);
                let (name, now) = match menu {
                    Choice::ItemInfo => ("item-info", style.item_info),
                    _ => ("detail", style.detail),
                };
                let seen = self.find(name).ok_or(Missing)?;
                if now != (item == "on") {
                    let at = seen.origin + point(px(8.), seen.size.height / 2.);
                    self.click(at, 1, Modifiers::default());
                }
                return Ok(());
            }
        };
        if by == Some(Route::Context) {
            self.by_context(None, Some(sub), chosen(item))
        } else {
            self.by_toolbar(kind, chosen(item))
        }
    }
    fn fill(&mut self, field: Field, text: &str) -> Done {
        let name = match field {
            Field::Name => ["field-Rename", "field-Folder", "field-Name"]
                .into_iter()
                .find(|name| self.has(name))
                .ok_or(Missing)?,
            Field::Filter => "field-Filter",
            Field::Region => "field-Region",
            Field::AccessKey => "field-Access key",
            Field::SecretKey => "field-Secret key",
            Field::Password => "field-Password",
        };
        self.press(name)?;
        self.key("secondary-a backspace");
        self.stage.cx.simulate_input(text);
        Ok(())
    }
    fn agree(&mut self) -> Done {
        for name in ["confirm", "remove"] {
            if self.has(name) {
                return self.press(name);
            }
        }
        Ok(())
    }
    fn answer(&mut self, choice: &str, every: bool) -> Done {
        let at = self.stage.read(|finder| {
            let waits = |job: &find3r_gpui::contract::Job| job.state == JobState::Waiting;
            finder.board.job().iter().position(waits)
        });
        let at = at.ok_or(Missing)?;
        if !self.has("close-job") {
            self.press("jobs")?;
        }
        if every {
            self.press(&format!("every-{at}"))?;
        }
        self.press(&format!(
            "{}-{at}",
            match choice {
                "replace" => "Replace",
                "skip" => "Skip",
                _ => "Keep Both",
            }
        ))
    }
    fn drag(&mut self, row: &[String], onto: &Target, hold: &[Hold], early: bool) -> Done {
        let (first, more) = row.split_first().ok_or(Missing)?;
        if !more.is_empty() {
            let at = self.row(first)?;
            self.click(at, 1, Modifiers::default());
            for name in more {
                let at = self.row(name)?;
                self.click(at, 1, held(&[Hold::Command]));
            }
        }
        let from = self.row(first)?;
        let to = self.spot(onto.spot, &onto.name)?;
        let held = held(hold);
        let first = if early { held } else { Modifiers::default() };
        let cx = &mut self.stage.cx;
        cx.simulate_mouse_down(from, MouseButton::Left, first);
        cx.simulate_mouse_move(from + point(px(9.), px(3.)), MouseButton::Left, first);
        cx.simulate_mouse_move(to, MouseButton::Left, held);
        cx.simulate_mouse_move(to + point(px(1.), px(0.)), MouseButton::Left, held);
        cx.run_until_parked();
        cx.simulate_mouse_up(to, MouseButton::Left, held);
        Ok(())
    }

    fn make(&mut self, gesture: &Gesture, cx: &mut TestAppContext) -> Done {
        match gesture {
            Gesture::Press {
                command,
                by,
                on,
                file,
                attempt,
            } => {
                let done = self.command(*command, *by, on.as_deref(), file);
                if !attempt {
                    done?;
                }
            }
            Gesture::Choose {
                menu,
                item,
                by,
                quick,
            } => {
                self.choose(*menu, item, *by)?;
                if *quick {
                    return Ok(());
                }
            }
            Gesture::Click { row, hold } => {
                let at = self.row(row)?;
                self.click(at, 1, held(hold));
            }
            Gesture::DoubleClick { row } => {
                let at = self.row(row)?;
                self.click(at, 2, Modifiers::default());
            }
            Gesture::ClickEmpty => {
                let at = self.empty(None)?;
                self.click(at, 1, Modifiers::default());
            }
            Gesture::ClickPlace { spot, name } => {
                let at = self.spot(*spot, name)?;
                self.click(at, 1, Modifiers::default());
            }
            Gesture::Key { key, hold } => {
                let mut full = String::new();
                for hold in hold {
                    full += match hold {
                        Hold::Shift => "shift-",
                        Hold::Command => "secondary-",
                        Hold::Option => "alt-",
                    };
                }
                self.key(&(full + key));
            }
            Gesture::Type { text } => self.stage.cx.simulate_input(text),
            Gesture::Fill { field, text } => self.fill(*field, text)?,
            Gesture::Submit => {
                let name = if self.has("create") { "create" } else { "save" };
                self.press(name)?;
            }
            Gesture::Agree => self.agree()?,
            Gesture::Answer { choice, every_item } => self.answer(choice, *every_item)?,
            Gesture::Drag {
                row,
                onto,
                hold,
                early,
            } => self.drag(row, onto, hold, *early)?,
            Gesture::DropFile { file, onto } => {
                let position = match onto {
                    Some(onto) => self.spot(onto.spot, &onto.name)?,
                    None => self.empty(None)?,
                };
                self.chooser.borrow_mut().answer = self.local(file);
                let paths = ExternalPaths::default();
                let cx = &mut self.stage.cx;
                cx.simulate_event(FileDropEvent::Entered { position, paths });
                cx.simulate_event(FileDropEvent::Pending { position });
                cx.simulate_event(FileDropEvent::Submit { position });
            }
            Gesture::Rest { millis } => self
                .stage
                .cx
                .executor()
                .advance_clock(Duration::from_millis(*millis)),
            Gesture::Arrive => {
                self.stage.steer("Arrive", Value::Null);
            }
            Gesture::Check { answer: true } => {
                self.stage.steer("Flush", Value::Null);
            }
            Gesture::Check { answer: false } => {
                self.stage.steer("Stall", json!("ListingCheck"));
            }
            Gesture::Lose => {
                fs::rename(&self.program, self.folder.join("away")).unwrap();
                let call = self
                    .stage
                    .read(|finder| finder.client.service().call("Crash", Value::Null));
                assert!(wait(call).is_err());
                self.stage.until("the loss", |finder| finder.dead);
            }
            Gesture::Regain => {
                fs::rename(self.folder.join("away"), &self.program).unwrap();
            }
            Gesture::Restart => {
                self.stage.cx.update(|window, _| window.remove_window());
                self.stage.cx.run_until_parked();
                self.stage = Stage::window(self.program.clone(), cx);
                self.begin();
                return Ok(());
            }
        }
        self.settle();
        Ok(())
    }

    // Looking

    /// The candidates that are drawn, each under its own name.
    fn drawn(&mut self, part: &str, list: impl IntoIterator<Item = String>) -> Vec<String> {
        let list: Vec<_> = list.into_iter().collect();
        let selector: Vec<_> = list.iter().map(|name| format!("{part}-{name}")).collect();
        let seen = self.seen(&selector).into_iter();
        let list = list
            .into_iter()
            .zip(seen)
            .filter(|(_, seen)| seen.is_some());
        list.map(|(name, _)| name).collect()
    }
    fn pane(&mut self, at: usize) -> Value {
        let (label, name, shape) = self.stage.read(|finder| {
            let pane = &finder.pane[at];
            let label: Vec<_> = (0..pane.span().len())
                .map(|span| pane.label(span).to_owned())
                .collect();
            let name: Vec<_> = (0..pane.listing.count())
                .map(|index| pane.listing.row(index).map(|row| row.name().to_owned()))
                .collect();
            (label, name, finder.shape())
        });
        let mut line: Vec<_> = label
            .into_iter()
            .map(|label| (format!("head-{at}-{label}"), json!({"header":label})))
            .collect();
        let row = name.into_iter().enumerate();
        line.extend(
            row.filter_map(|(index, name)| {
                Some((format!("row-{at}-{index}"), json!({"row":name?})))
            }),
        );
        let selector: Vec<_> = line.iter().map(|(selector, _)| selector.clone()).collect();
        let seen = self.seen(&selector).into_iter();
        let mut line: Vec<_> = line
            .into_iter()
            .zip(seen)
            .filter_map(|((_, line), seen)| Some((seen?.origin, line)))
            .collect();
        // As a person reads: the strip of the gallery along, everything else line by line.
        line.sort_by(|(one, _), (other, _)| {
            let place = |at: &Point<Pixels>| match shape {
                ViewMode::Gallery => (at.x, at.y),
                _ => (at.y, at.x),
            };
            place(one).partial_cmp(&place(other)).unwrap()
        });
        line.into_iter().map(|(_, line)| line).collect()
    }
    /// The rows that are drawn as selected, in whichever pane. What the finder has in mind does not count.
    fn lit(&mut self) -> Vec<String> {
        let row: Vec<_> = self.stage.read(|finder| {
            let pane = finder.pane.iter().enumerate();
            pane.flat_map(|(at, pane)| {
                let row = (0..pane.listing.count()).filter_map(|index| {
                    let name = pane.listing.row(index)?.name().to_owned();
                    Some((format!("on-{at}-{index}"), name))
                });
                row.collect::<Vec<_>>()
            })
            .collect()
        });
        let (selector, name): (Vec<_>, Vec<_>) = row.into_iter().unzip();
        let seen = self.seen(&selector).into_iter();
        seen.zip(name)
            .filter_map(|(seen, name)| seen.map(|_| name))
            .collect()
    }
    /// Which of the parts with a fixed name are drawn, all found with one look.
    fn part(&mut self) -> HashSet<&'static str> {
        let seen = self.seen(&PART.map(str::to_owned)).into_iter();
        let seen = PART.into_iter().zip(seen);
        seen.filter_map(|(name, seen)| seen.map(|_| name)).collect()
    }
    fn preview(&mut self, part: &HashSet<&str>) -> Value {
        let text = |line: &[gpui::SharedString]| json!(line.join("\n"));
        let kind = |place: &str| {
            ["image", "text", "pdf", "audio", "video"]
                .into_iter()
                .find(|kind| part.contains(format!("{place}-{kind}").as_str()))
                .unwrap_or("none")
        };
        if part
            .iter()
            .any(|name| name.starts_with("look-") && *name != "look-open")
        {
            let (name, text) = self.stage.read(|finder| {
                let look = finder.look.as_ref().unwrap();
                let name = look.row.as_ref().map(|row| row.name().to_owned());
                match &look.scene {
                    Scene::Text { line, .. } => (name, text(line)),
                    _ => (name, Value::Null),
                }
            });
            return json!({"name":name,"kind":kind("look"),"text":text});
        }
        if part.contains("strip") && self.stage.read(|finder| finder.large.is_some()) {
            let (name, text) = self.stage.read(|finder| {
                let large = finder.large.as_ref().unwrap();
                let name = large.row.name().to_owned();
                match &large.stage {
                    gallery::Stage::Text { line, .. } => (name, text(line)),
                    _ => (name, Value::Null),
                }
            });
            return json!({"name":name,"kind":kind("large"),"text":text});
        }
        Value::Null
    }
    fn look(&mut self) -> Value {
        self.glance();
        let part = self.part();
        let has = |name: &str| part.contains(name);
        let mut seen = Map::new();
        let mut put = |part: &str, value: Value| seen.insert(part.into(), value);
        let step = self.stage.read(|finder| {
            let Some(place) = finder.place() else {
                return Vec::new();
            };
            let remote = finder.remote.iter().find(|one| one.id() == place.remote);
            let mut step: Vec<_> = remote
                .map(|one| one.name().to_owned())
                .into_iter()
                .collect();
            step.extend(place.trail().into_iter().map(|(name, _)| name));
            step
        });
        let selector: Vec<_> = step
            .iter()
            .enumerate()
            .map(|(at, name)| format!("step-{at}-{name}"))
            .collect();
        let drawn = self.seen(&selector);
        let place = step
            .into_iter()
            .zip(drawn)
            .filter(|(_, seen)| seen.is_some());
        put("place", place.map(|(name, _)| name).collect());

        let view = if has("strip") {
            "gallery"
        } else if has("pane-0") {
            "column"
        } else if has("title-0") {
            "list"
        } else {
            "icon"
        };
        put("view", json!(view));
        if view == "icon"
            && let Some(cell) = self.find("row-0-0")
        {
            let size = match f32::from(cell.size.width) {
                ..100. => "small",
                ..130. => "medium",
                _ => "large",
            };
            put("iconSize", json!(size));
        }

        // The first column holds the buckets of the remote, unless they are all there is.
        let (count, active, root) = self.stage.read(|finder| {
            let root = finder.pane[0].location().is_none();
            (finder.pane.len(), finder.active(), root)
        });
        let skip = usize::from(view == "column" && root && count > 1);
        let pane: Vec<_> = (skip..count).map(|at| self.pane(at)).collect();
        put("pane", json!(pane));
        put("active", json!(active.saturating_sub(skip)));
        put("selection", json!(self.lit()));
        let all = self.stage.name();
        let fact = self.drawn(&format!("fact-{active}"), all.clone());
        put("itemInfo", json!(fact));
        for (part, selector) in [("detail", "summary"), ("info", "info")] {
            let one = self.drawn(selector, all.clone());
            put(part, json!(one.first()));
        }
        put("preview", self.preview(&part));

        let mut note = Vec::new();
        if has("message") && self.stage.read(|finder| finder.pane().empty()) {
            note.push("empty");
        }
        let status = self.stage.read(Finder::status).0.to_lowercase();
        if status.contains("so far") || status.contains("the first") {
            note.push("partial");
        }
        if status.contains("groups appear") {
            note.push("group-later");
        }
        if has("restart") {
            note.push("away");
        }
        if has("check-again") {
            note.push("unsure");
        }
        put("note", json!(note));

        let asked = self.stage.read(|finder| match &finder.sheet {
            Some(Sheet::Plan(_)) => Some("plan"),
            Some(Sheet::Folder { .. }) => Some("new-folder"),
            Some(Sheet::Remove { .. }) => Some("remote-remove"),
            Some(Sheet::Quit { .. }) => Some("quit"),
            Some(Sheet::Setting) => Some("setting"),
            None => None,
        });
        // Every question has a way out, so it is on the screen if that is.
        let asked = asked.filter(|_| has("cancel") || has("done"));
        let dialog = asked.or_else(|| {
            [
                ("save", "remote"),
                ("look-image", "look"),
                ("look-text", "look"),
                ("look-pdf", "look"),
                ("look-audio", "look"),
                ("look-video", "look"),
                ("look-icon", "look"),
                ("view-option", "view-option"),
            ]
            .into_iter()
            .find(|(selector, _)| has(selector))
            .map(|(_, name)| name)
        });
        put("dialog", json!(dialog));
        let field = has("field-Rename");
        let rename = self.stage.finder.read_with(self.stage.cx, |finder, cx| {
            let rename = finder.rename.as_ref().filter(|_| field)?;
            Some(rename.input.read(cx).value().to_string())
        });
        put("rename", json!(rename));

        let sidebar = if has("add-remote") {
            let (remote, bucket) = self.stage.read(|finder| {
                let remote = finder.remote.iter().map(|one| one.name().to_owned());
                let open = finder.place().map(|place| &place.remote);
                let bucket = match open.and_then(|open| finder.catalog.get(open)) {
                    Some(Catalog::Ready(bucket)) => {
                        bucket.iter().map(|one| one.name.clone()).collect()
                    }
                    _ => Vec::new(),
                };
                (remote.collect::<Vec<_>>(), bucket)
            });
            let remote = self.drawn("remote", remote);
            let bucket = self.drawn("bucket", bucket);
            json!({"remote":remote,"bucket":bucket})
        } else {
            Value::Null
        };
        put("sidebar", sidebar);

        let mut report = Value::Null;
        let mut panel = Value::Null;
        if has("close-job") {
            let list = self.stage.read(|finder| finder.board.job().to_vec());
            let mut card = Vec::new();
            for (at, job) in list.iter().enumerate() {
                if !self.has(&format!("job-{at}")) {
                    continue;
                }
                let action: Vec<_> = ACTION
                    .into_iter()
                    .filter(|(word, _)| self.has(&format!("{word}-{at}")))
                    .map(|(_, action)| action)
                    .collect();
                card.push(json!({"label":job.label,"state":job.state,"action":action}));
                let name = self
                    .stage
                    .read(|finder| match finder.report.get(&job.job_id) {
                        Some(Report::Ready(report)) => {
                            let name = report.item.iter().map(|item| item.name.clone());
                            Some(name.collect::<Vec<_>>())
                        }
                        _ => None,
                    });
                if let Some(name) = name {
                    report = json!(self.drawn("report", name));
                }
            }
            panel = json!(card);
        }
        put("job", panel);
        put("report", report);
        if !self.stage.read(|finder| finder.dead) {
            put("done", self.stage.steer("Done", Value::Null));
            // Last, because a menu covers what is below it.
            if let [field, order] = self.ticked(Kind::Sort).as_slice() {
                put("sort", json!({"field":field,"order":order}));
            }
            if let [group] = self.ticked(Kind::Group).as_slice() {
                put("group", json!(group));
            }
        }
        self.glance = None;
        Value::Object(seen)
    }
}

/// What is known of a scenario, also when it breaks off.
#[derive(Default)]
struct Played {
    seen: Vec<Value>,
    missing: Option<(usize, usize)>,
}

fn play(at: usize, scenario: &Scenario, played: &Mutex<Played>, cx: &mut TestAppContext) {
    let mut player = Player::new(at, scenario, cx);
    let folder = player.folder.clone();
    'play: for (act, one) in scenario.act.iter().enumerate() {
        for (gesture, one) in one.r#do.iter().enumerate() {
            if player.make(one, cx).is_err() {
                played.lock().unwrap().missing = Some((act, gesture));
                break 'play;
            }
        }
        let seen = player.look();
        played.lock().unwrap().seen.push(seen);
    }
    let _ = fs::remove_dir_all(folder);
}

/// Plays one scenario in an app of its own. A crash or a timeout is part of the report.
fn run(at: usize, scenario: &Scenario) -> Value {
    let played = Mutex::new(Played::default());
    let ended = std::panic::catch_unwind(|| {
        gpui::run_test(
            1,
            &[],
            0,
            &mut |dispatcher, _| {
                let mut cx = TestAppContext::build(dispatcher.clone(), None);
                play(at, scenario, &played, &mut cx);
                cx.executor().forbid_parking();
                cx.quit();
                dispatcher.run_until_parked();
            },
            None,
        )
    });
    let error = ended.err().map(|why| {
        let text = why.downcast_ref::<String>().cloned();
        let text = text.or_else(|| why.downcast_ref::<&str>().map(|text| (*text).to_owned()));
        text.unwrap_or("it crashed".into())
    });
    let played = played
        .into_inner()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let missing = played
        .missing
        .map(|(act, gesture)| json!({"act":act,"gesture":gesture}));
    json!({"scenario":scenario.name,"seen":played.seen,"missing":missing,"error":error})
}

#[test]
fn plays_every_scenario_that_both_apps_must_pass() {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../parity/scenario.json");
    let File { scenario } = serde_json::from_str(&fs::read_to_string(path).unwrap()).unwrap();
    let result: Vec<Mutex<Value>> = scenario.iter().map(|_| Mutex::default()).collect();
    let next = AtomicUsize::new(0);
    std::thread::scope(|scope| {
        for _ in 0..4 {
            scope.spawn(|| {
                loop {
                    let at = next.fetch_add(1, Ordering::Relaxed);
                    let Some(one) = scenario.get(at) else { break };
                    *result[at].lock().unwrap() = run(at, one);
                }
            });
        }
    });
    let result: Vec<_> = result
        .into_iter()
        .map(|one| one.into_inner().unwrap())
        .collect();
    let broken: Vec<_> = result
        .iter()
        .filter(|one| !one["error"].is_null())
        .map(|one| format!("{}: {}", one["scenario"], one["error"]))
        .collect();
    if let Ok(path) = std::env::var("FIND3R_PARITY_REPORT") {
        let run = std::env::var("FIND3R_PARITY_RUN").unwrap_or_default();
        let report =
            json!({"platform":Host::OWN.name("mac", "windows", "linux"),"run":run,"result":result});
        fs::write(path, report.to_string()).unwrap();
    }
    assert!(broken.is_empty(), "{}", broken.join("\n"));
}
