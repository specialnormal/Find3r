//! Dragging the selection onto another folder. What will happen is said before the rows are let go of.
use crate::{
    contract::{JobRequest, JobSource, Location, Picked},
    finder::{CHANGED, Finder},
    press::Spot,
    state::{
        carry::{Verb, verb},
        place::Place,
    },
};
use gpui::{prelude::*, *};

/// Said in the same words by both apps.
const LOST: &str = "The selection changed during the drag. Nothing was moved or copied.";

/// What a drag of rows carries for GPUI. The finder knows the rest.
pub struct Load;

pub struct Carry {
    source: JobSource,
    from: Place,
    /// The rows come from a search and may be in any folder.
    search: bool,
    /// The one item, or how many there are.
    pub name: Option<String>,
    pub count: u64,
    /// The place under the pointer.
    over: Option<Place>,
}

impl Finder {
    /// Takes hold of the selection, or first of the row under the pointer.
    pub(crate) fn lift(&mut self, spot: &Spot, cx: &mut Context<Self>) {
        self.carry = None;
        if self.busy() || self.dead || !self.press.holds(spot) {
            return;
        }
        if !self.point(spot, cx) || !self.ready(cx) {
            return;
        }
        let only = self.selection.only().map(|row| row.name().to_owned());
        self.carry = self
            .source()
            .zip(self.place().cloned())
            .map(|(source, from)| Carry {
                source,
                from,
                search: self.searching(),
                name: only,
                count: self.selection.count(),
                over: None,
            });
        cx.notify();
    }

    /// What letting go here would do. Nothing for a place that cannot take the rows.
    fn verb(&self, to: &Place, copy: bool) -> Option<Verb> {
        let carry = self.carry.as_ref()?;
        let key = match &carry.source.selection {
            Picked::Pick { key } => key.as_slice(),
            // Only the helper knows them, and it refuses a folder inside itself.
            Picked::Manifest { .. } => &[],
        };
        verb(&carry.from, key, to, copy, carry.search)
    }
    /// The place under the pointer and what would happen there.
    pub fn aimed(&self, copy: bool) -> Option<(&Place, Verb)> {
        let over = self.carry.as_ref()?.over.as_ref()?;
        Some((over, self.verb(over, copy)?))
    }
    pub(crate) fn hover(&mut self, over: Option<Place>, cx: &mut Context<Self>) {
        if let Some(carry) = &mut self.carry
            && carry.over != over
        {
            carry.over = over;
            cx.notify();
        }
    }
    /// Does what was said last, and nothing if the place or the rows are not those any more.
    pub(crate) fn let_go(&mut self, to: &Place, copy: bool, cx: &mut Context<Self>) {
        let verb = self.verb(to, copy);
        let Some((carry, target)) = self.carry.take().zip(Location::of(to)) else {
            return;
        };
        if verb.is_some() {
            let held = self.settled() && self.source().as_ref() == Some(&carry.source);
            if !held || carry.over.as_ref() != Some(to) {
                self.note = Some(if held { CHANGED } else { LOST }.into());
                cx.notify();
                return;
            }
            self.intend();
        }
        let source = self.listed(carry.source);
        match verb {
            Some(Verb::Copy) => self.plan(JobRequest::Copy { source, target }, cx),
            Some(Verb::Move) => self.plan(JobRequest::Move { source, target }, cx),
            None => cx.notify(),
        }
    }
    /// The pointer is over the part of a pane that is in sight. Rows reach beyond it.
    pub(crate) fn sighted(&self, at: usize, position: Point<Pixels>) -> bool {
        let Some(pane) = self.pane.get(at) else {
            return false;
        };
        let list = pane.scroll.0.borrow().base_handle.bounds();
        list.contains(&position) || pane.strip.bounds().contains(&position)
    }
}
