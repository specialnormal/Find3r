//! Desktop update controller. Only this controller can hand a verified package to the installer.
use crate::{
    contract::{Update, UpdateState},
    finder::Finder,
    state::job::ended,
    update::{self, Action, Issue, Offer, Phase, Snapshot, Worker},
};
use gpui::Context;
use std::{
    path::Path,
    time::{Duration, Instant},
};

const PATIENCE: Duration = Duration::from_secs(15);

/// A stalled helper cannot authorize closing the app. Dropping its unanswered call sends an interrupt.
async fn in_time(reply: impl Future<Output = bool>, limit: impl Future<Output = ()>) -> bool {
    let mut reply = std::pin::pin!(reply);
    let mut limit = std::pin::pin!(limit);
    std::future::poll_fn(|cx| {
        let answer = reply.as_mut().poll(cx);
        if answer.is_ready() {
            answer
        } else {
            limit.as_mut().poll(cx).map(|()| false)
        }
    })
    .await
}

/// How far a window that an update has just opened is with telling the installer that it works.
///
/// The installer still holds the old app until it hears that, and so must this window hold the verified download. A
/// helper that dies before the frame is drawn has proved nothing, not even when the user starts the next one at once.
#[derive(Default, Debug, PartialEq, Eq)]
pub(crate) enum Opening {
    Awaiting,
    Asked,
    #[default]
    Told,
}

impl Opening {
    fn of(updated: bool) -> Self {
        if updated { Self::Awaiting } else { Self::Told }
    }
    /// Whether the next frame has to be watched. Each frame asks, and one is enough.
    pub(crate) fn ask(&mut self, healthy: bool) -> bool {
        let first = healthy && *self == Self::Awaiting;
        if first {
            *self = Self::Asked;
        }
        first
    }
    /// The frame is drawn. `told` when the installer heard so.
    pub(crate) fn drawn(&mut self, told: bool) {
        *self = Self::of(!told);
    }
    pub(crate) fn is_told(&self) -> bool {
        *self == Self::Told
    }
}

#[derive(Default)]
pub struct Desktop {
    bundled: bool,
    worker: Option<Worker>,
    pub(crate) opening: Opening,
    pub(crate) recovered: bool,
    pending_prompt: bool,
    pub state: Option<Snapshot>,
    pub open: bool,
    pub confirm: bool,
    pub preparing: bool,
    pub closing: bool,
}

impl Desktop {
    pub(crate) fn new(program: &Path) -> Self {
        Self {
            bundled: update::bundled(program),
            opening: Opening::of(update::awaiting_frame()),
            recovered: update::recovered(),
            ..Self::default()
        }
    }
    pub(crate) fn stop(&mut self) {
        self.worker.take();
    }

    pub fn native(&self) -> bool {
        self.bundled || self.state.is_some()
    }
    pub fn offer(&self) -> Option<&Offer> {
        self.state.as_ref()?.offer.as_ref()
    }
    pub fn send(&self, action: Action) {
        if !self.preparing
            && let Some(worker) = &self.worker
        {
            worker.send(action);
        }
    }
}

impl Finder {
    pub(crate) fn begin_updates(&mut self, cx: &mut Context<Self>) {
        if !self.desktop.bundled {
            return;
        }
        if self.desktop.worker.is_none() {
            let (worker, states) = match Worker::start() {
                Ok(pair) => pair,
                Err(issue) => {
                    self.setting.update_fault = Some(issue.message().into());
                    return;
                }
            };
            self.desktop.worker = Some(worker);
            cx.spawn(async move |this, cx| {
                while let Ok(snapshot) = states.recv().await {
                    if this
                        .update(cx, |this, cx| this.receive_update(snapshot, cx))
                        .is_err()
                    {
                        break;
                    }
                }
            })
            .detach();
        }
        self.desktop.send(Action::Daily);
    }

    pub fn receive_update(&mut self, state: Snapshot, cx: &mut Context<Self>) {
        let changed = self.desktop.offer() != state.offer.as_ref();
        let ready = state.phase == Phase::Ready
            && self
                .desktop
                .state
                .as_ref()
                .is_none_or(|old| old.phase != Phase::Ready || changed);
        self.setting.checking = state.phase == Phase::Checking;
        self.setting.update_fault = state.issue.map(|issue| issue.message().into());
        self.setting.update = Some(Update {
            enabled: state.enabled,
            automatic: state.automatic,
            latest: state.offer.as_ref().map(|offer| offer.label.clone()),
            state: if state.offer.is_some() {
                Some(UpdateState::Available)
            } else if state.phase == Phase::Newest {
                Some(UpdateState::Newest)
            } else {
                None
            },
        });
        if changed {
            self.desktop.confirm = false;
        }
        if state.offer.is_none() {
            self.desktop.open = false;
        }
        if ready || state.phase != Phase::Ready {
            self.desktop.pending_prompt = ready && !self.desktop.open;
        }
        self.desktop.state = Some(state);
        cx.notify();
    }

