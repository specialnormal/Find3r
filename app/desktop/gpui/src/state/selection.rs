//! What is selected, held by key. A range too large to name is a manifest the helper froze.
use super::listing::{Listing, Row};
use crate::contract::{EXCEPT_LIMIT, Manifest, PICK_LIMIT, Picked};
use std::{collections::BTreeMap, ops::Range};

/// A row someone pointed at. The position is trusted only in the revision it was seen in.
#[derive(Clone, Debug, PartialEq)]
struct Mark {
    key: String,
    index: usize,
    revision: u64,
}

/// A row chosen by name, and the last revision known to contain it.
#[derive(Clone, Debug)]
struct Pick<R> {
    row: R,
    revision: u64,
}

#[derive(Clone, Debug)]
struct Frozen<R> {
    manifest: Manifest,
    revision: u64,
    range: Range<usize>,
    except: BTreeMap<String, R>,
}

#[derive(Clone, Debug)]
pub struct Selection<R> {
    row: BTreeMap<String, Pick<R>>,
    frozen: Option<Frozen<R>>,
    /// Where a Shift selection starts, and where the keyboard is.
    anchor: Option<Mark>,
    cursor: Option<Mark>,
}

impl<R> Default for Selection<R> {
    fn default() -> Self {
        Self {
            row: BTreeMap::new(),
            frozen: None,
            anchor: None,
            cursor: None,
        }
    }
}

impl<R: Row + Clone> Selection<R> {
    pub fn count(&self) -> u64 {
        match &self.frozen {
            Some(frozen) => frozen.manifest.count - frozen.except.len() as u64,
            None => self.row.len() as u64,
        }
    }
    pub fn is_empty(&self) -> bool {
        self.count() == 0
    }
    /// A manifest is known here by position, so a row from an earlier order is never in it.
    pub fn has(&self, listing: &Listing<R>, index: usize, key: &str) -> bool {
        match &self.frozen {
            Some(frozen) => {
                frozen.revision == listing.revision()
                    && frozen.range.contains(&index)
                    && listing.current(index).is_some()
                    && !frozen.except.contains_key(key)
            }
            None => self.row.contains_key(key),
        }
    }
    /// Total size, given how to size one row.
    pub fn size(&self, size: impl Fn(&R) -> u64) -> u64 {
        match &self.frozen {
            Some(frozen) => frozen
                .manifest
                .size
                .saturating_sub(frozen.except.values().map(size).sum()),
            None => self.row.values().map(|pick| size(&pick.row)).sum(),
        }
    }
    /// Every selected row, or `None` when only the helper knows them all.
    pub fn row(&self) -> Option<impl Iterator<Item = &R>> {
        self.frozen
            .is_none()
            .then(|| self.row.values().map(|pick| &pick.row))
    }
    pub fn only(&self) -> Option<&R> {
        if self.frozen.is_some() || self.row.len() != 1 {
            return None;
        }
        self.row.values().next().map(|pick| &pick.row)
    }
    /// The manifest covers rows loaded when it was made, and the provider has more.
    pub fn more_exist(&self) -> bool {
        self.frozen
            .as_ref()
            .is_some_and(|frozen| frozen.manifest.more_exist)
    }
    pub fn manifest(&self) -> Option<&str> {
        Some(&self.frozen.as_ref()?.manifest.manifest_id)
    }
    pub fn cursor(&self) -> Option<&str> {
        Some(&self.cursor.as_ref()?.key)
    }
    pub fn picked(&self) -> Option<Picked> {
        if self.is_empty() {
            return None;
        }
        Some(match &self.frozen {
            Some(frozen) => Picked::Manifest {
                manifest_id: frozen.manifest.manifest_id.clone(),
                except: frozen.except.keys().cloned().collect(),
            },
            None => Picked::Pick {
                key: self.row.keys().cloned().collect(),
            },
        })
    }

    pub fn clear(&mut self) {
        *self = Self::default();
    }

    /// The revision a row is known to be in. A row still shown from an earlier order may be gone by now, and so may one
    /// of a copy.
    fn known(listing: &Listing<R>, index: usize, key: &str) -> u64 {
        let known =
            !listing.is_copy() && listing.current(index).is_some_and(|row| row.key() == key);
        if known { listing.revision() } else { 0 }
    }
    fn mark(listing: &Listing<R>, index: usize, key: &str) -> Option<Mark> {
        Some(Mark {
            key: key.into(),
            index,
            revision: Self::known(listing, index, key),
        })
    }
    fn pick(listing: &Listing<R>, index: usize, row: &R) -> Pick<R> {
        Pick {
            row: row.clone(),
            revision: Self::known(listing, index, row.key()),
        }
    }

