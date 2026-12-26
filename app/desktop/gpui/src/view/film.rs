//! A sound or a video in Quick Look, with controls of its own. Its picture is replaced, never collected.
use super::{
    tone::Tone,
    widget::{col, picture, row, tool},
};
use crate::{
    picture::{raw, release},
    state::film::{Clock, Want, label},
    viewer::{Ask, Lost, Refusal, Tell, Viewer},
};
use gpui::{prelude::*, *};
use std::{cell::Cell, path::Path, rc::Rc, sync::Arc, time::Duration};

/// 30 pictures a second.
const TICK: Duration = Duration::from_millis(33);
/// How many more answers are asked for while nothing plays, because a picture follows a moment after its place.
const SETTLE: u8 = 20;

pub struct Player {
    /// None once it failed: nothing is left running behind a reason.
    viewer: Option<Viewer>,
    clock: Clock,
    want: Want,
    busy: bool,
    video: bool,
    pictured: bool,
    mute: bool,
    image: Option<Arc<RenderImage>>,
    /// Why there are no controls.
    fault: Option<&'static str>,
    rest: u8,
    waiting: bool,
    task: Option<Task<()>>,
    /// Where the track was drawn.
    track: Rc<Cell<Bounds<Pixels>>>,
    held: bool,
}

const BROKEN: &str = "This file cannot be played here.";

impl Player {
    /// Opens a file without starting it. Fails with what to tell the user.
    pub async fn open(
        program: &Path,
        path: &Path,
        video: bool,
        cx: &mut AsyncApp,
    ) -> Result<Entity<Self>, String> {
        let viewer = Viewer::start(program, path).map_err(|_| BROKEN)?;
        let clock = cx.background_executor().clone();
        let (length, pictured, fault) = match viewer.ask(Ask::Film, &clock).await {
            Ok((Tell::Film { length, pictured }, _)) => (length, pictured, None),
            Ok((Tell::Refused(Refusal::Mute), _)) => {
                let why = "This computer has nothing to play sound with.";
                (0., false, Some(why))
            }
            Ok((Tell::Refused(Refusal::Absent), _)) => {
                return Err("This Windows has no media features.".into());
            }
            Ok(_) | Err(Lost) => return Err(BROKEN.into()),
        };
        cx.new(|cx| {
            cx.on_release(|this: &mut Self, cx| this.show(None, cx))
                .detach();
            let mut this = Self {
                viewer: fault.is_none().then_some(viewer),
                clock: Clock::new(length),
                want: Want::default(),
                busy: false,
                video,
                pictured,
                mute: false,
                image: None,
                fault,
                rest: 0,
                waiting: false,
                task: None,
                track: Rc::default(),
                held: false,
            };
            this.follow(cx);
            this
        })
        .map_err(|_| BROKEN.into())
    }
    pub fn clock(&self) -> &Clock {
        &self.clock
    }
    pub fn image(&self) -> Option<&Arc<RenderImage>> {
        self.image.as_ref()
    }
    pub fn fault(&self) -> Option<&'static str> {
        self.fault
    }
    /// It does what it was told, and is where it was sent.
    pub fn settled(&self) -> bool {
        !self.want.any() && !self.busy && self.clock.settled()
    }
    fn playing(&self) -> bool {
        self.want.play.unwrap_or(self.clock.playing)
    }
    /// The other process owes an answer.
    pub fn waiting(&self) -> bool {
        self.waiting
    }

    fn show(&mut self, next: Option<Arc<RenderImage>>, cx: &mut App) {
        if let Some(old) = std::mem::replace(&mut self.image, next) {
            release(old, cx);
        }
    }
    /// Asks for one moment after the other, as long as they differ.
    fn follow(&mut self, cx: &mut Context<Self>) {
        self.rest = SETTLE;
        if self.task.is_some() || self.viewer.is_none() {
            return;
        }
        self.task = Some(cx.spawn(async move |this, cx| {
            loop {
                let clock = cx.background_executor().clone();
                let tick = clock.timer(TICK);
                let answer = this.update(cx, |this, _| {
                    let still = this.rest == 0 && !this.clock.playing;
                    let more = !still || this.busy || this.want.any();
                    let Some(viewer) = this.viewer.as_ref().filter(|_| more) else {
                        this.task = None;
                        return None;
                    };
                    this.rest = this.rest.saturating_sub(1);
                    this.waiting = true;
                    Some(viewer.ask(this.want.next(this.busy), &clock))
                });
                let Ok(Some(answer)) = answer else { return };
                let answer = answer.await;
                let told = this.update(cx, |this, cx| {
                    this.waiting = false;
                    this.hear(answer, cx)
                });
                if told.is_err() {
                    return;
                }
                tick.await;
            }
        }));
    }
    fn hear(&mut self, answer: Result<(Tell, Vec<u8>), Lost>, cx: &mut Context<Self>) {
        let Ok((
            Tell::Now {
                at,
                playing,
                busy,
                picture,
            },
            byte,
        )) = answer
        else {
            self.fault = Some("This file can no longer be played here.");
            self.clock.playing = false;
            self.viewer = None;
            return cx.notify();
        };
        let before = (self.clock.at, self.clock.playing);
        if self.busy && !busy {
            // The picture of the new place follows in a moment.
            self.rest = SETTLE;
        }
        self.busy = busy;
        self.clock
            .tell(at, playing, busy || self.want.seek.is_some());
        let image = picture.and_then(|(width, height)| raw(width, height, byte));
        if image.is_some() || before != (self.clock.at, self.clock.playing) {
            cx.notify();
        }
        if image.is_some() {
            self.show(image.map(Arc::new), cx);
        }
    }
    /// Everything goes through the one loop, so that answers come in the order of the questions.
    fn told(&mut self, cx: &mut Context<Self>) {
        self.follow(cx);
        cx.notify();
    }
    pub fn toggle(&mut self, cx: &mut Context<Self>) {
        self.want.play = Some(!self.playing());
        self.told(cx);
    }
    fn toggle_sound(&mut self, cx: &mut Context<Self>) {
        self.mute = !self.mute;
        self.want.mute = Some(self.mute);
        self.told(cx);
    }
    /// To where the pointer is on the track.
    fn seek(&mut self, x: Pixels, cx: &mut Context<Self>) {
        let track = self.track.get();
        if self.clock.length <= 0. || track.size.width <= px(0.) {
            return;
        }
        let at = self.clock.seek((x - track.left()) / track.size.width);
        self.want.seek = Some(at);
        self.told(cx);
    }

    fn view_control(&self, tone: Tone, cx: &mut Context<Self>) -> Div {
        let time = |name: &'static str, second| {
            div()
                .debug_selector(|| name.into())
                .flex_none()
                .min_w(px(40.))
                .text_center()
                .text_color(tone.dim)
                .text_size(px(12.))
                .child(label(second))
        };
        let (icon, hint) = if self.playing() {
            ("pause", "Pause (P)")
        } else {
            ("play", "Play (P)")
        };
        let (sound, quiet) = if self.mute {
            ("sound-off", "Turn sound on")
        } else {
            ("sound", "Turn sound off")
        };
        let (track, held, own) = (self.track.clone(), self.held, cx.weak_entity());
        let share = self.clock.share();
        let known = self.clock.length > 0.;
        row()
            .flex_none()
            .h(px(44.))
            .px(px(12.))
            .gap(px(8.))
            .border_t_1()
            .border_color(tone.line)
            .bg(tone.bar)
            .rounded_b(px(11.))
            .child(tool(
                "film-play",
                icon,
                hint,
                true,
                false,
                tone,
                cx.listener(|this, _, _, cx| this.toggle(cx)),
            ))
            .child(time("film-at", self.clock.at))
            .child(
                row()
                    .id("film-track")
                    .debug_selector(|| "film-track".into())
                    .relative()
                    .flex_1()
                    .h(px(24.))
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|this, event: &MouseDownEvent, _, cx| {
                            this.held = true;
                            this.seek(event.position.x, cx)
                        }),
                    )
                    .child(
                        canvas(
                            move |bounds, _, _| track.set(bounds),
                            move |_, _, window, _| {
                                if held {
                                    watch(own, window);
                                }
                            },
                        )
                        .absolute()
                        .inset_0(),
                    )
                    .child(super::widget::bar(share, tone))
                    .when(known, |d| {
                        d.child(
                            div()
                                .absolute()
                                .top(px(6.))
                                .left(relative(share))
                                .ml(px(-6.))
                                .size(px(12.))
                                .rounded_full()
                                .bg(tone.accent),
                        )
                    }),
            )
            .when(known, |d| d.child(time("film-length", self.clock.length)))
            .child(tool(
                "film-sound",
                sound,
                quiet,
                true,
                false,
                tone,
                cx.listener(|this, _, _, cx| this.toggle_sound(cx)),
            ))
    }
}

