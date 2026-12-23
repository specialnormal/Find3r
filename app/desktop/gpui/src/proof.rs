//! Shows that what is selected is still in the listing. Until then nothing may act on it, and an answer that did not
//! come is never taken for a "not there".
use crate::{
    contract::ListingPhase,
    finder::{CHANGED, Finder},
    wire::Failure,
};
use gpui::{FutureExt as _, *};
use std::{ops::Range, time::Duration};

/// How long one check may take. The helper only looks through what it holds.
const LIMIT: Duration = Duration::from_secs(4);
/// The rest before a check is tried again.
const REST: Duration = Duration::from_millis(500);
/// How often a check is tried before the user is told.
const TRY: usize = 3;
pub(crate) const CHECKING: &str = "The selection is still being checked. Try again in a moment.";

/// How far the check of the selected rows is. Dropping it ends the call, so an answer is only ever heard by the
/// selection it was asked for.
#[derive(Default)]
pub(crate) enum Proof {
    /// Nothing is asked. What is selected was seen in the listing as it is now.
    #[default]
    Idle,
    Asked {
        tried: usize,
        /// More rows have come since, so a "not there" is already out of date.
        again: bool,
        _task: Task<()>,
    },
    /// Some rows are not there yet, and more are on their way.
    Waiting,
    /// No answer came, or none that says enough. The next news of the listing or the user starts another try.
    Lost,
}

/// A range or everything, on its way as a manifest.
pub(crate) struct Freeze {
    aim: u64,
    range: Range<usize>,
    revision: u64,
    /// The user was told that no answer came.
    lost: bool,
    _wait: Task<()>,
}

impl Finder {
    /// Whether what is highlighted is known to be exactly what is selected.
    pub fn settled(&self) -> bool {
        !self.freezes() && self.selection.unproved(&self.pane().listing).is_empty()
    }
    /// Whether the user was told that the selection could not be checked.
    pub fn unsure(&self) -> bool {
        let proof = match self.proof {
            Proof::Idle | Proof::Waiting => false,
            Proof::Asked { tried, .. } => tried >= TRY,
            Proof::Lost => true,
        };
        proof || self.stuck()
    }
    /// What is selected is on its way as a manifest, and the user has not pointed elsewhere since.
    pub(crate) fn freezes(&self) -> bool {
        self.freezing
            .as_ref()
            .is_some_and(|freeze| freeze.aim == self.aim)
    }
    /// Whether the user was told that a manifest did not come.
    pub(crate) fn stuck(&self) -> bool {
        self.freezes() && self.freezing.as_ref().is_some_and(|freeze| freeze.lost)
    }
    /// The user wants another try.
    pub fn check_again(&mut self, cx: &mut Context<Self>) {
        match self.freezing.take_if(|freeze| freeze.lost) {
            Some(freeze) if freeze.aim == self.aim => {
                self.ask_freeze(freeze.range, freeze.revision, 0, cx)
            }
            _ => self.prove(cx),
        }
        cx.notify();
    }

    /// Asks for exactly the rows listed here. The helper may have read more by now, and those nobody has seen.
    pub(crate) fn freeze(&mut self, range: Range<usize>, cx: &mut Context<Self>) {
        self.intend();
        self.ask_freeze(range, self.pane().listing.revision(), 0, cx);
    }
    /// No call is given up here: a manifest that comes late is taken if it is still wanted, and released if not.
    fn ask_freeze(
        &mut self,
        range: Range<usize>,
        revision: u64,
        tried: usize,
        cx: &mut Context<Self>,
    ) {
        let Some(id) = self.pane().listing_id().map(str::to_owned) else {
            return;
        };
        let aim = self.aim;
        let ask = self.client.freeze(&id, revision, &range);
        self.ask(ask, cx, move |this, reply, cx| {
            // The first answer counts, whichever try it belongs to.
            let own = this.freezing.take_if(|freeze| freeze.aim == aim).is_some();
            let wanted = own && this.aim == aim;
            match reply {
                Ok(manifest)
                    if wanted
                        && manifest.count > 0
                        && this.shows(&manifest.listing_id, manifest.revision) =>
                {
                    this.select(cx, |selection, _| selection.freeze(manifest));
                    return;
                }
                Ok(manifest) => this.release(manifest.manifest_id, cx),
                Err(failure) if failure.tag() == "RevisionStale" => {}
                Err(failure) if own => return this.report(&failure),
                Err(_) => {}
            }
            if wanted {
                this.note = Some(CHANGED.into());
            }
        });
        let again = range.clone();
        let wait = cx.spawn(async move |this, cx| {
            cx.background_executor().timer(LIMIT).await;
            let _ = this.update(cx, |this, cx| {
                if !this.freezes() {
                    return;
                }
                if tried + 1 < TRY {
                    this.ask_freeze(again, revision, tried + 1, cx);
                } else if let Some(freeze) = &mut this.freezing {
                    freeze.lost = true;
                    this.note.take_if(|note| note == CHECKING);
                }
                cx.notify();
            });
        });
        self.freezing = Some(Freeze {
            aim,
            range,
            revision,
            lost: false,
            _wait: wait,
        });
    }