    /// Picked rows not yet known to be in the listing as it is now. Nothing may act on them.
    pub fn unproved(&self, listing: &Listing<R>) -> Vec<String> {
        self.row
            .iter()
            .filter(|(_, pick)| pick.revision != listing.revision())
            .map(|(key, _)| key.clone())
            .collect()
    }
    /// Whether a row is picked by its name.
    pub fn names(&self, key: &str) -> bool {
        self.row.contains_key(key)
    }
    /// Lets go of a row that is not in the listing any more.
    pub fn forget(&mut self, key: &str) {
        self.row.remove(key);
        for mark in [&mut self.anchor, &mut self.cursor] {
            mark.take_if(|mark| mark.key == key);
        }
    }
    fn place(listing: &Listing<R>, mark: &Option<Mark>) -> Option<usize> {
        let mark = mark.as_ref()?;
        if mark.revision == listing.revision() {
            return Some(mark.index);
        }
        listing.find(&mark.key)
    }
    pub fn at(&self, listing: &Listing<R>) -> Option<usize> {
        Self::place(listing, &self.cursor)
    }

    pub fn set(&mut self, listing: &Listing<R>, index: usize) {
        if let Some(row) = listing.row(index) {
            self.clear();
            self.row
                .insert(row.key().into(), Self::pick(listing, index, row));
            self.anchor = Self::mark(listing, index, row.key());
            self.cursor = self.anchor.clone();
        }
    }

    /// `false` when the row cannot be added: explicit picks and exceptions are bounded.
    pub fn toggle(&mut self, listing: &Listing<R>, index: usize) -> bool {
        let Some(row) = listing.row(index) else {
            return false;
        };
        let key = row.key();
        if let Some(frozen) = &mut self.frozen {
            if !frozen.range.contains(&index) || listing.current(index).is_none() {
                return false;
            }
            if frozen.except.remove(key).is_none() {
                if frozen.except.len() == EXCEPT_LIMIT {
                    return false;
                }
                frozen.except.insert(key.into(), row.clone());
            }
        } else if self.row.remove(key).is_none() {
            if self.row.len() == PICK_LIMIT {
                return false;
            }
            self.row.insert(key.into(), Self::pick(listing, index, row));
        }
        // Nobody sees a cursor on a row that is not selected any more, so it goes to one that is.
        let index = self.nearest(listing, index).unwrap_or(index);
        if let Some(row) = listing.row(index) {
            self.anchor = Self::mark(listing, index, row.key());
            self.cursor = self.anchor.clone();
        }
        true
    }
    /// The closest selected row, the one itself first.
    fn nearest(&self, listing: &Listing<R>, index: usize) -> Option<usize> {
        let has = |at: &usize| {
            let row = listing.row(*at);
            row.is_some_and(|row| self.has(listing, *at, row.key()))
        };
        (0..listing.count())
            .flat_map(|away| [index.checked_sub(away), index.checked_add(away)])
            .flatten()
            .find(has)
    }

    /// Selects from the anchor to `index`. A range that is too long, or not fully held here,
    /// is returned for the helper to freeze; see [`Self::freeze`].
    pub fn extend(&mut self, listing: &Listing<R>, index: usize) -> Result<(), Range<usize>> {
        let from = Self::place(listing, &self.anchor).unwrap_or(index);
        let range = from.min(index)..from.max(index) + 1;
        if let Some(row) = listing.current(index) {
            self.cursor = Self::mark(listing, index, row.key());
        }
        if self.anchor.is_none() {
            self.anchor = self.cursor.clone();
        }
        let span = (range.len() <= PICK_LIMIT)
            .then(|| listing.span(range.start, range.end - 1))
            .flatten();
        let Some(span) = span else {
            return Err(range);
        };
        self.frozen = None;
        self.row = span
            .into_iter()
            .map(|row| {
                let pick = Pick {
                    row: row.clone(),
                    revision: listing.revision(),
                };
                (row.key().to_owned(), pick)
            })
            .collect();
        Ok(())
    }

