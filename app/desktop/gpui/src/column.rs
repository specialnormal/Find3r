//! Which folders are open, and how the keyboard moves between them.
//! Every view uses these panes. Only the column view shows more than one.
use crate::{
    contract::{Arrangement, ListingPhase, Row, ViewMode},
    finder::{Await, Finder},
    pane::Pane,
    press::Spot,
    state::{
        column::{self, LIVE, NARROW, WIDE, WIDTH},
        layout::Step,
        listing::Row as _,
        place::Place,
    },
};
use gpui::Context;
use std::time::Duration;

/// How long the keyboard stays on a folder before it is opened beside its parent.
const REST: Duration = Duration::from_millis(150);

impl Finder {
    /// Shows a place, and in the column view every place that leads to it. Panes already open there stay as they are.
    pub(crate) fn lay(&mut self, place: &Place, cx: &mut Context<Self>) {
        let chain = match self.style.view {
            ViewMode::Column => place.chain(),
            ViewMode::List | ViewMode::Icon | ViewMode::Gallery => vec![place.clone()],
        };
        let mut old = std::mem::take(&mut self.pane);
        for place in chain {
            let open = old.iter().position(|pane| {
                let same = pane.place.as_ref() == Some(&place) && pane.search.is_none();
                same && pane.fault.is_none()
            });
            let pane = match open {
                Some(at) => old.swap_remove(at),
                None => self.make_pane(Some(place)),
            };
            self.pane.push(pane);
        }
        for pane in old {
            self.close(pane, cx);
        }
        self.active = self.pane.len() - 1;
        self.follow = true;
        self.show_bucket(cx);
        self.fill(cx);
        cx.notify();
    }

    /// Opens the folders nearest to the keyboard, as many as may be open at once, and closes the others.
    pub(crate) fn fill(&mut self, cx: &mut Context<Self>) {
        let mut live: Vec<_> = self
            .pane
            .iter()
            .map(|pane| pane.location().is_some())
            .collect();
        while live.iter().filter(|live| **live).count() > LIVE {
            let Some(at) = column::farthest(self.active, &live) else {
                break;
            };
            live[at] = false;
        }
        for at in 0..live.len() {
            if self.pane[at].live() && !live[at] {
                self.sleep(at, cx);
            }
        }
        for (at, live) in live.into_iter().enumerate() {
            if live && self.pane[at].asleep() {
                self.open(at, Duration::ZERO, cx);
            }
        }
        self.rearrange(Duration::ZERO, cx);
        self.share();
    }

    /// Closes a pane's listing. Its place and where it is scrolled to stay.
    pub(crate) fn sleep(&mut self, at: usize, cx: &mut Context<Self>) {
        let old = self.renounce(at);
        self.close(old, cx);
    }
    fn renounce(&mut self, at: usize) -> Pane {
        let mut pane = self.make_pane(self.pane[at].place.clone());
        pane.search = self.pane[at].search.clone();
        pane.scroll = self.pane[at].scroll.clone();
        std::mem::replace(&mut self.pane[at], pane)
    }

    /// The helper has no room for more rows of the active folder, so the folder farthest from it goes.
    pub(crate) fn make_room(&mut self, cx: &mut Context<Self>) {
        let crowded =
            matches!(&self.pane().meta, Some(meta) if meta.phase == ListingPhase::Crowded);
        if !crowded || self.making {
            return;
        }
        let live: Vec<_> = self.pane.iter().map(Pane::live).collect();
        let Some(at) = column::farthest(self.active(), &live) else {
            return;
        };
        let old = self.renounce(at);
        if let Some(id) = old.listing_id() {
            // One at a time: only after this reply is it known whether that was enough.
            self.making = true;
            self.ask(self.client.listing_close(id), cx, |this, _, _| {
                this.making = false;
            });
        }
        cx.notify();
    }

    /// Divides the window's memory between the panes.
    pub(crate) fn share(&mut self) {
        let near: Vec<_> = self
            .pane
            .iter()
            .map(|pane| pane.location().map(|_| pane.listing.near()))
            .collect();
        let share = column::share(self.active, &near);
        for (pane, limit) in self.pane.iter_mut().zip(share) {
            pane.listing.bound(limit);
        }
    }

    /// What a pane should be sorted and filtered by. The filter belongs to the active one.
    pub(crate) fn wanted(&self, at: usize) -> Arrangement {
        let filter = if at == self.active {
            self.search.filter()
        } else {
            ""
        };
        Arrangement {
            field: self.style.field,
            order: self.style.order,
            filter: filter.into(),
            group: self.style.group,
        }
    }

    /// Moves the keyboard to another column. Nothing is selected there yet.
    pub(crate) fn enter(&mut self, at: usize, cx: &mut Context<Self>) {
        if at == self.active || at >= self.pane.len() {
            return;
        }
        self.forget(cx);
        self.active = at;
        if let Some(place) = self.pane[at].place.clone() {
            self.history.visit(place);
        }
        if self.filtering || !self.search.text.is_empty() {
            self.stop_search();
            self.show_bucket(cx);
        }
        self.follow = true;
        self.fill(cx);
        cx.notify();
    }