    /// Another selection, another order of the rows, or the user's wish: whatever was asked before is void.
    pub fn prove(&mut self, cx: &mut Context<Self>) {
        self.check(0, cx);
    }
    /// The listing has news, but its order is the same.
    pub(crate) fn hear(&mut self, cx: &mut Context<Self>) {
        match &mut self.proof {
            Proof::Idle => {}
            Proof::Asked { again, .. } => *again = true,
            Proof::Waiting => self.check(0, cx),
            Proof::Lost => self.check(TRY, cx),
        }
    }

    fn check(&mut self, tried: usize, cx: &mut Context<Self>) {
        self.proof = Proof::Idle;
        let listing = &self.pane().listing;
        let key = self.selection.unproved(listing);
        if key.is_empty() {
            if self.settled() {
                self.note.take_if(|note| note == CHECKING);
            }
            return;
        }
        let revision = listing.revision();
        let Some(id) = self.pane().listing_id().map(str::to_owned) else {
            // A remote's buckets are all held here.
            let offset = key.iter().map(|key| listing.find(key)).collect();
            return self.settle(key, offset, true, cx);
        };
        let client = self.client.clone();
        let task = cx.spawn(async move |this, cx| {
            if (1..TRY).contains(&tried) {
                cx.background_executor().timer(REST).await;
            }
            let ask = client.listing_check(&id, revision, &key);
            let reply = ask.with_timeout(LIMIT, cx.background_executor()).await;
            let _ = this.update(cx, |this, cx| {
                match reply {
                    Ok(Ok(check)) if this.shows(&check.listing_id, check.revision) => {
                        this.settle(key, check.offset, check.finished, cx)
                    }
                    Ok(Err(failure)) if this.outdated(&id, &failure, cx) => {}
                    // Nothing is asked again of a helper that stopped.
                    Ok(Err(Failure::Dead)) => this.proof = Proof::Idle,
                    _ if tried + 1 < TRY => this.check(tried + 1, cx),
                    _ => this.lose(),
                }
                cx.notify();
            });
        });
        self.proof = Proof::Asked {
            tried,
            again: false,
            _task: task,
        };
    }

    /// Takes in where the rows are. Those that are not there are let go of only if the listing had finished.
    fn settle(
        &mut self,
        key: Vec<String>,
        offset: Vec<Option<usize>>,
        finished: bool,
        cx: &mut Context<Self>,
    ) {
        let stay = self.stay.take();
        let stay = stay.filter(|key| self.selection.cursor() == Some(key));
        let listing = &self.pane[self.active].listing;
        let mut gone = Vec::new();
        for (key, at) in key.into_iter().zip(offset) {
            match at {
                Some(index) => {
                    self.selection.moved(listing, &key, index);
                    if stay.as_ref() == Some(&key) {
                        self.show(self.active, index);
                    }
                }
                None => gone.push(key),
            }
        }
        if gone.is_empty() {
            return self.prove(cx);
        }
        if finished {
            return self.select(cx, |selection, _| {
                for key in &gone {
                    selection.forget(key);
                }
            });
        }
        match &self.proof {
            Proof::Asked { again: true, .. } => self.check(0, cx),
            _ if self.halted() => self.lose(),
            _ => self.proof = Proof::Waiting,
        }
    }
    /// Whether the listing stopped before its end, so that no row comes by itself.
    fn halted(&self) -> bool {
        self.pane().meta.as_ref().is_some_and(|meta| {
            matches!(
                meta.phase,
                ListingPhase::Failed | ListingPhase::Crowded | ListingPhase::Idle
            )
        })
    }
    fn lose(&mut self) {
        self.proof = Proof::Lost;
        self.note.take_if(|note| note == CHECKING);
    }
}
