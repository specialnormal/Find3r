//! One folder on screen: its rows, how it was opened and where it is scrolled to.
use crate::{
    contract::{Arrangement, Listing, Location, Row},
    state::{listing, place::Place},
};
use gpui::{Task, UniformListScrollHandle};
use std::collections::HashMap;

pub struct Pane {
    /// `None` only while the window shows nothing at all.
    pub place: Option<Place>,
    /// Tells an answer for this pane from one for a pane that was here before.
    pub(crate) serial: u64,
    /// Opens and then watches the listing. Dropping it interrupts both.
    pub(crate) watch: Option<Task<()>>,
    pub listing: listing::Listing<Row>,
    /// `None` at a remote's root, whose rows are its buckets, and until the listing has opened.
    pub meta: Option<Listing>,
    pub opening: bool,
    /// Opening waits until the keyboard has rested on this folder.
    pub(crate) resting: bool,
    /// Opening takes long enough to say so.
    pub slow: bool,
    pub(crate) tardy: Option<Task<()>>,
    pub fault: Option<String>,
    /// The order and filter last asked for.
    pub(crate) asked: Option<Arrangement>,
    pub(crate) arrange: Option<Task<()>>,
    /// Pages on their way, by offset. Dropping one interrupts it.
    pub(crate) page: HashMap<usize, Task<()>>,
    /// Icons per line, set while drawing.
    pub across: usize,
    pub scroll: UniformListScrollHandle,
    /// A row to keep in view across a change of view.
    pub keep: Option<usize>,
    /// The row that leads to the next column was brought into sight. After that, the user decides.
    pub(crate) led: bool,
    /// Rows in each group, in order. Empty while nothing is grouped.
    pub span: Vec<usize>,
}

impl Pane {
    pub(crate) fn new(serial: u64, place: Option<Place>) -> Self {
        Self {
            place,
            serial,
            watch: None,
            listing: listing::Listing::default(),
            meta: None,
            opening: false,
            resting: false,
            slow: false,
            tardy: None,
            fault: None,
            asked: None,
            arrange: None,
            page: HashMap::new(),
            across: 1,
            scroll: UniformListScrollHandle::new(),
            keep: None,
            led: false,
            span: Vec::new(),
        }
    }
    /// Points scrolled down, and points in sight. Both are zero before the first draw.
    pub fn view(&self) -> (f32, f32) {
        let handle = &self.scroll.0.borrow().base_handle;
        (
            -f32::from(handle.offset().y),
            handle.bounds().size.height.into(),
        )
    }
    pub fn listing_id(&self) -> Option<&str> {
        Some(&self.meta.as_ref()?.listing_id)
    }
    /// `None` at a remote's root.
    pub fn location(&self) -> Option<Location> {
        Location::of(self.place.as_ref()?)
    }
    /// It has a listing, or is about to.
    pub fn live(&self) -> bool {
        self.location().is_some() && (self.opening || self.meta.is_some())
    }
    /// A folder whose listing was closed to keep others open. It opens again when the keyboard enters it.
    pub fn asleep(&self) -> bool {
        self.location().is_some() && !self.live() && self.fault.is_none()
    }
    /// The whole folder is known, and nothing is in it.
    pub fn empty(&self) -> bool {
        self.listing.count() == 0 && self.meta.as_ref().is_some_and(|meta| meta.complete)
    }
}
