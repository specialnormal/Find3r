//! The part of a listing this window holds. The helper owns the whole of it.
use std::{
    collections::{BTreeMap, HashSet},
    ops::Range,
};

pub const PAGE: usize = 200;
/// About 8,000 rows, far more than any screen shows. Panes side by side share them; see [`Listing::bound`].
pub const KEEP: usize = 40;
/// The most pages one listing waits for. A fling asks for more, and only the last of them still matter.
const PENDING: usize = 6;

/// The key identifies a row. Its position is only where it was last seen.
pub trait Row {
    fn key(&self) -> &str;
}

#[derive(Debug)]
struct Page<R> {
    revision: u64,
    row: Vec<R>,
}

#[derive(Debug)]
pub struct Listing<R> {
    revision: u64,
    count: usize,
    /// The rows are from an earlier look, and what is there by now is not known yet.
    copy: bool,
    page: BTreeMap<usize, Page<R>>,
    pending: HashSet<usize>,
    /// The most pages held, and the pages last asked for, which stay whatever the limit.
    limit: usize,
    near: Range<usize>,
}

impl<R> Default for Listing<R> {
    fn default() -> Self {
        Self {
            revision: 0,
            count: 0,
            copy: false,
            page: BTreeMap::new(),
            pending: HashSet::new(),
            limit: KEEP,
            near: 0..0,
        }
    }
}

impl<R: Row> Listing<R> {
    pub fn count(&self) -> usize {
        self.count
    }
    pub fn revision(&self) -> u64 {
        self.revision
    }

    pub fn is_copy(&self) -> bool {
        self.copy
    }
    /// Says whether the rows are a copy. Those that were read again never are one again, so `false` means late news.
    pub fn admit(&mut self, copy: bool) -> bool {
        if copy && !self.copy && self.revision > 0 {
            return false;
        }
        self.copy = copy;
        true
    }

    /// Announces the listing's current revision and length. Older news is ignored.
    /// Rows on screen stay until their replacements arrive, so nothing flickers.
    pub fn announce(&mut self, revision: u64, count: usize) -> bool {
        if revision < self.revision {
            return false;
        }
        if revision > self.revision {
            self.pending.clear();
        }
        self.revision = revision;
        self.count = count;
        self.page.retain(|page, _| page * PAGE < count);
        true
    }

    /// The offsets of pages to fetch so that `range` is complete and current.
    /// Each is returned once until it is accepted, refused or outdated.
    pub fn want(&mut self, range: Range<usize>) -> Vec<usize> {
        let end = range.end.min(self.count);
        if range.start >= end {
            return Vec::new();
        }
        let near = range.start / PAGE..(end - 1) / PAGE + 1;
        let new = near.clone().filter(|page| !self.pending.contains(page));
        if self.pending.len() + new.count() > PENDING {
            self.pending.retain(|page| near.contains(page));
        }
        self.near = near.clone();
        let mut offset = Vec::new();
        for page in near {
            if !self.complete(page) && self.pending.insert(page) {
                offset.push(page * PAGE);
            }
        }
        offset
    }

    fn complete(&self, page: usize) -> bool {
        self.page.get(&page).is_some_and(|held| {
            held.revision == self.revision && held.row.len() >= PAGE.min(self.count - page * PAGE)
        })
    }

    /// Stores a page unless the listing has changed since it was asked for.
    pub fn accept(&mut self, revision: u64, offset: usize, row: Vec<R>) -> bool {
        if revision != self.revision {
            return false;
        }
        let page = offset / PAGE;
        self.pending.remove(&page);
        self.page.insert(page, Page { revision, row });
        let near = if self.near.is_empty() {
            page..page + 1
        } else {
            self.near.clone()
        };
        self.trim(near);
        true
    }

    /// Whether a page is still on its way. The request for one that is not wanted any more can be dropped.
    pub fn waits(&self, offset: usize) -> bool {
        self.pending.contains(&(offset / PAGE))
    }
    pub fn held(&self) -> usize {
        self.page.len()
    }
    /// How many pages the last range asked for takes.
    pub fn near(&self) -> usize {
        self.near.len()
    }
    /// Sets how many pages may be held, and lets go of the ones farthest from the last range asked for.
    pub fn bound(&mut self, limit: usize) {
        self.limit = limit;
        self.trim(self.near.clone());
    }
    fn trim(&mut self, near: Range<usize>) {
        let far =
            |page: &usize| near.start.saturating_sub(*page) + (page + 1).saturating_sub(near.end);
        while self.page.len() > self.limit {
            let end = [self.page.keys().next(), self.page.keys().next_back()];
            let gone = end.into_iter().flatten().copied().max_by_key(far);
            // What is in sight stays, even beyond the limit.
            let Some(gone) = gone.filter(|page| far(page) > 0) else {
                break;
            };
            self.page.remove(&gone);
        }
    }

