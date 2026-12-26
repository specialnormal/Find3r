//! A sound or a video in Quick Look, with controls of its own. Its picture is replaced, never collected.
use super::{
    tone::Tone,
    widget::{col, picture, row, tool},
};
use crate::{
    picture::{raw, release},
    state::film::{Clock, label},
    viewer::{Act, Ask, Lost, Refusal, Tell, Viewer},
};
use gpui::{prelude::*, *};
use std::{cell::Cell, path::Path, rc::Rc, sync::Arc, time::Duration};

/// 30 pictures a second.
const TICK: Duration = Duration::from_millis(33);
/// How many more answers are asked for while nothing plays, because a picture follows a moment after its place.
const SETTLE: u8 = 20;

pub struct Player {
    viewer: Viewer,
    clock: Clock,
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
                viewer,
                clock: Clock::new(length),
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
        if self.task.is_some() || self.fault.is_some() {
            return;
        }
        self.task = Some(cx.spawn(async move |this, cx| {
            loop {
                let clock = cx.background_executor().clone();
                let tick = clock.timer(TICK);
                let answer = this.update(cx, |this, _| {
                    if this.fault.is_some() || (this.rest == 0 && !this.clock.playing) {
                        this.task = None;
                        return None;
                    }
                    this.rest = this.rest.saturating_sub(1);
                    this.waiting = true;
                    Some(this.viewer.ask(Ask::Now, &clock))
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
                picture,
            },
            byte,
        )) = answer
        else {
            self.fault = Some("This file can no longer be played here.");
            self.clock.playing = false;
            return cx.notify();
        };
        let before = (self.clock.at, self.clock.playing);
        self.clock.tell(at, playing);
        let image = picture.and_then(|(width, height)| raw(width, height, byte));
        if image.is_some() || before != (self.clock.at, self.clock.playing) {
            cx.notify();
        }
        if image.is_some() {
            self.show(image.map(Arc::new), cx);
        }
    }
    fn act(&mut self, act: Act, cx: &mut Context<Self>) {
        if self.fault.is_some() {
            return;
        }
        let answer = self
            .viewer
            .ask(Ask::Act(act), &cx.background_executor().clone());
        cx.spawn(async move |this, cx| {
            let answer = answer.await;
            let _ = this.update(cx, |this, cx| {
                this.hear(answer, cx);
                this.follow(cx);
            });
        })
        .detach();
        cx.notify();
    }
    pub fn toggle(&mut self, cx: &mut Context<Self>) {
        let act = if self.clock.playing {
            Act::Pause
        } else {
            Act::Play
        };
        self.act(act, cx);
    }
    fn toggle_sound(&mut self, cx: &mut Context<Self>) {
        self.mute = !self.mute;
        self.act(Act::Mute(self.mute), cx);
    }
    /// To where the pointer is on the track.
    fn seek(&mut self, x: Pixels, cx: &mut Context<Self>) {
        let track = self.track.get();
        if self.clock.length <= 0. || track.size.width <= px(0.) {
            return;
        }
        let at = self.clock.seek((x - track.left()) / track.size.width);
        self.act(Act::Seek(at), cx);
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
        let (icon, hint) = if self.clock.playing {
            ("pause", "Pause (P)")
        } else {
            ("play", "Play (P)")
        };
        let (sound, quiet) = if self.mute {
            ("sound-off", "Turn sound on")
        } else {
            ("sound", "Turn sound off")
        };
        let track = self.track.clone();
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
                        canvas(move |bounds, _, _| track.set(bounds), |_, _, _, _| {})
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
            // A knob that is held follows the pointer wherever it goes.
            .on_mouse_move(cx.listener(|this, event: &MouseMoveEvent, _, cx| {
                if this.held && event.pressed_button == Some(MouseButton::Left) {
                    this.seek(event.position.x, cx)
                } else {
                    this.held = false;
                }
            }))
            .on_mouse_up(
                MouseButton::Left,
                cx.listener(|this, _, _, _| this.held = false),
            )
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
