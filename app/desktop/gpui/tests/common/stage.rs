//! The window over the scripted helper, driven as a person would.
use super::wait;
use find3r_gpui::{
    action,
    asset::Asset,
    contract::{JobRequest, JobState, ListingPhase},
    finder::Finder,
    host::Host,
    state::place::Place,
    update::{Offer, Phase, Snapshot},
    view::{look::Scene, sheet::Sheet, tone},
};
use gpui::{
    Bounds, Entity, Pixels, TestAppContext, VisualTestContext, Window, div, prelude::*, px,
};
use gpui_component::Root;
use serde_json::Value;
use std::{
    path::PathBuf,
    time::{Duration, Instant},
};

pub const NAS: &str = "0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11";

/// The app itself, which starts again to read a file.
pub const VIEWER: &str = env!("CARGO_BIN_EXE_find3r-gpui");

/// Holds the window's content and can move all of it.
pub struct Stand {
    finder: Entity<Finder>,
    down: usize,
}
impl Render for Stand {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        let base = div().absolute().left_0().top(px(self.down as f32));
        base.size_full().child(self.finder.clone())
    }
}

pub struct Stage {
    pub finder: Entity<Finder>,
    stand: Entity<Stand>,
    /// How often somebody looked.
    look: usize,
    pub cx: &'static mut VisualTestContext,
}

pub fn update(label: &str, phase: Phase) -> Snapshot {
    Snapshot {
        enabled: true,
        automatic: Some(true),
        downloads: true,
        phase,
        issue: None,
        offer: Some(Offer {
            label: label.into(),
            commit: "a".repeat(64),
            notes: "https://github.com/specialnormal/Find3r/releases/tag/v1.2.3".into(),
            size: 8000,
        }),
    }
}

impl Stage {
    pub fn offer(&mut self, label: &str) {
        self.finder.update(self.cx, |finder, cx| {
            finder.receive_update(update(label, Phase::Ready), cx)
        });
        self.cx.run_until_parked();
    }

    pub fn open(cx: &mut TestAppContext) -> Self {
        Self::on(Host::OWN, cx)
    }
    /// The window as it is on that system, except that `secondary-` is always this one's key.
    pub fn on(host: Host, cx: &mut TestAppContext) -> Self {
        let mut stage = Self::over_on(host, env!("CARGO_BIN_EXE_find3r-fake").into(), cx);
        stage.until("the first remote's buckets", |finder| {
            finder.pane().listing.count() == 3 && finder.pane().listing.current(0).is_some()
        });
        stage
    }
    /// A window over any helper, before the first reply.
    pub fn over(program: PathBuf, cx: &mut TestAppContext) -> Self {
        Self::over_on(Host::OWN, program, cx)
    }
    fn over_on(host: Host, program: PathBuf, cx: &mut TestAppContext) -> Self {
        let _ = Asset;
        cx.executor().allow_parking();
        cx.update(|cx| {
            gpui_component::init(cx);
            tone::apply(cx);
            action::bind(host, cx);
        });
        let stage = Self::window(program, cx);
        let own = stage.finder.clone();
        own.update(stage.cx, |finder, _| {
            finder.outside.host = host;
            finder.outside.framed = Box::new(|_| false);
        });
        stage
    }
    pub fn window(program: PathBuf, cx: &mut TestAppContext) -> Self {
        let mut made = None;
        let window = cx.add_window(|window, cx| {
            let finder = cx.new(|cx| Finder::new(program, window, cx));
            let own = finder.clone();
            let stand = cx.new(|_| Stand {
                finder: own,
                down: 0,
            });
            made = Some((finder, stand.clone()));
            Root::new(stand, window, cx)
        });
        let cx = VisualTestContext::from_window(window.into(), cx).into_mut();
        // Fields report that the keyboard left them only in an active window.
        cx.update(|window, _| window.activate_window());
        let (finder, stand) = made.unwrap();
        // The program that runs now is the test.
        finder.update(cx, |finder, _| {
            finder.outside.viewer = (!cfg!(target_os = "linux")).then(|| VIEWER.into())
        });
        Self {
            finder,
            stand,
            look: 0,
            cx,
        }
    }
    /// Moves the test clock, except while another process reads a file: that takes real time, and may not take forever.
    /// Says whether one does.
    pub fn pass(&mut self, time: Duration) -> bool {
        let reading = self.finder.read_with(self.cx, |finder, cx| {
            match finder.look.as_ref().map(|look| &look.scene) {
                Some(Scene::Fetching(_)) => true,
                Some(Scene::Paper(reader)) => reader.read(cx).waiting(),
                Some(Scene::Film(player)) => player.read(cx).waiting(),
                _ => false,
            }
        });
        if reading {
            std::thread::sleep(Duration::from_millis(5));
        } else {
            self.cx.executor().advance_clock(time);
        }
        self.cx.run_until_parked();
        reading
    }
    /// The helper is another process, so replies arrive in real time.
    #[track_caller]
    pub fn until(&mut self, what: &str, done: impl Fn(&Finder) -> bool) {
        let end = Instant::now() + Duration::from_secs(30);
        loop {
            // The test clock runs much faster than the helper. So the helper first answers what it was asked, or a
            // call would seem to take too long. A dead one answers nothing.
            let call = self.read(|finder| finder.client.service().call("Echo", Value::Null));
            let _ = wait(call);
            self.cx.run_until_parked();
            // Pauses before a request run on the test clock.
            self.pass(Duration::from_millis(200));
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
    fn bounds(
        &mut self,
        name: &[String],
        down: usize,
        frame: usize,
    ) -> Vec<Option<Bounds<Pixels>>> {
        for _ in 0..frame {
            self.stand.update(self.cx, |stand, cx| {
                stand.down = down;
                cx.notify();
            });
            self.cx.run_until_parked();
        }
        name.iter()
            .map(|name| self.cx.debug_bounds(name.clone().leak()))
            .collect()
    }
    /// Where things are, or `None` for what is not on the screen. GPUI also remembers what was there before. So
    /// everything is drawn once more, further down by a distance that was never used, and what is there has moved.
    pub fn seen(&mut self, name: &[String]) -> Vec<Option<Bounds<Pixels>>> {
        self.seen_after(1, name)
    }
    /// A menu stands where its button was one frame before, so it needs two to follow.
    pub fn seen_in_menu(&mut self, name: &[String]) -> Vec<Option<Bounds<Pixels>>> {
        self.seen_after(2, name)
    }
    fn seen_after(&mut self, frame: usize, name: &[String]) -> Vec<Option<Bounds<Pixels>>> {
        self.look += 1;
        let down = self.look;
        let first = self.bounds(name, 0, frame);
        let then = self.bounds(name, down, frame);
        self.bounds(&[], 0, frame);
        first
            .into_iter()
            .zip(then)
            .map(|(first, then)| {
                let first = first.filter(|one| !one.is_empty())?;
                let moved = f32::from(then?.origin.y - first.origin.y);
                ((moved - down as f32).abs() < 0.5).then_some(first)
            })
            .collect()
    }
    pub fn has(&mut self, name: &str) -> bool {
        self.seen(&[name.to_owned()])[0].is_some()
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
                && finder.pane().listing.current(0).is_some()
        });
    }
    pub fn photo(cx: &mut TestAppContext) -> Self {
        Self::photo_on(Host::OWN, cx)
    }
    pub fn photo_on(host: Host, cx: &mut TestAppContext) -> Self {
        let mut stage = Self::on(host, cx);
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
                && finder.pane().listing.current(0).is_some()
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
