//! Shows that what is selected is still in the listing. Until then nothing may act on it, and an answer that did not
//! come is never taken for a "not there".
use crate::{contract::ListingPhase, finder::Finder, wire::Failure};
use gpui::{FutureExt as _, *};
use std::time::Duration;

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

impl Finder {
    /// Whether what is highlighted is known to be exactly what is selected.
    pub fn settled(&self) -> bool {
        !self.freezes() && self.selection.unproved(&self.pane().listing).is_empty()
    }
    /// Whether the user was told that the selection could not be checked.
    pub fn unsure(&self) -> bool {
        match self.proof {
            Proof::Idle | Proof::Waiting => false,
            Proof::Asked { tried, .. } => tried >= TRY,
            Proof::Lost => true,
        }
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
