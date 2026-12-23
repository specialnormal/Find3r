//! The gallery's strip: one endless line of items. A group is named above its first item and takes no place.
use super::layout::Step;
use std::ops::Range;

/// How wide one item is, in points.
pub const CELL: f32 = 84.;

#[derive(Clone, Copy, Debug)]
pub struct Strip {
    count: usize,
}

impl Strip {
    pub fn new(count: usize) -> Self {
        Self { count }
    }
    pub fn width(&self) -> f32 {
        self.count as f32 * CELL
    }
    pub fn left(&self, row: usize) -> f32 {
        row as f32 * CELL
    }
    /// The rows in sight.
    pub fn within(&self, offset: f32, width: f32) -> Range<usize> {
        let start = ((offset / CELL).max(0.) as usize).min(self.count);
        let end = ((offset + width) / CELL).ceil().max(0.) as usize;
        start..end.clamp(start, self.count)
    }
    /// The columns each group covers, with its number among the spans.
    pub fn group(&self, span: &[usize]) -> Vec<(usize, Range<usize>)> {
        let mut start = 0_usize;
        let mut group = Vec::with_capacity(span.len());
        for (at, size) in span.iter().enumerate() {
            let end = start.saturating_add(*size).min(self.count);
            if end > start {
                group.push((at, start..end));
            }
            start = end;
        }
        group
    }
    /// Where a key leads. Without a cursor, any key enters at the nearest end.
    pub fn step(&self, from: Option<usize>, step: Step, width: f32) -> Option<usize> {
        let last = self.count.checked_sub(1)?;
        let back = matches!(step, Step::Up | Step::Left | Step::PageUp | Step::Last);
        let Some(from) = from.map(|from| from.min(last)) else {
            return Some(if back { last } else { 0 });
        };
        let page = ((width / CELL) as usize).max(2) - 1;
        Some(match step {
            Step::Up | Step::Left => from.saturating_sub(1),
            Step::Down | Step::Right => (from + 1).min(last),
            Step::First => 0,
            Step::Last => last,
            Step::PageUp => from.saturating_sub(page),
            Step::PageDown => (from + page).min(last),
        })
    }
    /// The scroll position that brings an item into sight: as near as possible for a neighbour, centered for a far one.
    pub fn reveal(&self, row: usize, offset: f32, width: f32) -> f32 {
        let (left, right) = (self.left(row), self.left(row + 1));
        let center = (left + right - width) / 2.;
        let next = if left < offset {
            if offset - left <= width { left } else { center }
        } else if right > offset + width {
            if right - offset - width <= width {
                right - width
            } else {
                center
            }
        } else {
            offset
        };
        next.min(self.width() - width).max(0.)
    }
}

#[cfg(test)]
mod test {
    use super::*;

    #[test]
    fn shows_only_what_is_in_sight_of_the_longest_listing() {
        let strip = Strip::new(250_000);
        assert_eq!(strip.within(0., 840.), 0..10);
        assert_eq!(strip.within(100., 840.), 1..12);
        let end = strip.width() - 840.;
        assert_eq!(strip.within(end, 840.), 249_990..250_000);
        assert_eq!(strip.within(9e9, 840.), 250_000..250_000);
        assert_eq!(Strip::new(0).within(0., 840.), 0..0);
    }

    #[test]
    fn keys_move_by_one_or_by_a_screen_and_stop_at_the_ends() {
        let strip = Strip::new(100);
        let go = |from, step| strip.step(Some(from), step, 840.).unwrap();
        assert_eq!(
            [go(5, Step::Left), go(5, Step::Right), go(0, Step::Left)],
            [4, 6, 0]
        );
        assert_eq!([go(5, Step::Up), go(5, Step::Down)], [4, 6]);
        assert_eq!([go(5, Step::PageDown), go(95, Step::PageDown)], [14, 99]);
        assert_eq!([go(5, Step::First), go(5, Step::Last)], [0, 99]);
        assert_eq!(strip.step(None, Step::Right, 840.), Some(0));
        assert_eq!(strip.step(None, Step::Left, 840.), Some(99));
        assert_eq!(Strip::new(0).step(None, Step::Right, 840.), None);
    }

    #[test]
    fn scrolls_as_little_as_it_must() {
        let strip = Strip::new(1_000);
        assert_eq!(strip.reveal(3, 0., 840.), 0.);
        assert_eq!(strip.reveal(10, 0., 840.), 84.);
        assert_eq!(strip.reveal(2, 840., 840.), 168.);
        assert_eq!(strip.reveal(500, 0., 840.), 500. * 84. + 42. - 420.);
        assert_eq!(strip.reveal(999, 0., 840.), strip.width() - 840.);
        assert_eq!(Strip::new(3).reveal(2, 0., 840.), 0.);
    }

    #[test]
    fn a_span_that_no_longer_fits_the_rows_names_nothing() {
        let strip = Strip::new(5);
        assert_eq!(strip.group(&[2, 0, 9, 4]), [(0, 0..2), (2, 2..5)]);
    }
}
