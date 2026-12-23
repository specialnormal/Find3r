//! The window over the scripted helper, driven as a person would.
use super::wait;
use find3r_gpui::{
    action,
    asset::Asset,
    contract::{JobRequest, JobState, ListingPhase},
    finder::Finder,
    state::place::Place,
    view::{sheet::Sheet, tone},
};
use gpui::{Entity, TestAppContext, VisualTestContext, prelude::*};
use gpui_component::Root;
use serde_json::Value;
use std::time::{Duration, Instant};

pub const NAS: &str = "0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11";

pub struct Stage {
    pub finder: Entity<Finder>,
    pub cx: &'static mut VisualTestContext,
}

impl Stage {
    pub fn open(cx: &mut TestAppContext) -> Self {
        let _ = Asset;
        cx.executor().allow_parking();
        cx.update(|cx| {
            gpui_component::init(cx);
            tone::apply(cx);
            action::bind(cx);
        });
        let mut made = None;
        let window = cx.add_window(|window, cx| {
            let finder =
                cx.new(|cx| Finder::new(env!("CARGO_BIN_EXE_find3r-fake").into(), window, cx));
            made = Some(finder.clone());
            Root::new(finder, window, cx)
        });
        let cx = VisualTestContext::from_window(window.into(), cx).into_mut();
        // Fields report that the keyboard left them only in an active window.
        cx.update(|window, _| window.activate_window());
        let mut stage = Self {
            finder: made.unwrap(),
            cx,
        };
        stage.until("the first remote's buckets", |finder| {
            finder.pane().listing.count() == 3 && finder.pane().listing.row(0).is_some()
        });
        stage
    }
    /// The helper is another process, so replies arrive in real time.
    #[track_caller]
    pub fn until(&mut self, what: &str, done: impl Fn(&Finder) -> bool) {
        let end = Instant::now() + Duration::from_secs(30);
        loop {
            // Pauses before a request run on the test clock.
            self.cx.executor().advance_clock(Duration::from_millis(200));
            self.cx.run_until_parked();
            if self.finder.read_with(self.cx, |finder, _| done(finder)) {
                return;
            }
            if Instant::now() > end {
                let seen = self.finder.read_with(self.cx, |finder, _| {
                    format!(
                        "{:?} {:?} {:?}",
                        finder.status(),
                        finder.note,
                        finder.place()
                    )
                });
                panic!("waited for {what}; saw {seen}");
            }
            std::thread::sleep(Duration::from_millis(5));
        }
    }
    /// Steers the helper. Every reply it sent before this one has been applied on return.
    pub fn steer(&mut self, tag: &str, payload: Value) -> Value {
        let call = self.read(|finder| finder.client.service().call(tag, payload));
        let reply = wait(call).unwrap();
        self.cx.run_until_parked();
        reply
    }
    /// Draws, so that rows are asked for and buttons can be pressed.
    pub fn press(&mut self, name: &'static str) {
        self.cx.run_until_parked();
        let at = self.cx.debug_bounds(name).expect(name).center();
        self.cx.simulate_click(at, Default::default());
    }
    pub fn job(&mut self, request: JobRequest) -> String {
        self.finder
            .update(self.cx, |finder, cx| finder.plan(request, cx));
        self.begin()
    }
    /// Starts the plan on screen and returns its job once it waits for an answer.
    pub fn begin(&mut self) -> String {
        self.until(
            "a plan",
            |finder| matches!(&finder.sheet, Some(Sheet::Plan(plan)) if plan.ready.is_some()),
        );
        let id = self.read(|finder| match &finder.sheet {
            Some(Sheet::Plan(plan)) => plan.id.clone(),
            _ => unreachable!(),
        });
        self.finder.update(self.cx, |finder, cx| finder.confirm(cx));
        self.asking(&id);
        id
    }
    pub fn asking(&mut self, id: &str) {
        let id = id.to_owned();
        self.until("a question", move |finder| {
            finder.sheet.is_none()
                && finder
                    .board
                    .job()
                    .iter()
                    .any(|job| job.job_id == id && job.state == JobState::Waiting)
        });
    }
    pub fn key(&mut self, key: &str) {
        self.cx.simulate_keystrokes(key);
    }
    pub fn read<T>(&mut self, read: impl FnOnce(&Finder) -> T) -> T {
        self.finder.read_with(self.cx, |finder, _| read(finder))
    }
    pub fn go(&mut self, place: Place) {
        self.finder
            .update(self.cx, |finder, cx| finder.go(place, cx));
        self.until("a complete listing", |finder| {
            finder
                .pane()
                .meta
                .as_ref()
                .is_some_and(|meta| meta.complete)
                && finder.pane().listing.row(0).is_some()
        });
    }
    pub fn photo(cx: &mut TestAppContext) -> Self {
        let mut stage = Self::open(cx);
        stage.go(Place::bucket(NAS, "photo"));
        stage
    }
    /// A folder of 120,000 rows, loaded up to its pause.
    pub fn go_huge(&mut self) {
        self.finder.update(self.cx, |finder, cx| {
            finder.go(Place::bucket(NAS, "huge"), cx)
        });
        self.until("the pause", |finder| {
            finder
                .pane()
                .meta
                .as_ref()
                .is_some_and(|meta| meta.phase == ListingPhase::Paused)
                && finder.pane().listing.row(0).is_some()
        });
    }
    pub fn name(&mut self) -> Vec<String> {
        self.read(|finder| {
            (0..finder.pane().listing.count())
                .filter_map(|index| finder.pane().listing.row(index))
                .map(|row| row.name().to_owned())
                .collect()
        })
    }
    pub fn chosen(&mut self) -> Option<String> {
        self.read(|finder| finder.selection.only().map(|row| row.name().to_owned()))
    }
    /// Selects by typing the start of a name.
    pub fn pick(&mut self, text: &str, name: &str) {
        self.cx.simulate_input(text);
        let name = name.to_owned();
        self.until("the typed name", move |finder| {
            finder
                .selection
                .only()
                .is_some_and(|row| row.name() == name)
        });
    }
}
