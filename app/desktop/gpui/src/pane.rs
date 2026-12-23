//! One folder on screen: its rows, how it was opened and where it is scrolled to.
use crate::{
    contract::{Arrangement, Listing, ListingTarget, Location, Row},
    state::{listing, place::Place},
};
use gpui::{ScrollHandle, Task, UniformListScrollHandle, point, px};
use std::collections::HashMap;

pub struct Pane {
    /// `None` only while the window shows nothing at all.
    pub place: Option<Place>,
    /// Shows every key that begins with this instead of the folder's own rows.
    pub search: Option<String>,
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
    /// The search for the row to bring into sight.
    pub(crate) seek: Option<Task<()>>,
    /// Icons per line, set while drawing.
    pub across: usize,
    pub scroll: UniformListScrollHandle,
    /// The gallery's own, which scrolls sideways.
    pub strip: ScrollHandle,
    /// A row to keep in view across a change of view.
    pub keep: Option<usize>,
    /// The row that leads to the next column was brought into sight. After that, the user decides.
    pub(crate) led: bool,
}

impl Pane {
    pub(crate) fn new(serial: u64, place: Option<Place>) -> Self {
        Self {
            place,
            search: None,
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
            seek: None,
            across: 1,
            scroll: UniformListScrollHandle::new(),
            strip: ScrollHandle::new(),
            keep: None,
            led: false,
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
    /// Points scrolled along the gallery's strip, and points in sight.
    pub fn sight(&self) -> (f32, f32) {
        (
            -f32::from(self.strip.offset().x),
            self.strip.bounds().size.width.into(),
        )
    }
    /// Something above the rows in sight became taller by so much, and they stay where they are.
    pub(crate) fn shift(&self, by: f32) {
        let handle = &self.scroll.0.borrow().base_handle;
        let offset = handle.offset();
        if by != 0. && offset.y < px(0.) {
            handle.set_offset(point(offset.x, (offset.y - px(by)).min(px(0.))));
        }
    }
    /// Rows in each group, in order. Read from the last news every time: at midnight it changes under one revision.
    pub fn span(&self) -> Vec<usize> {
        let group = self.meta.iter().flat_map(|meta| &meta.group);
        group.map(|group| group.count).collect()
    }
    pub fn label(&self, span: usize) -> &str {
        let group = self.meta.as_ref().and_then(|meta| meta.group.get(span));
        group.map_or("", |group| &group.label)
    }
    /// Groups were chosen, and the rows are still in the order they arrive in.
    pub fn unsorted(&self) -> bool {
        matches!(&self.meta, Some(meta) if !meta.sorted)
    }
    pub fn listing_id(&self) -> Option<&str> {
        Some(&self.meta.as_ref()?.listing_id)
    }
    /// `None` at a remote's root.
    pub fn location(&self) -> Option<Location> {
        Location::of(self.place.as_ref()?)
    }
    pub(crate) fn target(&self) -> Option<ListingTarget> {
        let location = self.location()?;
        Some(match self.search.clone() {
            Some(start) => ListingTarget::Search { location, start },
            None => ListingTarget::Folder { location },
        })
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
