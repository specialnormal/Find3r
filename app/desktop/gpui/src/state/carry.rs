//! What letting go of dragged rows would do. Like Finder: a drag moves within one bucket and copies to another.
use super::place::Place;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Verb {
    Copy,
    Move,
}

/// `key` holds the dragged keys that are known here. `None` means that nothing may be dropped at `to`.
pub fn verb(from: &Place, key: &[String], to: &Place, copy: bool, search: bool) -> Option<Verb> {
    to.bucket.as_ref()?;
    let near = from.remote == to.remote && from.bucket == to.bucket;
    if !near {
        return Some(Verb::Copy);
    }
    // They are there already. What a search found may come from any folder.
    if from.prefix == to.prefix && !search {
        return None;
    }
    // Into itself or something inside it.
    let own = key
        .iter()
        .any(|key| key.ends_with('/') && to.prefix.starts_with(key.as_str()));
    (!own).then_some(if copy { Verb::Copy } else { Verb::Move })
}

#[cfg(test)]
mod test {
    use super::*;

    #[test]
    fn a_drag_moves_within_a_bucket_and_copies_to_another() {
        let trip = Place::bucket("r", "photo").folder("trip/");
        let day = trip.folder("trip/day/");
        let key = ["trip/sun.jpg".to_owned()];
        let to = |place: &Place, copy| verb(&trip, &key, place, copy, false);
        assert_eq!(to(&day, false), Some(Verb::Move));
        assert_eq!(to(&day, true), Some(Verb::Copy));
        assert_eq!(to(&Place::bucket("r", "photo"), false), Some(Verb::Move));
        assert_eq!(to(&Place::bucket("r", "archive"), false), Some(Verb::Copy));
        assert_eq!(
            to(&Place::bucket("other", "photo"), false),
            Some(Verb::Copy)
        );
    }

    #[test]
    fn nothing_is_dropped_where_it_is_or_into_itself_or_on_a_list_of_buckets() {
        let trip = Place::bucket("r", "photo").folder("trip/");
        let key = ["trip/day/".to_owned(), "trip/sun.jpg".to_owned()];
        let to = |prefix: &str| verb(&trip, &key, &trip.folder(prefix), false, false);
        assert_eq!(to("trip/"), None);
        assert_eq!(to("trip/day/"), None);
        assert_eq!(to("trip/day/one/"), None);
        assert_eq!(to("trip/days/"), Some(Verb::Move));
        assert_eq!(verb(&trip, &key, &Place::remote("r"), false, false), None);
        // A search lists what is inside other folders, so its own folder is a new place.
        assert_eq!(verb(&trip, &key[1..], &trip, false, true), Some(Verb::Move));
    }
}
