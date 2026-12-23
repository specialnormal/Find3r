//! Back and forward, like a Finder window.
const LIMIT: usize = 100;

#[derive(Clone, Debug)]
pub struct History<T> {
    visit: Vec<T>,
    index: usize,
}

impl<T> Default for History<T> {
    fn default() -> Self {
        Self {
            visit: Vec::new(),
            index: 0,
        }
    }
}

impl<T: PartialEq> History<T> {
    pub fn current(&self) -> Option<&T> {
        self.visit.get(self.index)
    }
    /// Going somewhere new forgets the forward branch. Going nowhere changes nothing.
    pub fn visit(&mut self, place: T) {
        if self.current() == Some(&place) {
            return;
        }
        self.visit.truncate(self.index + 1);
        self.visit.push(place);
        if self.visit.len() > LIMIT {
            self.visit.remove(0);
        }
        self.index = self.visit.len() - 1;
    }
    pub fn can_back(&self) -> bool {
        self.index > 0
    }
    pub fn can_forward(&self) -> bool {
        self.index + 1 < self.visit.len()
    }
    pub fn back(&mut self) -> Option<&T> {
        if !self.can_back() {
            return None;
        }
        self.index -= 1;
        self.current()
    }
    pub fn forward(&mut self) -> Option<&T> {
        if !self.can_forward() {
            return None;
        }
        self.index += 1;
        self.current()
    }
    /// Forgets places that no longer exist, such as those of a removed remote.
    pub fn retain(&mut self, keep: impl Fn(&T) -> bool) {
        let before = self
            .visit
            .iter()
            .take(self.index)
            .filter(|p| keep(p))
            .count();
        let survives = self.current().is_some_and(&keep);
        self.visit.retain(keep);
        self.index = if survives {
            before
        } else {
            before.saturating_sub(1)
        };
    }
}

#[cfg(test)]
mod test {
    use super::*;

    fn trail(places: &[&'static str]) -> History<&'static str> {
        let mut history = History::default();
        for place in places {
            history.visit(*place);
        }
        history
    }

    #[test]
    fn walks_back_and_forward() {
        let mut history = trail(&["a", "b", "c"]);
        assert_eq!(history.back(), Some(&"b"));
        assert_eq!(history.back(), Some(&"a"));
        assert_eq!(history.back(), None);
        assert_eq!(history.forward(), Some(&"b"));
        assert!(history.can_forward());
    }

    #[test]
    fn a_new_place_forgets_the_forward_branch() {
        let mut history = trail(&["a", "b"]);
        history.back();
        history.visit("c");
        assert!(!history.can_forward());
        assert_eq!(history.back(), Some(&"a"));
    }

    #[test]
    fn reopening_the_current_place_is_not_a_visit() {
        let mut history = trail(&["a", "b", "b"]);
        assert_eq!(history.back(), Some(&"a"));
        history.visit("a");
        assert!(history.can_forward());
    }

    #[test]
    fn a_long_session_keeps_the_latest_places() {
        let mut history = History::default();
        for place in 0..150 {
            history.visit(place);
        }
        let mut oldest = 149;
        while let Some(place) = history.back() {
            oldest = *place;
        }
        assert_eq!(oldest, 50);
    }

    #[test]
    fn removed_places_leave_the_history() {
        let mut history = trail(&["x1", "a", "x2", "b"]);
        history.retain(|place| !place.starts_with('x'));
        assert_eq!(history.current(), Some(&"b"));
        assert_eq!(history.back(), Some(&"a"));
        assert_eq!(history.back(), None);

        let mut gone = trail(&["a", "x"]);
        gone.retain(|place| !place.starts_with('x'));
        assert_eq!(gone.current(), Some(&"a"));
    }
}