    /// Takes a manifest, and with it the rows it says it holds, whatever was asked for. The anchor and cursor stay.
    pub fn freeze(&mut self, manifest: Manifest) {
        self.row.clear();
        self.frozen = Some(Frozen {
            revision: manifest.revision,
            range: manifest.start..manifest.end,
            manifest,
            except: BTreeMap::new(),
        });
    }

    /// A manifest's rows are known here only by position, so a new order drops it: showing
    /// the wrong rows as selected is worse than selecting again. Returns true if dropped.
    pub fn settle(&mut self, listing: &Listing<R>) -> bool {
        let lost = self
            .frozen
            .as_ref()
            .is_some_and(|frozen| frozen.revision != listing.revision());
        if lost {
            self.clear();
        }
        lost
    }

    /// The helper found a row at `index` of the current revision.
    pub fn moved(&mut self, listing: &Listing<R>, key: &str, index: usize) {
        if let Some(pick) = self.row.get_mut(key) {
            pick.revision = listing.revision();
        }
        for mark in [&mut self.anchor, &mut self.cursor].into_iter().flatten() {
            if mark.key == key {
                mark.index = index;
                mark.revision = listing.revision();
            }
        }
    }
}

#[cfg(test)]
mod test {
    use super::super::listing::PAGE;
    use super::*;

    fn listing(order: &[&str]) -> Listing<String> {
        let mut listing = Listing::default();
        listing.announce(1, order.len());
        listing.accept(1, 0, order.iter().map(|key| key.to_string()).collect());
        listing
    }
    fn long(count: usize) -> Listing<String> {
        let mut listing = Listing::default();
        listing.announce(1, count);
        listing.accept(1, 0, (0..PAGE).map(|index| format!("k{index}")).collect());
        listing
    }
    fn manifest(range: Range<usize>) -> Manifest {
        let count = range.len() as u64;
        Manifest {
            manifest_id: "m".into(),
            listing_id: "l".into(),
            revision: 1,
            start: range.start,
            end: range.end,
            count,
            size: count * 10,
            more_exist: true,
        }
    }
    fn keys(selection: &Selection<String>) -> Vec<&str> {
        selection.row().unwrap().map(String::as_str).collect()
    }

    #[test]
    fn a_click_replaces_and_a_command_click_toggles() {
        let listing = listing(&["a", "b", "c"]);
        let mut selection = Selection::default();
        selection.set(&listing, 0);
        selection.toggle(&listing, 1);
        assert_eq!(keys(&selection), ["a", "b"]);
        selection.toggle(&listing, 0);
        assert_eq!(selection.only().unwrap(), "b");
        assert_eq!(selection.cursor(), Some("b"), "the next arrow starts there");
        selection.toggle(&listing, 1);
        assert_eq!(selection.cursor(), Some("b"), "nothing else is selected");
        selection.set(&listing, 2);
        assert_eq!(keys(&selection), ["c"]);
    }

    #[test]
    fn shift_grows_and_shrinks_around_the_same_anchor() {
        let listing = listing(&["a", "b", "c", "d", "e"]);
        let mut selection = Selection::default();
        selection.set(&listing, 2);
        selection.extend(&listing, 4).unwrap();
        assert_eq!(keys(&selection), ["c", "d", "e"]);
        selection.extend(&listing, 1).unwrap();
        assert_eq!(keys(&selection), ["b", "c"]);
        assert_eq!(selection.cursor(), Some("b"));
    }

    #[test]
    fn a_range_not_held_here_is_frozen_by_the_helper() {
        let listing = long(5_000);
        let mut selection = Selection::default();
        selection.set(&listing, 5);
        assert_eq!(selection.extend(&listing, 4_000), Err(5..4_001));
        assert_eq!(keys(&selection), ["k5"], "nothing changes before the reply");

        // The listing turned out to be shorter than the range asked for.
        selection.freeze(manifest(5..3_996));
        assert_eq!(selection.count(), 3_991);
        assert!(selection.has(&listing, 100, "k100") && !selection.has(&listing, 4, "k4"));
        let mut below = long(5_000);
        below.accept(
            1,
            3_800,
            (3_800..4_000).map(|index| format!("k{index}")).collect(),
        );
        assert!(selection.has(&below, 3_995, "k3995") && !selection.has(&below, 3_996, "k3996"));
        assert!(selection.toggle(&listing, 7));
        assert!(!selection.has(&listing, 7, "k7"));
        assert_eq!(selection.count(), 3_990);
        assert_eq!(selection.size(|_| 10), 39_900);
        assert_eq!(
            selection.picked(),
            Some(Picked::Manifest {
                manifest_id: "m".into(),
                except: vec!["k7".into()]
            })
        );
        assert!(!selection.toggle(&listing, 2), "outside the frozen range");
    }

