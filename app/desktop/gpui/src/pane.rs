//! One folder on screen: its rows, how it was opened and where it is scrolled to.
use crate::{
    contract::{Listing, Row},
    state::{listing, place::Place},
};
use gpui::{Task, UniformListScrollHandle};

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
    pub fault: Option<String>,
    pub(crate) arrange: Option<Task<()>>,
    /// Icons per line, set while drawing.
    pub across: usize,
    pub scroll: UniformListScrollHandle,
    /// A row to keep in view across a change of view.
    pub keep: Option<usize>,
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
            fault: None,
            arrange: None,
            across: 1,
            scroll: UniformListScrollHandle::new(),
            keep: None,
        }
    }
    pub fn listing_id(&self) -> Option<&str> {
        Some(&self.meta.as_ref()?.listing_id)
    }
}