    /// Lets a failed page be asked for again.
    pub fn refuse(&mut self, revision: u64, offset: usize) {
        if revision == self.revision {
            self.pending.remove(&(offset / PAGE));
        }
    }

    pub fn row(&self, index: usize) -> Option<&R> {
        if index >= self.count {
            return None;
        }
        self.page.get(&(index / PAGE))?.row.get(index % PAGE)
    }

    /// The row at a position of the current revision. A row that [`Self::row`] still shows
    /// from an earlier order is not at that position any more.
    pub fn current(&self, index: usize) -> Option<&R> {
        let held = self.page.get(&(index / PAGE))?;
        (held.revision == self.revision)
            .then(|| self.row(index))
            .flatten()
    }

    /// Where a key is now, if its page is held.
    pub fn find(&self, key: &str) -> Option<usize> {
        self.page
            .iter()
            .filter(|(_, held)| held.revision == self.revision)
            .find_map(|(page, held)| {
                let at = held.row.iter().position(|row| row.key() == key)?;
                Some(page * PAGE + at)
            })
    }

    /// Where a row is drawn: at its place, or until that is known where it was in the order before.
    pub fn drawn(&self, key: &str) -> Option<usize> {
        self.find(key).or_else(|| {
            self.page.iter().find_map(|(page, held)| {
                let at = held.row.iter().position(|row| row.key() == key)?;
                Some(page * PAGE + at).filter(|index| *index < self.count)
            })
        })
    }

    /// Every row between two positions, or `None` while some are not held or not current.
    pub fn span(&self, from: usize, to: usize) -> Option<Vec<&R>> {
        let (from, to) = (from.min(to), from.max(to));
        if (from / PAGE..=to / PAGE).any(|page| !self.complete(page)) {
            return None;
        }
        (from..=to).map(|index| self.row(index)).collect()
    }
}

#[cfg(test)]
mod test {
    use super::*;

    #[test]
    fn rows_that_were_read_again_are_never_a_copy_again() {
        let mut listing = Listing::<String>::default();
        assert!(listing.admit(true) && listing.announce(1, 3));
        assert!(listing.admit(true) && listing.is_copy());
        assert!(listing.admit(false) && !listing.is_copy());
        assert!(!listing.admit(true) && !listing.is_copy());
    }

    impl Row for String {
        fn key(&self) -> &str {
            self
        }
    }
    fn rows(range: Range<usize>, mark: &str) -> Vec<String> {
        range.map(|index| format!("{mark}{index}")).collect()
    }

    #[test]
    fn asks_once_for_each_missing_page() {
        let mut listing = Listing::<String>::default();
        listing.announce(1, 1000);
        assert_eq!(listing.want(150..450), [0, 200, 400]);
        assert_eq!(listing.want(150..450), [0; 0]);
        listing.accept(1, 0, rows(0..200, "a"));
        listing.refuse(1, 200);
        assert_eq!(listing.want(0..450), [200]);
    }

    #[test]
    fn a_row_is_drawn_where_it_was_until_its_new_place_is_known() {
        let mut listing = Listing::default();
        listing.announce(1, 3);
        listing.accept(1, 0, ["a", "b", "c"].map(String::from).into());
        listing.announce(2, 2);
        assert_eq!((listing.find("b"), listing.drawn("b")), (None, Some(1)));
        assert_eq!(listing.drawn("c"), None, "past the end");
        listing.accept(2, 0, ["b", "c"].map(String::from).into());
        assert_eq!((listing.drawn("b"), listing.drawn("a")), (Some(0), None));
    }

    #[test]
    fn never_asks_past_the_end() {
        let mut listing = Listing::<String>::default();
        assert_eq!(listing.want(0..50), [0; 0]);
        listing.announce(1, 30);
        assert_eq!(listing.want(0..500), [0]);
        listing.accept(1, 0, rows(0..30, "a"));
        assert_eq!(listing.want(0..500), [0; 0]);
        assert_eq!(listing.row(30), None);
    }