    #[test]
    fn shift_works_from_an_anchor_that_scrolled_out_of_memory() {
        let mut listing = long(100_000);
        let mut selection = Selection::default();
        selection.set(&listing, 3);
        for page in 1..60 {
            listing.accept(1, page * PAGE, vec!["x".into(); PAGE]);
        }
        assert_eq!(listing.row(3), None);
        assert_eq!(selection.extend(&listing, 11_000), Err(3..11_001));
    }

    #[test]
    fn a_new_order_keeps_picked_keys_and_drops_a_manifest() {
        let mut selection = Selection::default();
        selection.set(&listing(&["a", "b"]), 0);
        let mut sorted = listing(&["z", "a", "b"]);
        sorted.announce(2, 3);
        sorted.accept(2, 0, ["z", "a", "b"].map(String::from).into());
        assert!(!selection.settle(&sorted));
        assert!(selection.has(&sorted, 1, "a"));
        assert_eq!(selection.at(&sorted), Some(1));

        selection.freeze(manifest(0..3));
        assert!(selection.settle(&sorted));
        assert_eq!(selection.picked(), None);
    }

    #[test]
    fn a_pick_must_be_found_again_in_every_new_order() {
        let mut listing = listing(&["a", "b", "c"]);
        let mut selection = Selection::default();
        selection.set(&listing, 0);
        selection.extend(&listing, 1).unwrap();
        assert!(selection.unproved(&listing).is_empty());
        listing.announce(2, 3);
        assert_eq!(selection.unproved(&listing), ["a", "b"]);
        selection.moved(&listing, "a", 2);
        assert_eq!(selection.unproved(&listing), ["b"]);
        selection.forget("b");
        assert_eq!(keys(&selection), ["a"]);
        assert_eq!(selection.cursor(), None);
    }

    #[test]
    fn a_row_picked_in_a_copy_is_proved_only_by_the_helper() {
        let mut listing = listing(&["a", "b"]);
        let mut selection = Selection::default();
        selection.set(&listing, 0);
        assert!(selection.unproved(&listing).is_empty());
        listing = Listing::default();
        assert!(listing.admit(true) && listing.announce(1, 2));
        assert!(listing.accept(1, 0, vec!["a".into(), "b".into()]));
        selection.set(&listing, 1);
        assert_eq!(selection.at(&listing), Some(1));
        assert_eq!(selection.unproved(&listing), ["b"]);
        // Read again, and found to be the same.
        assert!(listing.admit(false));
        assert_eq!(selection.unproved(&listing), ["b"]);
        selection.moved(&listing, "b", 1);
        assert!(selection.unproved(&listing).is_empty());
    }

    #[test]
    fn a_manifest_never_lights_up_rows_of_another_order() {
        let mut listing = listing(&["a", "b"]);
        let mut selection = Selection::default();
        selection.freeze(manifest(0..2));
        assert!(selection.has(&listing, 0, "a"));
        listing.announce(2, 2);
        assert!(!selection.has(&listing, 0, "a"));
    }

    #[test]
    fn a_click_on_a_row_from_an_earlier_order_selects_what_was_seen() {
        let mut listing = listing(&["a", "b", "c"]);
        listing.announce(2, 3);
        let mut selection = Selection::default();
        selection.set(&listing, 1);
        assert_eq!(keys(&selection), ["b"]);
        assert_eq!(selection.at(&listing), None, "its new position is unknown");
        listing.accept(2, 0, ["b", "c", "a"].map(String::from).into());
        assert_eq!(selection.at(&listing), Some(0));
    }

    #[test]
    fn explicit_picks_stop_at_the_contract_limit() {
        let mut selection = Selection::default();
        let mut listing = Listing::default();
        listing.announce(1, 2_000);
        for page in 0..10 {
            let row = (0..PAGE)
                .map(|at| format!("k{}", page * PAGE + at))
                .collect();
            listing.accept(1, page * PAGE, row);
        }
        selection.set(&listing, 0);
        assert_eq!(selection.extend(&listing, 999), Ok(()));
        assert_eq!(selection.count(), 1_000);
        assert!(!selection.toggle(&listing, 1_500));
        assert_eq!(selection.extend(&listing, 1_000), Err(0..1_001));
    }
}
