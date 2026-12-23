//! What the pointer is on, by name. Rows arrive and go while a button is held, so a position says nothing.
use crate::{
    contract::Row,
    finder::Finder,
    pane::Pane,
    state::{listing::Row as _, place::Place},
};
use gpui::{ElementId, SharedString};

/// A row of a pane, or the pane's empty part. Two of them are equal only if they mean the same thing.
#[derive(Clone, Debug, PartialEq)]
pub struct Spot {
    pub(crate) place: Option<Place>,
    /// `None` beside the rows.
    pub(crate) key: Option<String>,
}
impl Spot {
    pub fn row(place: Option<Place>, key: &str) -> Self {
        let key = Some(key.into());
        Self { place, key }
    }
    pub fn blank(place: Option<Place>) -> Self {
        Self { place, key: None }
    }
}

/// A click counts where its button went down, and a double click where the click before it was.
#[derive(Default)]
pub(crate) struct Press {
    down: Option<Spot>,
    last: Option<Spot>,
}
impl Press {
    /// The button goes down somewhere. What lies deepest there speaks first, and what is around it is not meant.
    pub(crate) fn start(&mut self, spot: Spot) {
        self.down.get_or_insert(spot);
    }
    /// Every press begins with this.
    pub(crate) fn reset(&mut self) {
        self.down = None;
    }
    pub(crate) fn holds(&self, spot: &Spot) -> bool {
        self.down.as_ref() == Some(spot)
    }
    /// Whether a click here completes a press, and whether the one before it was here too.
    pub(crate) fn finish(&mut self, spot: &Spot) -> Option<bool> {
        if !self.holds(spot) {
            return None;
        }
        self.down = None;
        Some(self.last.replace(spot.clone()).as_ref() == Some(spot))
    }
}

/// An element is the same one in the next frame only if it stands for the same thing.
pub(crate) fn named(kind: &'static str, name: &str) -> ElementId {
    (ElementId::from(kind), SharedString::from(name.to_owned())).into()
}
pub(crate) fn named_by(kind: &'static str, place: Option<&Place>) -> ElementId {
    let name = place.map(|place| {
        let bucket = place.bucket.as_deref().unwrap_or_default();
        format!("{}/{bucket}/{}", place.remote, place.prefix)
    });
    named(kind, &name.unwrap_or_default())
}
/// Rows that are not here yet have only their position.
pub(crate) fn named_row(kind: &'static str, index: usize, row: Option<&Row>) -> ElementId {
    match row {
        Some(row) => named(kind, row.key()),
        None => (kind, index).into(),
    }
}

impl Finder {
    pub(crate) fn pane_at(&self, place: Option<&Place>) -> Option<usize> {
        let same = |pane: &Pane| pane.place.as_ref() == place;
        self.pane.iter().position(same)
    }
    /// The pane, and where the row is in it now. `None` for the row if it is gone.
    pub(crate) fn find_spot(&self, spot: &Spot) -> Option<(usize, Option<usize>)> {
        let at = self.pane_at(spot.place.as_ref())?;
        let index = spot
            .key
            .as_deref()
            .and_then(|key| self.pane[at].listing.drawn(key));
        Some((at, index))
    }
}

#[cfg(test)]
mod test {
    use super::{Press, Spot};

    #[test]
    fn a_click_needs_its_press_and_a_double_click_two_of_them() {
        let [a, b, blank] = [
            Spot::row(None, "a"),
            Spot::row(None, "b"),
            Spot::blank(None),
        ];
        let mut press = Press::default();
        assert_eq!(press.finish(&a), None);
        press.start(a.clone());
        press.start(blank.clone());
        assert_eq!(press.finish(&blank), None, "the row in it was pressed");
        assert_eq!(press.finish(&b), None);
        assert_eq!(press.finish(&a), Some(false));
        assert_eq!(press.finish(&a), None, "once");
        press.start(a.clone());
        assert_eq!(press.finish(&a), Some(true));
        press.start(b.clone());
        press.reset();
        press.start(blank.clone());
        assert_eq!(press.finish(&blank), Some(false));
    }
}