    pub(crate) fn offer_ready_update(&mut self, cx: &gpui::App) {
        if self.desktop.pending_prompt
            && !self.install_busy(cx)
            && !self.busy()
            && !self.filtering
            && !self.choosing
            && self.setting.report.as_ref().is_some_and(|r| !r.notice)
        {
            self.desktop.pending_prompt = false;
            self.desktop.open = true;
        }
    }

    pub fn defer_update(&mut self, cx: &mut Context<Self>) {
        if !self.desktop.preparing {
            self.desktop.open = false;
            self.desktop.pending_prompt = false;
            self.desktop.confirm = false;
            self.desktop.recovered = false;
        }
        cx.notify();
    }

    pub fn show_update(&mut self, cx: &mut Context<Self>) {
        if self.desktop.offer().is_some() && !self.dead {
            self.sheet = None;
            self.desktop.pending_prompt = false;
            self.desktop.open = true;
            self.desktop.confirm = false;
            cx.notify();
        }
    }

    pub(super) fn install_busy(&self, cx: &gpui::App) -> bool {
        self.dead
            || self.desktop.preparing
            || self.board.job().iter().any(|job| !ended(job.state))
            || cx.has_active_drag()
            || self.freezing.is_some()
            || self.making
            || self.rename.is_some()
            || self.form.is_some()
            || self.sheet.is_some()
            || self.look.is_some()
    }

    fn install_failed(&mut self, issue: Issue, cx: &mut Context<Self>) {
        self.desktop.preparing = false;
        self.desktop.closing = false;
        self.desktop.confirm = false;
        if let Some(state) = &mut self.desktop.state {
            state.issue = Some(issue);
        }
        if self.dead || self.client.service().ended() {
            self.restart(cx);
        }
        cx.notify();
    }

    pub fn restart_update(&mut self, cx: &mut Context<Self>) {
        if !self.desktop.open
            || !self.desktop.confirm
            || self.install_busy(cx)
            || !self
                .desktop
                .state
                .as_ref()
                .is_some_and(|s| s.enabled && s.phase == Phase::Ready)
        {
            return;
        }
        let Some(id) = self.desktop.offer().map(|offer| offer.commit.clone()) else {
            return;
        };
        self.desktop.preparing = true;
        cx.notify();
        let preparing = cx
            .background_executor()
            .spawn(async move { update::prepare(&id) });
        cx.spawn(async move |this, cx| {
            let result = async {
                let prepared = preparing.await?;
                let (gate, desk) = this
                    .update(cx, |this, _| {
                        if this.dead || this.board.job().iter().any(|job| !ended(job.state)) {
                            return None;
                        }
                        let gate = this.client.service().reserve_restart()?;
                        let desk = this.final_desk()?;
                        this.desktop.closing = true;
                        Some((gate, desk))
                    })
                    .ok()
                    .flatten()
                    .ok_or(Issue::Busy)?;
                if !in_time(gate.idle(), cx.background_executor().timer(PATIENCE)).await {
                    return Err(Issue::Busy);
                }
                if !in_time(gate.save(&desk), cx.background_executor().timer(PATIENCE)).await {
                    return Err(Issue::Disk);
                }
                gate.shutdown();
                let until = Instant::now() + PATIENCE;
                while !gate.closed() {
                    if Instant::now() > until {
                        return Err(Issue::Start);
                    }
                    cx.background_executor()
                        .timer(Duration::from_millis(50))
                        .await;
                }
                prepared.commit()?;
                Ok(())
            }
            .await;
            let _ = this.update(cx, |this, cx| match result {
                Ok(()) => cx.quit(),
                Err(issue) => this.install_failed(issue, cx),
            });
        })
        .detach();
    }
}

#[cfg(test)]
mod test {
    use super::Opening;
    use std::{
        future::{pending, ready},
        pin::pin,
        task::{Context, Poll, Waker},
    };

    #[test]
    fn an_update_keeps_its_download_until_a_drawn_frame_was_told() {
        let mut opening = Opening::of(true);
        assert!(!opening.ask(false), "no healthy helper yet");
        assert!(opening.ask(true));
        assert!(!opening.ask(true), "one frame is enough");
        assert!(!opening.is_told());

        // The helper died before that frame, and the user started another.
        opening.drawn(false);
        assert!(!opening.is_told());
        assert!(
            opening.ask(true),
            "the next helper is asked for a frame too"
        );
        opening.drawn(true);
        assert!(opening.is_told());
        assert!(!opening.ask(true));
    }

    #[test]
    fn a_window_that_no_update_opened_has_nobody_to_tell() {
        let mut opening = Opening::of(false);
        assert!(opening.is_told());
        assert!(!opening.ask(true));
        assert!(Opening::default().is_told());
    }

    #[test]
    fn an_unanswered_restart_check_never_holds_the_window_or_counts_as_success() {
        let mut cx = Context::from_waker(Waker::noop());
        assert_eq!(
            pin!(super::in_time(pending(), ready(()))).poll(&mut cx),
            Poll::Ready(false)
        );
        assert_eq!(
            pin!(super::in_time(ready(true), pending())).poll(&mut cx),
            Poll::Ready(true)
        );
        assert_eq!(
            pin!(super::in_time(ready(false), pending())).poll(&mut cx),
            Poll::Ready(false)
        );
    }
}