    /// In the column view, the chosen folder is open beside the active one. Nothing deeper is.
    pub(crate) fn unfold(&mut self, cx: &mut Context<Self>) {
        if self.shape() != ViewMode::Column {
            return;
        }
        let place = self
            .place()
            .zip(self.selection.only())
            .filter(|(_, row)| row.is_folder() && row.addressable())
            .map(|(place, row)| place.inside(row.key()));
        let next = self.active + 1;
        let open = place.is_some() && self.pane.get(next).is_some_and(|pane| pane.place == place);
        let deep = (next + usize::from(open)).min(self.pane.len());
        for pane in self.pane.split_off(deep) {
            self.close(pane, cx);
        }
        if !self.selection.is_empty() {
            self.pane[next - 1].led = true;
            self.follow = true;
        }
        if place.is_some() && !open {
            let pane = self.make_pane(place);
            self.pane.push(pane);
            self.open(next, REST, cx);
            self.fill(cx);
        }
    }
    /// Opens the folder beside the active one now.
    pub(crate) fn hasten(&mut self, cx: &mut Context<Self>) {
        let next = self.active + 1;
        if self.pane.get(next).is_some_and(|pane| pane.resting) {
            self.open(next, Duration::ZERO, cx);
        }
    }

    /// Into the chosen folder, and to its first row. The right arrow stays out of a folder with nothing to select.
    pub(crate) fn deeper(&mut self, arrow: bool, cx: &mut Context<Self>) {
        self.intend();
        let next = self.active + 1;
        let Some(pane) = self.pane.get(next) else {
            if arrow && self.selection.is_empty() {
                self.step(Step::First, false, cx);
            }
            return;
        };
        if arrow && (pane.empty() || pane.fault.is_some()) {
            return;
        }
        self.hasten(cx);
        self.enter(next, cx);
        self.awaited = Some(Await::First);
        self.locate(cx);
    }
    /// Back to the row that leads here.
    pub(crate) fn shallower(&mut self, cx: &mut Context<Self>) {
        let Some(above) = self.active.checked_sub(1) else {
            return;
        };
        let door = self.door(above);
        self.enter(above, cx);
        self.awaited = door.map(Await::Key);
        self.locate(cx);
    }

    /// The key of the row that leads to the next column.
    pub fn door(&self, at: usize) -> Option<String> {
        self.pane.get(at + 1)?.place.as_ref()?.door()
    }
    /// Brings that row into sight, once.
    pub(crate) fn lead(&mut self, at: usize, cx: &mut Context<Self>) {
        let pane = &self.pane[at];
        let Some(key) = self.door(at).filter(|_| !pane.led) else {
            return;
        };
        let Some(id) = pane.listing_id() else {
            if let Some(index) = pane.listing.find(&key) {
                self.show(at, index);
                self.pane[at].led = true;
            }
            return;
        };
        let ask = self.client.locate_key(id, pane.listing.revision(), &key);
        let task = self.task(ask, cx, |this, reply, _| {
            if let Some((at, place)) = this.placed(reply)
                && let Some(index) = place.offset
                && !std::mem::replace(&mut this.pane[at].led, true)
            {
                this.show(at, index);
            }
        });
        self.pane[at].seek = Some(task);
    }

    /// Asks again for what one pane could not show.
    pub fn retry(&mut self, at: usize, cx: &mut Context<Self>) {
        let Some(pane) = self.pane.get_mut(at) else {
            return;
        };
        if pane.meta.is_some() {
            self.refresh(at, cx);
            return;
        }
        pane.fault = None;
        match pane.place.clone() {
            Some(place) if place.bucket.is_none() => {
                pane.opening = true;
                self.load_bucket(&place.remote, cx)
            }
            Some(_) => self.open(at, Duration::ZERO, cx),
            None => {}
        }
        cx.notify();
    }

    /// A click beside the rows, unless it began on something else.
    pub(crate) fn click_blank(&mut self, spot: &Spot, cx: &mut Context<Self>) {
        if self.press.finish(spot).is_some() {
            self.empty(spot, cx);
        }
    }
    pub(crate) fn empty(&mut self, spot: &Spot, cx: &mut Context<Self>) {
        let Some((at, _)) = self.find_spot(spot) else {
            return;
        };
        self.enter(at, cx);
        self.intend();
        self.select(cx, |selection, _| selection.clear());
    }

    /// How wide a column is. Each level keeps its own width while the window is open.
    pub fn width(&self, at: usize) -> f32 {
        self.wide.get(at).copied().unwrap_or(WIDTH)
    }
    pub(crate) fn widen(&mut self, at: usize, width: f32, cx: &mut Context<Self>) {
        if self.wide.len() <= at {
            self.wide.resize(at + 1, WIDTH);
        }
        self.wide[at] = width.round().clamp(NARROW, WIDE);
        cx.notify();
    }

    /// The file whose details follow the last column.
    pub fn summary(&self) -> Option<&Row> {
        if !self.style.detail {
            return None;
        }
        self.location()?;
        self.selection.only().filter(|row| !row.is_folder())
    }
}
