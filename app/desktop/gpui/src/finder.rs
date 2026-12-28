//! The window's controller: every user action and every reply passes through here.
//! Rules about data live in `state`; drawing lives in `view`.
use crate::{
    carry::Carry,
    client::{self, Ask, Client},
    contract::*,
    gallery::Large,
    host::Host,
    native,
    pane::Pane,
    press::{Press, Spot},
    proof::{CHECKING, Freeze, Proof},
    search::Search,
    service::{Death, Service},
    state::{
        history::History,
        job::Board,
        layout::{Layout, Metric, Step},
        listing::{self, PAGE, Row as _},
        place::Place,
        preset,
        seek::Seek,
        selection::Selection,
        setting::{Setting, Why},
        strip::Strip,
        text,
    },
    view::{form::Form, look::Look, sheet::Sheet},
    wire::Failure,
};
use gpui::{prelude::*, *};
use gpui_component::input::{InputEvent, InputState};
use std::{
    collections::{BTreeSet, HashMap},
    ops::Range,
    path::{Path, PathBuf},
    rc::Rc,
    time::{Duration, Instant},
};

pub const LIST_METRIC: Metric = Metric {
    line: 24.,
    head: 24.,
};
/// A line of icons is a whole number of headers tall, so that both scroll in the same steps.
pub fn icon_metric(size: IconSize) -> Metric {
    let line = match size {
        IconSize::Small => 93.,
        IconSize::Medium => 124.,
        IconSize::Large => 155.,
    };
    Metric { line, head: 31. }
}
/// Opening a folder is announced only when it takes longer than this.
const TARDY: Duration = Duration::from_millis(400);
/// Place and look are saved after this long without another change.
const SETTLED: Duration = Duration::from_millis(400);
/// How long quitting may wait for the last save.
const LAST: Duration = Duration::from_millis(300);
pub(crate) const CHANGED: &str = "The listing changed. Select the items again.";

pub enum Catalog {
    Loading,
    Ready(Vec<Bucket>),
    Failed(String),
    /// Common with a key for certain buckets, and naming them helps.
    Denied,
}
impl Catalog {
    /// Why there are no buckets to show.
    fn why(&self) -> Option<&str> {
        match self {
            Self::Loading | Self::Ready(_) => None,
            Self::Failed(why) => Some(why),
            Self::Denied => Some(&preset::word().list_denied),
        }
    }
}

/// Waits a moment for a reply when nothing else is left to run.
fn settle<T>(mut ask: Ask<T>, limit: Duration) {
    let end = Instant::now() + limit;
    let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
    while ask.as_mut().poll(&mut cx).is_pending() && Instant::now() < end {
        std::thread::sleep(Duration::from_millis(2));
    }
}

/// What Copy remembers.
#[derive(Clone)]
pub struct Clip {
    pub source: JobSource,
    /// How many items it stands for. A folder is one.
    pub count: u64,
}

/// The details of one job, asked for by the user.
pub enum Report {
    Loading,
    Ready(JobReport),
    Failed,
}

/// What this window asks of the system it runs on. A test answers instead.
pub struct Outside {
    pub host: Host,
    pub choose: Box<Choose>,
    pub open: Box<OpenFile>,
    /// Shows an address in the browser.
    pub link: Box<OpenLink>,
    /// The files in a drop.
    pub dropped: Box<Dropped>,
    /// Moves the window with the current press.
    pub drag: Rc<dyn Fn(&Window)>,
    /// Whether the system put a title bar of its own around the window. Only Linux may, where some desktops insist.
    pub framed: Box<dyn Fn(&Window) -> bool>,
    /// This program, to be started again as a viewer. None where the system has nothing to read a file with.
    pub viewer: Option<PathBuf>,
}
type Choose = dyn Fn(PathPromptOptions, &mut App) -> Task<Option<Vec<PathBuf>>>;
type OpenFile = dyn Fn(&Path, &mut App);
type OpenLink = dyn Fn(&str, &mut App);
type Dropped = dyn Fn(&ExternalPaths) -> Vec<PathBuf>;
impl Default for Outside {
    fn default() -> Self {
        Self {
            host: Host::OWN,
            choose: Box::new(|option, cx| {
                let path = cx.prompt_for_paths(option);
                cx.spawn(async move |_| path.await.ok()?.ok()?)
            }),
            open: Box::new(|path, cx| cx.open_with_system(path)),
            link: Box::new(|address, cx| cx.open_url(address)),
            dropped: Box::new(|drop| drop.paths().to_vec()),
            drag: Rc::new(native::drag_window),
            framed: Box::new(native::framed),
            viewer: (!cfg!(target_os = "linux"))
                .then(std::env::current_exe)
                .and_then(Result::ok),
        }
    }
}

/// A row to select as soon as it is held here.
pub(crate) enum Await {
    /// The first row there is.
    First,
    Key(String),
    Index {
        revision: u64,
        index: usize,
    },
}

pub struct Rename {
    pub key: String,
    /// What is renamed, whatever the window shows by the time the name is given.
    source: ObjectRef,
    before: String,
    pub input: Entity<InputState>,
    _blur: Subscription,
}

pub enum Detail {
    Loading,
    Ready(Box<ObjectDetail>),
    Failed(String),
}

pub struct Finder {
    program: PathBuf,
    pub client: Client,
    pub dead: bool,
    /// Why it is dead, once it is.
    pub why: Why,
    /// Death watcher, job feed, the daily look. Replaced as one when the helper restarts.
    life: Vec<Task<()>>,

    pub status: Option<AppStatus>,
    pub setting: Setting,
    pub desktop: crate::upgrade::Desktop,
    pub remote: Vec<Remote>,
    pub catalog: HashMap<String, Catalog>,
    /// Counts the requests for buckets.
    bucket_turn: u64,
    /// The request by remote whose buckets are shown. Answers to earlier ones are out of date.
    bucket_heard: HashMap<String, u64>,
    pub expanded: BTreeSet<String>,

    pub history: History<Place>,
    /// Never empty. Each pane is one folder.
    pub pane: Vec<Pane>,
    /// The pane that has the keyboard. Its place is the current one in the history.
    pub(crate) active: usize,
    /// Grows with every pane made, so that late replies can be recognised.
    serial: u64,
    /// How every folder is shown and sorted.
    pub style: DeskLook,
    /// What the search field asks for.
    pub search: Search,
    /// The desk as the helper has it. `None` until it was asked, and nothing is saved before that.
    kept: Option<Desk>,
    /// The next desk to save, once nothing has changed for a while.
    saving: Option<(Desk, Task<()>)>,
    /// Where the window was when it closed, until the remotes are known.
    recalled: Option<Place>,
    /// The window's one selection. It is always about the active pane.
    pub selection: Selection<Row>,
    pub(crate) awaited: Option<Await>,
    /// Grows whenever the user points somewhere else, so that a late reply cannot move the selection.
    aim: u64,
    /// A manifest that was asked for. Until it arrives, what is selected is not known.
    pub(crate) freezing: Option<Freeze>,
    /// The search for a row to select, by its key or the start of its name.
    seeking: Option<Task<()>>,
    pub(crate) proof: Proof,
    /// The selected row to bring back into sight once the check has found it in the new order.
    pub(crate) stay: Option<String>,
    seek: Seek,