    #[test]
    fn a_reply_for_an_older_revision_is_dropped() {
        let mut listing = Listing::default();
        listing.announce(1, 400);
        listing.want(0..10);
        listing.announce(2, 400);
        assert!(!listing.accept(1, 0, rows(0..200, "old")));
        assert_eq!(listing.row(0), None);
        assert_eq!(listing.want(0..10), [0]);
        assert!(listing.accept(2, 0, rows(0..200, "new")));
        assert_eq!(listing.row(0).unwrap(), "new0");
        assert!(!listing.announce(1, 5));
        assert_eq!(listing.count(), 400);
    }

    #[test]
    fn rows_stay_visible_until_their_replacement_arrives() {
        let mut listing = Listing::default();
        listing.announce(1, 200);
        listing.accept(1, 0, rows(0..200, "old"));
        listing.announce(2, 200);
        assert_eq!(listing.row(3).unwrap(), "old3");
        assert_eq!(listing.want(0..10), [0]);
        assert_eq!(listing.span(0, 3), None);
        assert_eq!(
            listing.current(3),
            None,
            "but it is no longer the fourth row"
        );
        assert_eq!(listing.find("old3"), None);
    }

    #[test]
    fn a_short_page_is_fetched_again_once_more_rows_exist() {
        let mut listing = Listing::default();
        listing.announce(1, 50);
        listing.accept(1, 0, rows(0..50, "a"));
        listing.announce(1, 120);
        assert_eq!(listing.want(0..60), [0]);
    }

    #[test]
    fn a_shrunken_listing_forgets_what_is_past_its_end() {
        let mut listing = Listing::default();
        listing.announce(1, 400);
        listing.accept(1, 200, rows(200..400, "a"));
        listing.announce(2, 100);
        assert_eq!(listing.find("a250"), None);
    }

    #[test]
    fn a_key_is_found_where_it_is_now() {
        let mut listing = Listing::default();
        listing.announce(1, 400);
        listing.accept(1, 0, rows(0..200, "a"));
        listing.announce(2, 400);
        listing.accept(2, 200, rows(0..200, "a"));
        assert_eq!(listing.find("a5"), Some(205));
    }

    #[test]
    fn a_span_needs_every_row() {
        let mut listing = Listing::default();
        listing.announce(1, 600);
        listing.accept(1, 0, rows(0..200, "a"));
        listing.accept(1, 400, rows(400..600, "a"));
        assert_eq!(listing.span(2, 1).unwrap(), ["a1", "a2"]);
        assert_eq!(listing.span(100, 450), None);
    }

    #[test]
    fn a_smaller_share_lets_go_of_far_pages_but_never_of_those_in_sight() {
        let mut listing = Listing::default();
        listing.announce(1, 100_000);
        for page in 0..10 {
            listing.accept(1, page * PAGE, rows(page * PAGE..(page + 1) * PAGE, "a"));
        }
        listing.want(700..1_100);
        assert_eq!(listing.near(), 3);
        listing.bound(4);
        assert_eq!(listing.held(), 4);
        listing.bound(1);
        let held: Vec<_> = (0..10)
            .filter(|page| listing.row(page * PAGE).is_some())
            .collect();
        assert_eq!(held, [3, 4, 5], "the last range asked for");
        // A page that arrives late, from where the view was before, does not push one of these out.
        listing.accept(1, 0, rows(0..200, "a"));
        assert!(listing.row(0).is_none() && listing.row(700).is_some());
    }

    #[test]
    fn a_fling_leaves_only_a_few_requests_open() {
        let mut listing = Listing::<String>::default();
        listing.announce(1, 100_000);
        for page in 0..50 {
            listing.want(page * PAGE..page * PAGE + 10);
        }
        let open = (0..50).filter(|page| listing.waits(page * PAGE)).count();
        assert!(open <= PENDING, "{open}");
        assert!(listing.waits(49 * PAGE));
        assert_eq!(
            listing.want(0..10),
            [0],
            "a dropped one may be asked for again"
        );
    }

    #[test]
    fn scrolling_a_huge_listing_keeps_only_nearby_pages() {
        let mut listing = Listing::default();
        listing.announce(1, 100_000);
        for page in 0..100 {
            listing.accept(1, page * PAGE, rows(page * PAGE..(page + 1) * PAGE, "a"));
        }
        assert_eq!(listing.row(0), None);
        assert!(listing.row(99 * PAGE).is_some());
        assert!(listing.row(61 * PAGE).is_some());
        assert_eq!(listing.row(59 * PAGE), None);
    }
}
