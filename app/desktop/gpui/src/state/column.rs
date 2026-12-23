//! Rules for folders side by side: which stay live, how they share memory, and how the view follows the keyboard.
use super::listing::KEEP;

/// The most panes with an open listing. Each is watched, because an unwatched one neither loads nor hears of changes.
pub const LIVE: usize = 8;
/// Pages a pane keeps while another one has the keyboard.
const SPARE: usize = 2;

pub const WIDTH: f32 = 230.;
pub const NARROW: f32 = 140.;
pub const WIDE: f32 = 640.;

/// How many pages each pane may hold, given how many are in sight there. `None` is a pane outside the budget.
pub fn share(active: usize, near: &[Option<usize>]) -> Vec<usize> {
    let spare: Vec<usize> = near
        .iter()
        .map(|near| near.map_or(usize::MAX, |near| near.max(SPARE)))
        .collect();
    let taken: usize = near
        .iter()
        .zip(&spare)
        .enumerate()
        .filter(|(at, (near, _))| *at != active && near.is_some())
        .map(|(_, (_, spare))| spare)
        .sum();
    let mut share = spare;
    if near.get(active).is_some_and(Option::is_some) {
        share[active] = KEEP.saturating_sub(taken).max(SPARE);
    }
    share
}

/// The live pane to close when there are too many. Of two as far away, the one on the left goes.
pub fn farthest(active: usize, live: &[bool]) -> Option<usize> {
    (0..live.len())
        .filter(|at| live[*at] && *at != active)
        .rev()
        .max_by_key(|at| at.abs_diff(active))
}

/// How far to scroll sideways so that the active column is in sight, and the one after it if there is room.
pub fn sideways(width: &[f32], active: usize, offset: f32, room: f32) -> f32 {
    let left: f32 = width.iter().take(active).sum();
    let own = width.get(active).copied().unwrap_or(0.);
    let next = width.get(active + 1).copied().unwrap_or(0.);
    let right = left + if own + next <= room { own + next } else { own };
    let whole: f32 = width.iter().sum();
    offset.max(right - room).min(left).min(whole - room).max(0.)
}

#[cfg(test)]
mod test {
    use super::*;

    #[test]
    fn the_window_keeps_forty_pages_and_the_active_pane_most_of_them() {
        assert_eq!(share(0, &[Some(1)]), [40]);
        assert_eq!(
            share(2, &[Some(1), Some(1), Some(2), Some(0)]),
            [2, 2, 34, 2]
        );
        let tall = share(0, &[Some(3); 8]);
        assert_eq!(
            tall,
            [19, 3, 3, 3, 3, 3, 3, 3],
            "never less than what is in sight"
        );
        assert_eq!(tall.iter().sum::<usize>(), 40);
        assert_eq!(
            share(1, &[None, Some(1)]),
            [usize::MAX, 40],
            "buckets are held whole and not shared"
        );
    }

    #[test]
    fn the_farthest_live_pane_goes_first_and_the_active_one_never() {
        let live = |text: &str| text.chars().map(|c| c == '1').collect::<Vec<_>>();
        assert_eq!(farthest(3, &live("11111")), Some(0));
        assert_eq!(
            farthest(3, &live("00111")),
            Some(2),
            "the child stays in sight longer"
        );
        assert_eq!(farthest(3, &live("00011")), Some(4));
        assert_eq!(farthest(3, &live("00010")), None);
        assert_eq!(farthest(0, &live("1111")), Some(3));
    }

    #[test]
    fn the_view_shows_the_active_column_and_what_follows_it() {
        let width = [200.; 6];
        // Everything fits.
        assert_eq!(sideways(&width, 5, 0., 1_200.), 0.);
        // The child of column 3 is just out of sight.
        assert_eq!(sideways(&width, 3, 0., 900.), 100.);
        assert_eq!(sideways(&width, 1, 900., 500.), 200., "back to the left");
        assert_eq!(sideways(&width, 2, 300., 500.), 300., "already in sight");
        // Too narrow for both: the column with the keyboard wins.
        assert_eq!(sideways(&width, 3, 0., 300.), 500.);
        assert_eq!(sideways(&width, 5, 0., 100.), 1_000.);
        assert_eq!(sideways(&width, 0, 5_000., 700.), 0.);
    }
}