    /// A listing is being closed to make room for the active one.
    pub(crate) making: bool,
    /// Widths of the columns that were resized.
    pub(crate) wide: Vec<f32>,
    /// Scrolls the columns sideways, to the active one when `follow` is set.
    pub(crate) side: ScrollHandle,
    pub(crate) follow: bool,
    /// The width the columns had when last drawn.
    pub(crate) room: Pixels,

    pub sidebar: bool,
    pub focus: FocusHandle,
    pub filter: Entity<InputState>,
    pub filtering: bool,
    pub rename: Option<Rename>,
    pub note: Option<String>,

    pub board: Board,
    pub panel: bool,
    pub clip: Option<Clip>,
    pub sheet: Option<Sheet>,
    pub form: Option<Form>,
    /// A question was open when the window was last drawn.
    pub asked: bool,

    pub inspecting: bool,
    pub detail: Option<Detail>,
    detail_task: Option<Task<()>>,
    /// The view options are open.
    pub choosing: bool,
    pub look: Option<Look>,
    pub look_task: Option<Task<()>>,
    /// The large part of the gallery.
    pub large: Option<Large>,
    pub(crate) large_task: Option<Task<()>>,
    /// Rows on their way to another folder.
    pub carry: Option<Carry>,
    /// What an open job report says, by job.
    pub report: HashMap<String, Report>,
    pub outside: Outside,
    pub(crate) press: Press,
    /// The right button went down on a row, so the menu is about the selection.
    pub(crate) pointed: bool,
    _watch: Vec<Subscription>,
}

impl Finder {
    pub fn new(program: PathBuf, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let filter = cx.new(|cx| InputState::new(window, cx).placeholder("Filter"));
        let watch = cx.subscribe_in(
            &filter,
            window,
            |this, field, event, window, cx| match event {
                InputEvent::Change => {
                    let text = field.read(cx).value().trim().to_owned();
                    this.seek_text(text, cx);
                }
                InputEvent::PressEnter { .. } => window.focus(&this.focus),
                _ => {}
            },
        );
        let (service, died) = Service::start(program.clone());
        let mut this = Self {
            desktop: crate::upgrade::Desktop::new(&program),
            program,
            client: Client::new(service),
            dead: false,
            why: Why::Other,
            life: Vec::new(),
            status: None,
            setting: Setting::default(),
            remote: Vec::new(),
            catalog: HashMap::new(),
            bucket_turn: 0,
            bucket_heard: HashMap::new(),
            expanded: BTreeSet::new(),
            history: History::default(),
            pane: vec![Pane::new(0, None)],
            active: 0,
            serial: 0,
            style: DeskLook::default(),
            search: Search::default(),
            kept: None,
            saving: None,
            recalled: None,
            selection: Selection::default(),
            awaited: None,
            aim: 0,
            freezing: None,
            seeking: None,
            proof: Proof::default(),
            stay: None,
            seek: Seek::default(),
            making: false,
            wide: Vec::new(),
            side: ScrollHandle::new(),
            follow: false,
            room: px(0.),
            sidebar: true,
            focus: cx.focus_handle(),
            filter,
            filtering: false,
            rename: None,
            note: None,
            board: Board::default(),
            panel: false,
            clip: None,
            sheet: None,
            form: None,
            asked: false,
            inspecting: false,
            detail: None,
            detail_task: None,
            choosing: false,
            look: None,
            look_task: None,
            large: None,
            large_task: None,
            carry: None,
            report: HashMap::new(),
            outside: Outside::default(),
            press: Press::default(),
            pointed: false,
            _watch: vec![
                watch,
                // Whatever changed, this one place sees it.
                cx.observe_self(Self::remember),
                cx.on_app_quit(|this, cx| {
                    this.desktop.stop();
                    if let Some((desk, _)) = this.saving.take() {
                        settle(this.save(desk, cx), LAST);
                    }
                    async {}
                }),
            ],
        };
        window.focus(&this.focus);
        this.live(died, cx);
        this
    }

    // Helper process

    fn live(&mut self, died: async_channel::Receiver<Death>, cx: &mut Context<Self>) {
        let death = cx.spawn(async move |this, cx| {
            if let Ok(Death { reason, why }) = died.recv().await {
                eprintln!("find3r-service ended: {reason}");
                let _ = this.update(cx, |this, cx| {
                    this.why = why;
                    this.bury(cx)
                });
            }
        });
        let client = self.client.clone();
        let job = cx.spawn(async move |this, cx| {
            loop {
                let mut feed = client.job_feed();
                while let Some(next) = feed.next().await {
                    let Ok(job) = next else { break };
                    if this.update(cx, |this, cx| this.jobs(job, cx)).is_err() {
                        return;
                    }
                }
                cx.background_executor().timer(Duration::from_secs(2)).await;
            }
        });
        self.life = vec![death, job, self.remind(cx)];
        self.ask(self.client.status(), cx, |this, status, cx| {
            this.status = status.ok();
            // A replacement must acknowledge its first frame before the updater retires the ZIP.
            if this.status.is_some() && this.desktop.opening.is_told() {
                this.begin_updates(cx);
            }
        });
        if self.kept.is_some() {
            return self.load_remote(cx);
        }
        // Before the remotes, or the window would first go to a place nobody asked for.
        self.ask(self.client.desk_recall(), cx, |this, reply, cx| {
            if let Err(Failure::Dead) = reply {
                return;
            }
            // Without a readable desk, the window opens as if for the first time.
            let desk = reply.unwrap_or_default();
            this.style = desk.look;
            this.recalled = desk.place.as_ref().map(DeskPlace::place);
            this.kept = Some(desk);
            this.load_remote(cx);
        });
    }

    // Desk

    pub(crate) fn final_desk(&mut self) -> Option<Desk> {
        self.kept.as_ref()?;
        self.saving = None;
        Some(self.desk())
    }

    pub(crate) fn desk(&self) -> Desk {
        let place = self.place().or(self.recalled.as_ref());
        Desk {
            place: place.map(DeskPlace::of),
            look: self.style,
        }
    }
    /// Saves the place and the look once they have rested. Holding a key passes many places and saves the last.
    fn remember(&mut self, cx: &mut Context<Self>) {
        let desk = self.desk();
        if self.dead || self.kept.is_none() || self.desktop.closing {
            return;
        }
        if self.kept.as_ref() == Some(&desk) {
            self.saving = None;
        } else if self.saving.as_ref().is_none_or(|(next, _)| *next != desk) {
            let next = desk.clone();
            let task = cx.spawn(async move |this, cx| {
                cx.background_executor().timer(SETTLED).await;
                let _ = this.update(cx, |this, cx| {
                    // This task has done its waiting, and must not end itself.
                    if let Some((_, task)) = this.saving.take() {
                        task.detach();
                    }
                    let ask = this.save(desk, cx);
                    this.ask(ask, cx, |_, reply, _| {
                        // Only the next start would miss it, so nobody is disturbed.
                        if let Err(failure) = reply {
                            eprintln!("find3r-service: {}", text::failure(&failure));
                        }
                    });
                });
            });
            self.saving = Some((next, task));
        }
    }
    fn save(&mut self, desk: Desk, _: &mut Context<Self>) -> Ask<Done> {
        let ask = self.client.desk_save(&desk);
        self.kept = Some(desk);
        ask
    }