/// A knob that is held follows the pointer wherever it goes, also beyond the sheet, until it is let go.
fn watch(own: WeakEntity<Player>, window: &mut Window) {
    let up = own.clone();
    window.on_mouse_event(move |event: &MouseMoveEvent, phase, _, cx| {
        if phase == DispatchPhase::Capture {
            let _ = own.update(cx, |this, cx| {
                if event.dragging() {
                    this.seek(event.position.x, cx)
                } else {
                    // Let go outside the window.
                    this.held = false;
                    cx.notify();
                }
            });
        }
    });
    window.on_mouse_event(move |event: &MouseUpEvent, phase, _, cx| {
        if phase == DispatchPhase::Capture {
            let _ = up.update(cx, |this, cx| {
                this.held = false;
                this.seek(event.position.x, cx)
            });
        }
    });
}

impl Render for Player {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let tone = Tone::of(cx);
        let (name, art) = if self.video {
            ("look-video", "video")
        } else {
            ("look-audio", "audio")
        };
        let blind = self.video && !self.pictured && self.fault.is_none();
        let why = self
            .fault
            .or(blind.then_some("The picture of this video cannot be shown here."));
        let stage = match &self.image {
            Some(image) => div().relative().size_full().bg(black()).child(
                // Placed by its edges: from a share of the height it would take its own shape and be cut.
                img(image.clone())
                    .debug_selector(|| "film-picture".into())
                    .absolute()
                    .inset_0()
                    .size_full()
                    .object_fit(ObjectFit::Contain),
            ),
            // Its first picture comes in a moment.
            None if self.pictured => div().size_full().bg(black()),
            None => col()
                .size_full()
                .items_center()
                .justify_center()
                .gap(px(12.))
                .child(picture(art, 128.)),
        };
        col()
            .debug_selector(|| name.into())
            .size_full()
            .child(div().flex_1().min_h_0().child(stage))
            .children(why.map(|why| {
                div()
                    .flex_none()
                    .p(px(12.))
                    .text_center()
                    .text_color(tone.dim)
                    .child(why)
            }))
            .when(self.fault.is_none(), |d| {
                d.child(self.view_control(tone, cx))
            })
    }
}