    fn bury(&mut self, cx: &mut Context<Self>) {
        self.dead = true;
        self.life.clear();
        for pane in &mut self.pane {
            pane.watch = None;
            pane.opening = false;
        }
        self.setting = Setting::default();
        // A question whose answer can no longer be carried out.
        self.sheet = None;
        self.put_look(None, cx);
        cx.notify();
    }

    pub fn restart(&mut self, cx: &mut Context<Self>) {
        // The new helper will know none of the old listings.
        self.leave(cx);
        let (service, died) = Service::start(self.program.clone());
        self.client = Client::new(service);
        self.dead = false;
        if !self.desktop.opening.is_told() {
            // What the helper before said does not vouch for this one.
            self.status = None;
        }
        self.note = None;
        self.clip = None;
        self.catalog.clear();
        self.making = false;
        self.live(died, cx);
        if self.history.current().is_some() {
            self.load(cx);
        }
        cx.notify();
    }

    /// Runs a call and hands its reply to `done`, unless the window is gone.
    pub fn ask<T: 'static>(
        &self,
        ask: Ask<T>,
        cx: &mut Context<Self>,
        done: impl FnOnce(&mut Self, Result<T, Failure>, &mut Context<Self>) + 'static,
    ) {
        self.task(ask, cx, done).detach();
    }
    /// As [`Self::ask`], but dropping the task interrupts the call.
    pub fn task<T: 'static>(
        &self,
        ask: Ask<T>,
        cx: &mut Context<Self>,
        done: impl FnOnce(&mut Self, Result<T, Failure>, &mut Context<Self>) + 'static,
    ) -> Task<()> {
        cx.spawn(async move |this, cx| {
            let reply = ask.await;
            if let Err(Failure::Mismatch(error) | Failure::Defect(error)) = &reply {
                eprintln!("find3r-service: {error}");
            }
            let _ = this.update(cx, |this, cx| {
                done(this, reply, cx);
                cx.notify();
            });
        })
    }

    /// Shows a failure, except death, which has its own banner.
    pub fn report(&mut self, failure: &Failure) {
        if *failure != Failure::Dead {
            self.note = Some(text::failure(failure));
        }
    }

    // Remotes

    pub fn load_remote(&mut self, cx: &mut Context<Self>) {
        self.ask(
            self.client.remote_list(),
            cx,
            |this, reply, cx| match reply {
                Ok(remote) => {
                    this.remote = remote;
                    let known: BTreeSet<String> = this
                        .remote
                        .iter()
                        .map(|remote| remote.id().into())
                        .collect();
                    let before = this.place().cloned();
                    this.history.retain(|place| known.contains(&place.remote));
                    this.expanded.retain(|id| known.contains(id));
                    // Going somewhere below reads the buckets there by itself.
                    let open = this.expanded.clone();
                    this.catalog.retain(|id, _| known.contains(id));
                    match this.place().cloned() {
                        None => {
                            this.leave(cx);
                            let ready = |remote: &&Remote| matches!(remote, Remote::Ready { .. });
                            let recalled = this.recalled.take().filter(|place| {
                                let remote = this.remote_of(&place.remote);
                                remote.as_ref().is_some_and(ready)
                            });
                            let first = this.remote.iter().find(ready);
                            let first = first.map(|remote| Place::remote(remote.id()));
                            if let Some(place) = recalled.or(first) {
                                this.go(place, cx);
                            }
                        }
                        place if place != before => this.load(cx),
                        _ => {}
                    }
                    for id in open {
                        this.load_bucket(&id, cx);
                    }
                }
                Err(failure) => this.report(&failure),
            },
        );
    }

    /// Forgets what a remote showed under its earlier settings, and opens the place again if it is there.
    pub fn renew(&mut self, id: &str, cx: &mut Context<Self>) {
        self.catalog.remove(id);
        self.bucket_heard.insert(id.into(), self.bucket_turn);
        if self.place().is_some_and(|place| place.remote == id) {
            // It was meant for an object of the earlier settings, and leaving would send it.
            self.rename = None;
            self.leave(cx);
            self.load(cx);
        }
    }
    fn is_late(&self, id: &str, turn: u64) -> bool {
        self.bucket_heard
            .get(id)
            .is_some_and(|heard| *heard >= turn)
    }
    pub fn load_bucket(&mut self, id: &str, cx: &mut Context<Self>) {
        self.bucket_turn += 1;
        let turn = self.bucket_turn;
        if !self.catalog.contains_key(id) {
            self.catalog.insert(id.into(), Catalog::Loading);
            let own = id.to_owned();
            self.ask(self.client.bucket_recall(id), cx, move |this, reply, cx| {
                // Whatever goes wrong here, the provider's own answer says it.
                let Ok(Some(copy)) = reply else { return };
                if this.is_late(&own, turn) {
                    return;
                }
                match this.catalog.get(&own) {
                    Some(Catalog::Loading) => {}
                    // The provider was faster to fail. What was seen last is better than nothing.
                    Some(Catalog::Ready(_)) | None => return,
                    Some(other) => this.note = other.why().map(str::to_owned),
                }
                this.list_bucket(&own, Catalog::Ready(copy.bucket), cx);
            });
        }
        let id = id.to_owned();
        self.ask(self.client.bucket_list(&id), cx, move |this, reply, cx| {
            if this.is_late(&id, turn) {
                return;
            }
            let catalog = match reply {
                Ok(catalog) => {
                    this.bucket_heard.insert(id.clone(), turn);
                    Catalog::Ready(catalog.bucket)
                }
                // What was seen last is better than nothing.
                Err(failure) if matches!(this.catalog.get(&id), Some(Catalog::Ready(_))) => {
                    return this.report(&failure);
                }
                Err(Failure::Typed(error))
                    if error["_tag"] == "ProviderError" && error["reason"] == "access-denied" =>
                {
                    Catalog::Denied
                }
                Err(failure) => Catalog::Failed(text::failure(&failure)),
            };
            this.list_bucket(&id, catalog, cx);
        });
    }
    fn list_bucket(&mut self, id: &str, catalog: Catalog, cx: &mut Context<Self>) {
        self.catalog.insert(id.into(), catalog);
        let place = Place::remote(id);
        if (self.pane.iter()).any(|pane| pane.place.as_ref() == Some(&place)) {
            self.show_bucket(cx);
        }
    }

    pub fn expand(&mut self, id: &str, cx: &mut Context<Self>) {
        if !self.expanded.remove(id) {
            self.expanded.insert(id.into());
            self.load_bucket(id, cx);
        }
        cx.notify();
    }

    /// At a remote's root the rows are its buckets.
    pub(crate) fn show_bucket(&mut self, cx: &mut Context<Self>) {
        let Some((at, remote)) = self.pane.iter().enumerate().find_map(|(at, pane)| {
            let place = pane.place.as_ref().filter(|place| place.bucket.is_none())?;
            Some((at, place.remote.clone()))
        }) else {
            return;
        };
        let filter = self.wanted(at).filter.to_lowercase();
        let pane = &mut self.pane[at];
        match self.catalog.get(&remote) {
            Some(Catalog::Ready(bucket)) => {
                pane.listing.bound(usize::MAX);
                let row: Vec<_> = bucket
                    .iter()
                    .filter(|bucket| bucket.name.to_lowercase().contains(&filter))
                    .map(|bucket| Row::Folder {
                        key: format!("{}/", bucket.name),
                        name: bucket.name.clone(),
                        addressable: true,
                    })
                    .collect();
                let revision = pane.listing.revision() + 1;
                pane.listing.announce(revision, row.len());
                let mut row = row.into_iter().peekable();
                let mut offset = 0;
                while row.peek().is_some() {
                    let page = row.by_ref().take(PAGE).collect();
                    pane.listing.accept(revision, offset, page);
                    offset += PAGE;
                }
                pane.opening = false;
                pane.fault = None;
                if at == self.active {
                    self.prove(cx);
                    self.arrive(cx);
                } else {
                    self.lead(at, cx);
                }
            }
            Some(other) if other.why().is_some() => {
                pane.fault = other.why().map(str::to_owned);
                pane.opening = false;
            }
            _ => pane.opening = true,
        }
    }

    pub fn remote_of(&self, id: &str) -> Option<&Remote> {
        self.remote.iter().find(|remote| remote.id() == id)
    }

    // Navigation

    /// The active pane.
    pub fn pane(&self) -> &Pane {
        &self.pane[self.active]
    }
    pub fn active(&self) -> usize {
        self.active
    }
    /// The pane that shows a listing. Every late answer finds its pane here, or is dropped.
    fn pane_of(&self, listing: &str) -> Option<usize> {
        self.pane
            .iter()
            .position(|pane| pane.listing_id() == Some(listing))
    }
    pub(crate) fn make_pane(&mut self, place: Option<Place>) -> Pane {
        self.serial += 1;
        Pane::new(self.serial, place)
    }

    pub fn place(&self) -> Option<&Place> {
        self.history.current()
    }
    pub fn location(&self) -> Option<Location> {
        Location::of(self.place()?)
    }
    pub fn title(&self) -> String {
        let Some(place) = self.place() else {
            return "Find3r".into();
        };
        place.title().unwrap_or_else(|| {
            self.remote_of(&place.remote)
                .map_or("Find3r".into(), |remote| remote.name().into())
        })
    }

    pub fn go(&mut self, place: Place, cx: &mut Context<Self>) {
        if self.searching() && self.place() == Some(&place) {
            return self.leave_search(cx);
        }
        if self.place() == Some(&place) && self.pane().fault.is_none() {
            return;
        }
        self.history.visit(place);
        self.load(cx);
    }
    pub fn travel(&mut self, forward: bool, cx: &mut Context<Self>) {
        let moved = if forward {
            self.history.forward()
        } else {
            self.history.back()
        };
        if moved.is_some() {
            self.load(cx);
        }
    }
    pub fn parent(&mut self, cx: &mut Context<Self>) {
        if self.searching() {
            return self.leave_search(cx);
        }
        if self.style.view == ViewMode::Column {
            return self.shallower(cx);
        }
        let Some(place) = self.place().cloned() else {
            return;
        };
        let Some(parent) = place.parent() else { return };
        // Finder selects the folder you came from.
        self.go(parent, cx);
        self.awaited = place.door().map(Await::Key);
        self.locate(cx);
    }

    /// Lets go of everything that referred to the active pane's rows. The panes stay.
    pub(crate) fn forget(&mut self, cx: &mut Context<Self>) {
        self.commit_rename(cx);
        self.intend();
        self.choose(cx, |selection, _| selection.clear());
        self.put_look(None, cx);
        cx.notify();
    }
    /// Closes every pane.
    fn leave(&mut self, cx: &mut Context<Self>) {
        self.forget(cx);
        for pane in std::mem::take(&mut self.pane) {
            self.close(pane, cx);
        }
        let blank = self.make_pane(None);
        self.pane.push(blank);
        self.active = 0;
    }
    pub(crate) fn close(&self, pane: Pane, cx: &mut Context<Self>) {
        if let Some(id) = pane.listing_id() {
            self.ask(self.client.listing_close(id), cx, |_, _, _| {});
        }
    }

    fn load(&mut self, cx: &mut Context<Self>) {
        self.forget(cx);
        self.stop_search();
        let Some(place) = self.place().cloned() else {
            return self.leave(cx);
        };
        self.expanded.insert(place.remote.clone());
        if !self.catalog.contains_key(&place.remote) || place.bucket.is_none() {
            self.load_bucket(&place.remote, cx);
        }
        self.lay(&place, cx);
    }

    /// Opens a pane's folder after a rest and watches it for as long as the pane exists.
    pub(crate) fn open(&mut self, at: usize, rest: Duration, cx: &mut Context<Self>) {
        let pane = &mut self.pane[at];
        let Some(target) = pane.target() else {
            return;
        };
        let serial = pane.serial;
        let client = self.client.clone();
        pane.fault = None;
        pane.opening = true;
        pane.resting = !rest.is_zero();
        pane.tardy = Some(cx.spawn(async move |this, cx| {
            cx.background_executor().timer(rest + TARDY).await;
            let _ = this.update(cx, |this, cx| {
                if let Some(at) = this.nth(serial) {
                    this.pane[at].slow = true;
                    cx.notify();
                }
            });
        }));
        pane.watch = Some(cx.spawn(async move |this, cx| {
            if !rest.is_zero() {
                cx.background_executor().timer(rest).await;
            }
            let ask = this.update(cx, |this, _| {
                let at = this.nth(serial)?;
                let arrangement = this.wanted(at);
                let ask = this.client.listing_open(&target, &arrangement);
                this.pane[at].resting = false;
                this.pane[at].asked = Some(arrangement);
                Some(ask)
            });
            let Ok(Some(ask)) = ask else { return };
            let opened = ask.await;
            let id = opened.as_ref().ok().map(|open| open.listing_id.clone());
            let _ = this.update(cx, |this, cx| {
                let Some(at) = this.nth(serial) else { return };
                let pane = &mut this.pane[at];
                pane.opening = false;
                pane.tardy = None;
                pane.slow = false;
                match opened {
                    Ok(listing) => {
                        pane.meta = Some(listing.clone());
                        this.apply(listing, cx);
                        // Another order was chosen meanwhile.
                        this.rearrange(Duration::ZERO, cx);
                    }
                    Err(Failure::Dead) => {}
                    Err(failure) => pane.fault = Some(text::failure(&failure)),
                }
                cx.notify();
            });
            let Some(id) = id else { return };
            let mut feed = client.listing_watch(&id);
            while let Some(next) = feed.next().await {
                match next {
                    Ok(listing) => {
                        if this.update(cx, |this, cx| this.apply(listing, cx)).is_err() {
                            return;
                        }
                    }
                    Err(Failure::Dead) => return,
                    Err(_) => break,
                }
            }
            // The helper dropped the listing. Open the location again, without spinning.
            cx.background_executor().timer(Duration::from_secs(1)).await;
            let _ = this.update(cx, |this, cx| {
                if let Some(at) = this.nth(serial) {
                    this.reopen(at, cx)
                }
            });
        }));
    }
    fn nth(&self, serial: u64) -> Option<usize> {
        self.pane.iter().position(|pane| pane.serial == serial)
    }

    /// Opens the same folder again and keeps the picked row in view.
    fn reopen(&mut self, at: usize, cx: &mut Context<Self>) {
        let cursor = self.selection.cursor().filter(|_| at == self.active);
        let cursor = cursor.map(str::to_owned);
        if at == self.active {
            self.forget(cx);
            self.awaited = cursor.map(Await::Key);
        }
        self.sleep(at, cx);
        self.open(at, Duration::ZERO, cx);
        cx.notify();
    }

    pub fn reload(&mut self, cx: &mut Context<Self>) {
        match self.place() {
            Some(_) if self.pane().meta.is_none() => self.retry(self.active, cx),
            Some(_) => self.refresh(self.active, cx),
            None => self.load_remote(cx),
        }
    }
    pub(crate) fn refresh(&mut self, at: usize, cx: &mut Context<Self>) {
        match self.pane[at].listing_id() {
            Some(id) => {
                let id = id.to_owned();
                self.ask(
                    self.client.listing_refresh(&id),
                    cx,
                    move |this, reply, cx| match (reply, this.pane_of(&id)) {
                        (Ok(listing), _) => this.apply(listing, cx),
                        (Err(_), None) => {}
                        (Err(failure), Some(at)) if failure.tag() == "ListingExpired" => {
                            this.reopen(at, cx)
                        }
                        (Err(failure), _) => this.report(&failure),
                    },
                );
            }
            None => self.reopen(at, cx),
        }
    }

    /// Reads on past a pause.
    pub fn more(&mut self, at: usize, cx: &mut Context<Self>) {
        if let Some(id) = self.pane[at].listing_id() {
            self.ask(
                self.client.listing_more(id),
                cx,
                |this, reply, cx| match reply {
                    Ok(listing) => this.apply(listing, cx),
                    Err(failure) => this.report(&failure),
                },
            );
        }
    }

    // Listing

    fn apply(&mut self, next: Listing, cx: &mut Context<Self>) {
        // Otherwise news about a listing already left, perhaps while the next one is still opening.
        let Some(at) = self.pane_of(&next.listing_id) else {
            return;
        };
        let copy = self.pane[at].listing.is_copy();
        if !self.pane[at].listing.admit(next.seen.is_some()) {
            return;
        }
        let fresh = copy && next.seen.is_none();
        // At midnight the groups may change and no row with them. What is in sight then stays there.
        let top = self.top(at);
        let same = self.pane[at].listing.revision() == next.revision;
        let above = same.then(|| self.layout(at).top(top));
        if self.renumber(at, next.revision, next.row_count, cx) {
            self.pane[at].meta = Some(next);
            if let Some(above) = above {
                let moved = self.layout(at).top(top) - above;
                self.pane[at].shift(moved);
            }
            if at == self.active {
                if same {
                    self.hear(cx);
                }
                if fresh {
                    self.limit_freeze(cx);
                }
                self.locate(cx);
                self.make_room(cx);
            } else {
                self.lead(at, cx);
            }
            cx.notify();
        }
    }

    /// The only way an open listing gets a new revision. What was selected must be shown to be in it.
    fn renumber(&mut self, at: usize, revision: u64, count: usize, cx: &mut Context<Self>) -> bool {
        let active = at == self.active;
        let top = self.top(at);
        let pane = &mut self.pane[at];
        let before = pane.listing.revision();
        let cursor = self.selection.cursor().filter(|_| active);
        let stay = cursor.map(str::to_owned).or_else(|| {
            let row = pane.listing.row(top).filter(|_| top > 0)?;
            Some(row.key().to_owned())
        });
        if !pane.listing.announce(revision, count) {
            return false;
        }
        if before == 0 || revision == before {
            return true;
        }
        let id = pane.listing_id().map(str::to_owned);
        if active {
            if self.selection.manifest().is_some() {
                self.select(cx, |selection, listing| selection.settle(listing));
                self.note = Some(CHANGED.into());
            }
            self.prove(cx);
            // The check asks where a selected row is, so there is no need to ask twice.
            self.stay = stay.clone().filter(|key| self.selection.names(key));
            if self.stay.is_some() {
                return true;
            }
        }
        if let Some((key, id)) = stay.zip(id) {
            let ask = self.client.locate_key(&id, revision, &key);
            let aim = self.aim;
            let task = self.task(ask, cx, move |this, reply, _| {
                let Some((at, place)) = this.placed(reply) else {
                    return;
                };
                // The user has gone somewhere else since.
                if at == this.active && this.aim != aim {
                    return;
                }
                if let Some(index) = place.offset {
                    if at == this.active {
                        this.selection.moved(&this.pane[at].listing, &key, index);
                    }
                    this.show(at, index);
                }
            });
            self.pane[at].seek = Some(task);
        }
        true
    }

    /// The listing and revision the selection is about. Revisions count from one in every listing, so the number
    /// alone proves nothing.
    pub(crate) fn shows(&self, id: &str, revision: u64) -> bool {
        self.pane().listing.revision() == revision && self.pane().listing_id() == Some(id)
    }
    /// A position and its pane, if it is one in what is on screen.
    pub(crate) fn placed(
        &self,
        reply: Result<ListingPosition, Failure>,
    ) -> Option<(usize, ListingPosition)> {
        let place = reply.ok()?;
        let at = self.pane_of(&place.listing_id)?;
        (self.pane[at].listing.revision() == place.revision).then_some((at, place))
    }
    /// Where a row is in the active pane.
    fn found(&self, reply: Result<ListingPosition, Failure>) -> Option<usize> {
        let (at, place) = self.placed(reply)?;
        place.offset.filter(|_| at == self.active)
    }

    /// Learns of a newer revision from a refusal. The watch brings the rest of the news.
    pub(crate) fn outdated(&mut self, id: &str, failure: &Failure, cx: &mut Context<Self>) -> bool {
        let Failure::Typed(error) = failure else {
            return false;
        };
        if error["_tag"] != "RevisionStale" {
            return false;
        }
        if let Some((current, at)) = error["current"].as_u64().zip(self.pane_of(id)) {
            self.renumber(at, current, self.pane[at].listing.count(), cx);
        }
        true
    }

    /// Where each row of a pane is drawn.
    pub fn layout(&self, at: usize) -> Layout {
        let pane = &self.pane[at];
        let (across, metric) = match self.shape() {
            ViewMode::List | ViewMode::Column | ViewMode::Gallery => (1, LIST_METRIC),
            ViewMode::Icon => (pane.across, icon_metric(self.style.icon_size)),
        };
        Layout::new(pane.listing.count(), across, metric, &pane.span())
    }
    pub fn strip(&self) -> Strip {
        Strip::new(self.pane().listing.count())
    }
    fn top(&self, at: usize) -> usize {
        if self.shape() == ViewMode::Gallery {
            let (offset, width) = self.pane[at].sight();
            return self.strip().within(offset, width).start;
        }
        let (offset, _) = self.pane[at].view();
        self.layout(at).row_at(offset).unwrap_or(0)
    }

    /// Scrolls a pane so that a row is in sight.
    pub fn show(&self, at: usize, index: usize) {
        if self.shape() == ViewMode::Gallery {
            let pane = &self.pane[at];
            let (offset, width) = pane.sight();
            // Before the first draw nobody knows the width, and `keep` tries again.
            if width > 0. {
                let next = self.strip().reveal(index, offset, width);
                pane.strip.set_offset(point(px(-next), px(0.)));
            }
            return;
        }
        let layout = self.layout(at);
        let (offset, height) = self.pane[at].view();
        let mut scroll = self.pane[at].scroll.0.borrow_mut();
        scroll.deferred_scroll_to_item = None;
        if height > 0. {
            let next = layout.reveal(index, offset, height);
            scroll.base_handle.set_offset(point(px(0.), px(-next)));
        } else {
            // Not drawn yet, so only the list knows how much will be in sight.
            let unit = (layout.top(index) / layout.unit_height()) as usize;
            drop(scroll);
            self.pane[at]
                .scroll
                .scroll_to_item(unit, ScrollStrategy::Center);
        }
    }

    /// Fetches the rows about to be drawn, plus a screen either side.
    pub fn need(&mut self, at: usize, range: Range<usize>, cx: &mut Context<Self>) {
        if self.dead {
            return;
        }
        let pane = &mut self.pane[at];
        let Some(id) = pane.listing_id().map(str::to_owned) else {
            return;
        };
        let revision = pane.listing.revision();
        let want = pane
            .listing
            .want(range.start.saturating_sub(60)..range.end + 60);
        let listing = &pane.listing;
        pane.page.retain(|offset, _| listing.waits(*offset));
        for offset in want {
            let ask = self.client.listing_window(&id, revision, offset, PAGE);
            let id = id.clone();
            let task = self.task(ask, cx, move |this, reply, cx| {
                let Some(at) = this.pane_of(&id) else {
                    return;
                };
                match reply {
                    Ok(window) => {
                        let held = this.pane[at].listing.accept(
                            window.revision,
                            window.offset,
                            window.row,
                        );
                        this.share();
                        if held && at == this.active {
                            this.arrive(cx);
                        }
                    }
                    Err(failure) if this.outdated(&id, &failure, cx) => {}
                    // The watch reopens an expired listing.
                    Err(failure) if failure.tag() == "ListingExpired" => {}
                    Err(failure) => this.report(&failure),
                }
            });
            self.pane[at].page.insert(offset, task);
        }
        self.share();
    }

    /// Finds an awaited key by asking the helper, which knows every row.
    pub(crate) fn locate(&mut self, cx: &mut Context<Self>) {
        let Some(Await::Key(key)) = &self.awaited else {
            self.arrive(cx);
            return;
        };
        let key = key.clone();
        let Some(id) = self.pane().listing_id() else {
            self.arrive(cx);
            return;
        };
        let revision = self.pane().listing.revision();
        let ask = self.client.locate_key(id, revision, &key);
        let task = self.task(ask, cx, move |this, reply, cx| {
            if let Some(index) = this.found(reply)
                && matches!(&this.awaited, Some(Await::Key(awaited)) if *awaited == key)
            {
                this.arrive_at(index, false, cx);
            }
        });
        self.seeking = Some(task);
    }

    /// Selects an awaited row if it is held now.
    fn arrive(&mut self, cx: &mut Context<Self>) {
        match &self.awaited {
            Some(Await::First) if self.pane().listing.count() > 0 => self.arrive_at(0, false, cx),
            Some(Await::First) if self.pane().empty() => self.awaited = None,
            Some(Await::First) => {}
            Some(Await::Key(key)) => {
                if let Some(index) = self.pane().listing.find(key) {
                    self.arrive_at(index, false, cx);
                }
            }
            Some(Await::Index { revision, index }) => {
                let index = *index;
                if *revision == self.pane().listing.revision() {
                    self.arrive_at(index, false, cx);
                } else {
                    self.awaited = None;
                }
            }
            None => {}
        }
    }

    /// Moves the keyboard to a row, now or when it arrives.
    fn arrive_at(&mut self, index: usize, extend: bool, cx: &mut Context<Self>) {
        self.show(self.active, index);
        if extend {
            self.awaited = None;
            self.extend(index, cx);
        } else if self.pane().listing.current(index).is_some() {
            self.awaited = None;
            self.select(cx, |selection, listing| selection.set(listing, index));
        } else {
            self.awaited = Some(Await::Index {
                revision: self.pane().listing.revision(),
                index,
            });
            self.need(self.active, index..index + 1, cx);
        }
        cx.notify();
    }

    /// Changes how folders are shown. Every open one follows.
    pub fn restyle(&mut self, change: impl FnOnce(&mut DeskLook), cx: &mut Context<Self>) {
        let before = self.style;
        change(&mut self.style);
        if self.style == before {
            return;
        }
        if self.style.icon_size != before.icon_size {
            let active = self.active;
            self.pane[active].keep = self.selection.at(&self.pane[active].listing);
        }
        self.rearrange(Duration::ZERO, cx);
        cx.notify();
    }
    /// Gives each open listing the order and filter it should have.
    pub(crate) fn rearrange(&mut self, pause: Duration, cx: &mut Context<Self>) {
        for at in 0..self.pane.len() {
            let arrangement = self.wanted(at);
            let pane = &mut self.pane[at];
            let Some(id) = pane.listing_id().map(str::to_owned) else {
                continue;
            };
            if pane.asked.as_ref() == Some(&arrangement) {
                continue;
            }
            pane.asked = Some(arrangement.clone());
            let client = self.client.clone();
            pane.arrange = Some(cx.spawn(async move |this, cx| {
                cx.background_executor().timer(pause).await;
                let reply = client.listing_arrange(&id, &arrangement).await;
                let _ = this.update(cx, |this, cx| {
                    match reply {
                        Ok(listing) => this.apply(listing, cx),
                        Err(failure) if failure.tag() == "ListingExpired" => {}
                        Err(failure) => this.report(&failure),
                    }
                    cx.notify();
                });
            }));
        }
    }
    /// A click on a column title: another field starts its own way, the same one turns around.
    pub fn sort(&mut self, field: SortField, cx: &mut Context<Self>) {
        self.restyle(
            |style| {
                style.order = match (style.field == field, style.order) {
                    (true, SortOrder::Ascending) => SortOrder::Descending,
                    (true, SortOrder::Descending) => SortOrder::Ascending,
                    (false, _) => field.first(),
                };
                style.field = field;
            },
            cx,
        );
    }
    /// A choice in a menu. Choosing what is chosen changes nothing.
    pub fn sort_by(&mut self, field: SortField, cx: &mut Context<Self>) {
        if self.style.field != field {
            self.sort(field, cx);
        }
    }

    // Selection

    /// Changes the selection, and in the column view what is open beside it.
    pub fn select<T>(
        &mut self,
        cx: &mut Context<Self>,
        change: impl FnOnce(&mut Selection<Row>, &listing::Listing<Row>) -> T,
    ) -> T {
        let result = self.choose(cx, change);
        self.unfold(cx);
        result
    }
    /// The only way the selection changes, so that a manifest nobody uses is released
    /// and the panels that describe the selection follow it.
    fn choose<T>(
        &mut self,
        cx: &mut Context<Self>,
        change: impl FnOnce(&mut Selection<Row>, &listing::Listing<Row>) -> T,
    ) -> T {
        let before = self.selection.manifest().map(str::to_owned);
        let only = self.selection.only().map(|row| row.key().to_owned());
        let result = change(&mut self.selection, &self.pane[self.active].listing);
        if let Some(old) = before
            && self.selection.manifest() != Some(&old)
        {
            self.release(old, cx);
        }
        if self.selection.only().map(|row| row.key()) != only.as_deref() {
            self.inspect(cx);
            self.relook(cx);
        }
        self.enlarge(cx);
        self.prove(cx);
        cx.notify();
        result
    }
    /// The user points somewhere new. Whatever an earlier choice was still waiting for is void, and
    /// its calls end.
    pub fn intend(&mut self) {
        self.aim += 1;
        self.awaited = None;
        self.seeking = None;
        self.freezing = None;
    }
    /// Before anything acts on the selection: what is highlighted must be exactly what is selected,
    /// and must stay so while a question about it is open.
    pub fn ready(&mut self, cx: &mut Context<Self>) -> bool {
        let known = self.settled();
        if known {
            self.intend();
        } else if !self.unsure() {
            self.note = Some(CHECKING.into());
            cx.notify();
        }
        known
    }
    pub(crate) fn release(&self, manifest: String, cx: &mut Context<Self>) {
        let copied = matches!(
            &self.clip,
            Some(Clip { source: JobSource { selection: Picked::Manifest { manifest_id, .. }, .. }, .. })
                if *manifest_id == manifest
        );
        if !copied {
            self.ask(self.client.release(&manifest), cx, |_, _, _| {});
        }
    }

    pub(crate) fn click(&mut self, spot: &Spot, event: &ClickEvent, cx: &mut Context<Self>) {
        let again = self.press.finish(spot);
        let Some((again, (at, Some(index)))) = again.zip(self.find_spot(spot)) else {
            return;
        };
        // A selection never spans two columns, so there is none to add to in a new one.
        let modifier = if at == self.active {
            event.modifiers()
        } else {
            Modifiers::default()
        };
        self.enter(at, cx);
        self.intend();
        if modifier.shift {
            // A range is made of positions, and a row from an earlier order has none.
            if self.pane().listing.current(index).is_some() {
                self.extend(index, cx);
            }
        } else if modifier.secondary() {
            self.select(cx, |selection, listing| selection.toggle(listing, index));
        } else {
            self.select(cx, |selection, listing| selection.set(listing, index));
            self.hasten(cx);
            if event.click_count() == 2 && again {
                self.open_row(cx);
            }
        }
    }
    /// A right click acts on the selection, or first moves it to the row under it. `false` if that row is gone.
    pub(crate) fn point(&mut self, spot: &Spot, cx: &mut Context<Self>) -> bool {
        let Some((at, Some(index))) = self.find_spot(spot) else {
            return false;
        };
        self.enter(at, cx);
        self.intend();
        let listing = &self.pane().listing;
        let has = listing
            .row(index)
            .is_some_and(|row| self.selection.has(listing, index, row.key()));
        if !has {
            self.select(cx, |selection, listing| selection.set(listing, index));
            self.hasten(cx);
        }
        true
    }

    /// The right button went down somewhere in a pane. Beside the rows, the menu is about the folder.
    pub(crate) fn point_blank(&mut self, spot: &Spot, cx: &mut Context<Self>) {
        if !std::mem::take(&mut self.pointed) {
            self.empty(spot, cx);
        }
    }

    fn extend(&mut self, index: usize, cx: &mut Context<Self>) {
        if let Err(range) = self.select(cx, |selection, listing| selection.extend(listing, index)) {
            self.freeze(range, cx);
        }
    }
    pub fn select_all(&mut self, cx: &mut Context<Self>) {
        self.intend();
        let count = self.pane().listing.count();
        if count == 0 {
            return;
        }
        if self.pane().meta.is_none() {
            self.select(cx, |selection, listing| {
                selection.set(listing, 0);
                let _ = selection.extend(listing, count - 1);
            });
        } else {
            self.freeze(0..count, cx);
        }
    }
    pub fn step(&mut self, step: Step, extend: bool, cx: &mut Context<Self>) {
        self.intend();
        let pane = self.pane();
        // On a row that is not selected, nobody sees the cursor.
        let cursor = self
            .selection
            .cursor()
            .filter(|_| !self.selection.is_empty());
        let from = cursor.and_then(|_| self.selection.at(&pane.listing));
        // Between a new order and its rows, the cursor's position is not known.
        if let Some(key) = cursor
            && from.is_none()
        {
            self.awaited = Some(Await::Key(key.into()));
            self.locate(cx);
            return;
        }
        let next = if self.shape() == ViewMode::Gallery {
            self.strip().step(from, step, pane.sight().1)
        } else {
            self.layout(self.active).step(from, step, pane.view().1)
        };
        if let Some(index) = next {
            self.arrive_at(index, extend, cx);
        }
    }
    pub fn sideways(&mut self, step: Step, extend: bool, cx: &mut Context<Self>) {
        match (self.shape(), step) {
            (ViewMode::Icon | ViewMode::Gallery, _) => self.step(step, extend, cx),
            (ViewMode::Column, Step::Left) if !extend => self.shallower(cx),
            (ViewMode::Column, Step::Right) if !extend => self.deeper(true, cx),
            _ => {}
        }
    }
    /// Moves the keyboard to a row, or selects up to it.
    pub fn reach(&mut self, index: usize, extend: bool, cx: &mut Context<Self>) {
        self.intend();
        self.arrive_at(index, extend, cx);
    }

    /// Letters typed over the list. Returns false when the key was not a letter to seek.
    pub fn typed(&mut self, text: &str, cx: &mut Context<Self>) -> bool {
        let now = Instant::now();
        if text == " " && !self.seek.active(now) {
            return false;
        }
        let name = self.seek.push(text, now).to_owned();
        self.intend();
        let Some(id) = self.pane().listing_id().map(str::to_owned) else {
            let found = (0..self.pane().listing.count()).find(|index| {
                self.pane()
                    .listing
                    .row(*index)
                    .is_some_and(|row| row.name().to_lowercase().starts_with(&name))
            });
            if let Some(index) = found {
                self.arrive_at(index, false, cx);
            }
            return true;
        };
        let revision = self.pane().listing.revision();
        let ask = self.client.locate_name(&id, revision, &name);
        let task = self.task(ask, cx, move |this, reply, cx| {
            if let Some(index) = this.found(reply) {
                this.arrive_at(index, false, cx);
            }
        });
        self.seeking = Some(task);
        true
    }

    /// Opens the one selected row: a folder here, a file in its own app.
    pub fn open_row(&mut self, cx: &mut Context<Self>) {
        let (Some(place), Some(row)) = (self.place().cloned(), self.selection.only().cloned())
        else {
            return;
        };
        if !row.addressable() {
            self.note = Some("This item's name cannot be used safely.".into());
        } else if row.is_folder() && self.shape() == ViewMode::Column {
            self.deeper(false, cx);
        } else if row.is_folder() {
            self.go(place.inside(row.key()), cx);
        } else {
            self.open_outside(row, cx);
        }
        cx.notify();
    }

    /// The selection as a job source. `None` at a remote's root or with nothing selected.
    pub fn source(&self) -> Option<JobSource> {
        let place = self.place()?;
        Some(JobSource {
            remote_id: place.remote.clone(),
            bucket: place.bucket.clone()?,
            selection: self.selection.picked()?,
        })
    }
    pub fn copy(&mut self, cx: &mut Context<Self>) {
        if !self.ready(cx) {
            return;
        }
        let Some(source) = self.source().map(|source| self.listed(source)) else {
            return;
        };
        let old = self.clip.replace(Clip {
            source,
            count: self.selection.count(),
        });
        if let Some(Clip {
            source:
                JobSource {
                    selection: Picked::Manifest { manifest_id, .. },
                    ..
                },
            ..
        }) = old
            && self.selection.manifest() != Some(&manifest_id)
        {
            self.release(manifest_id, cx);
        }
        cx.notify();
    }

    // Get Info

    pub fn toggle_info(&mut self, cx: &mut Context<Self>) {
        self.inspecting = !self.inspecting;
        self.inspect(cx);
        cx.notify();
    }
    fn inspect(&mut self, cx: &mut Context<Self>) {
        self.detail = None;
        self.detail_task = None;
        if !self.inspecting {
            return;
        }
        let object = self
            .place()
            .zip(self.selection.only())
            .filter(|(_, row)| row.addressable())
            .and_then(|(place, row)| client::object(place, row.key()));
        let Some(object) = object else { return };
        self.detail = Some(Detail::Loading);
        let client = self.client.clone();
        self.detail_task = Some(cx.spawn(async move |this, cx| {
            // Holding an arrow key must not send a request for each row passed.
            cx.background_executor()
                .timer(Duration::from_millis(180))
                .await;
            let reply = client.stat(&object).await;
            let _ = this.update(cx, |this, cx| {
                this.detail = Some(match reply {
                    Ok(detail) => Detail::Ready(Box::new(detail)),
                    Err(failure) => Detail::Failed(text::failure(&failure)),
                });
                cx.notify();
            });
        }));
    }

    // Rename

    pub fn start_rename(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(row) = self.selection.only().cloned() else {
            return;
        };
        if self.location().is_none() || !row.addressable() || self.dead || !self.ready(cx) {
            return;
        }
        let Some(source) = self
            .place()
            .and_then(|place| client::object(place, row.key()))
        else {
            return;
        };
        let input = cx.new(|cx| InputState::new(window, cx).default_value(row.name().to_owned()));
        input.update(cx, |input, cx| input.focus(window, cx));
        window.dispatch_action(Box::new(gpui_component::input::SelectAll), cx);
        let blur = cx.subscribe_in(&input, window, |this, _, event, window, cx| match event {
            InputEvent::PressEnter { .. } => {
                this.commit_rename(cx);
                window.focus(&this.focus);
            }
            // Leaving the field keeps the name, as in Finder. Only Escape gives it up.
            InputEvent::Blur => this.commit_rename(cx),
            _ => {}
        });
        self.rename = Some(Rename {
            key: row.key().into(),
            source,
            before: row.name().into(),
            input,
            _blur: blur,
        });
        cx.notify();
    }
    fn commit_rename(&mut self, cx: &mut Context<Self>) {
        let Some(rename) = self.rename.take() else {
            return;
        };
        let name = rename.input.read(cx).value().to_string();
        if !self.dead && !name.is_empty() && name != rename.before {
            let source = rename.source;
            self.plan(JobRequest::Rename { source, name }, cx);
        }
        cx.notify();
    }

    /// Escape: closes the topmost thing.
    pub fn dismiss(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.desktop.open {
            self.defer_update(cx);
        } else if self.rename.take().is_some() || self.form.take().is_some() {
            // Closed, which is all there is to do.
        } else if self.sheet.is_some() {
            self.cancel_sheet(cx);
        } else if self.look.is_some() {
            self.put_look(None, cx);
        } else if std::mem::take(&mut self.choosing) {
            // The view options, which cover part of the rows.
        } else if self.filtering {
            self.filter
                .update(cx, |field, cx| field.set_value("", window, cx));
            self.leave_search(cx);
        } else if self.awaited.is_some() || self.freezes() {
            self.intend();
        } else {
            self.intend();
            self.select(cx, |selection, _| selection.clear());
        }
        window.focus(&self.focus);
        cx.notify();
    }
    pub fn find(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.filtering = true;
        self.filter.update(cx, |field, cx| field.focus(window, cx));
        cx.notify();
    }

    /// While true, the file commands and their keys are off.
    pub fn busy(&self) -> bool {
        self.sheet.is_some() || self.form.is_some() || self.rename.is_some() || self.desktop.open
    }

    pub fn created(&mut self, key: String, cx: &mut Context<Self>) {
        if self.searching() {
            self.leave_search(cx);
        }
        self.awaited = Some(Await::Key(key));
        self.reload(cx);
    }
}
