//! Where each row is drawn: list, icons and columns, with an optional header above each group.
//! Offsets count rows only. A header takes space but has no offset, so no key or range can land on one.
use std::ops::Range;

/// Heights in points. A line of rows is a whole number of headers tall, so that both fit one grid of units.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Metric {
    pub line: f32,
    pub head: f32,
}

#[derive(Clone, Debug, PartialEq)]
struct Group {
    /// Its number among the spans. `None` for rows no span covers, which get no header.
    span: Option<usize>,
    row: Range<usize>,
    /// Units above it, its header included in its own.
    unit: usize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Step {
    Up,
    Down,
    Left,
    Right,
    First,
    Last,
    PageUp,
    PageDown,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Piece {
    /// The header of the group with this number among the spans.
    Head { span: usize },
    /// One line of rows.
    Line { row: Range<usize> },
}

#[derive(Clone, Debug)]
pub struct Layout {
    count: usize,
    across: usize,
    metric: Metric,
    /// Units per line of rows.
    tall: usize,
    group: Vec<Group>,
    /// Units in all. A unit is one header tall.
    unit: usize,
}

impl Group {
    fn head(&self) -> usize {
        usize::from(self.span.is_some())
    }
}

impl Layout {
    /// `span` holds the number of rows of each group, in order. Empty means no groups.
    pub fn new(count: usize, across: usize, metric: Metric, span: &[usize]) -> Self {
        let across = across.max(1);
        let tall = (metric.line / metric.head).round().max(1.) as usize;
        let mut group = Vec::with_capacity(span.len() + 1);
        let (mut row, mut unit) = (0_usize, 0);
        // New spans and a new count may arrive apart. Rows without a span come last, without a header.
        let rest = [(None, count)];
        for (span, size) in span
            .iter()
            .enumerate()
            .map(|(at, size)| (Some(at), *size))
            .chain(rest)
        {
            let end = row.saturating_add(size).min(count);
            if end == row {
                continue;
            }
            let next = Group {
                span,
                row: row..end,
                unit,
            };
            unit += next.head() + (end - row).div_ceil(across) * tall;
            row = end;
            group.push(next);
        }
        Self {
            count,
            across,
            metric,
            tall,
            group,
            unit,
        }
    }

    pub fn across(&self) -> usize {
        self.across
    }
    /// How many units the view is tall.
    pub fn unit(&self) -> usize {
        self.unit
    }
    pub fn unit_height(&self) -> f32 {
        self.metric.head
    }
    fn height(&self) -> f32 {
        self.unit as f32 * self.metric.head
    }

    fn group_of(&self, row: usize) -> usize {
        self.group
            .partition_point(|group| group.row.end <= row)
            .min(self.group.len().saturating_sub(1))
    }
    fn line_count(&self, group: usize) -> usize {
        self.group[group].row.len().div_ceil(self.across)
    }
    fn line(&self, group: usize, line: usize) -> Range<usize> {
        let row = &self.group[group].row;
        let start = row.start + line * self.across;
        start..(start + self.across).min(row.end)
    }

    /// Where a row's line starts, in points from the top.
    pub fn top(&self, row: usize) -> f32 {
        let Some(group) = self.group.get(self.group_of(row)) else {
            return 0.;
        };
        let line = row.saturating_sub(group.row.start) / self.across;
        (group.unit + group.head() + line * self.tall) as f32 * self.metric.head
    }

    /// The first row of the line at a height. A header stands for the rows below it.
    pub fn row_at(&self, y: f32) -> Option<usize> {
        let unit = (y / self.metric.head).max(0.) as usize;
        let (group, line) = self.line_at(unit)?;
        Some(self.line(group, line).start)
    }
    fn line_at(&self, unit: usize) -> Option<(usize, usize)> {
        let group = self
            .group
            .partition_point(|group| group.unit <= unit)
            .checked_sub(1)?;
        let inside = unit - self.group[group].unit;
        let line = inside.saturating_sub(self.group[group].head()) / self.tall;
        Some((group, line.min(self.line_count(group) - 1)))
    }

    /// What to draw for a range of units, each with the unit it starts at. The first may start above the range.
    pub fn piece(&self, unit: Range<usize>) -> Vec<(usize, Piece)> {
        let mut piece = Vec::new();
        let first = self
            .group
            .partition_point(|group| group.unit <= unit.start)
            .saturating_sub(1);
        for (at, group) in self.group.iter().enumerate().skip(first) {
            if group.unit >= unit.end {
                break;
            }
            if let Some(span) = group.span.filter(|_| group.unit >= unit.start) {
                piece.push((group.unit, Piece::Head { span }));
            }
            let body = group.unit + group.head();
            let from = unit.start.saturating_sub(body) / self.tall;
            let to = unit
                .end
                .saturating_sub(body)
                .div_ceil(self.tall)
                .min(self.line_count(at));
            piece.extend((from..to).map(|line| {
                let row = self.line(at, line);
                (body + line * self.tall, Piece::Line { row })
            }));
        }
        piece
    }

    /// The rows a range of units shows.
    pub fn within(&self, unit: Range<usize>) -> Range<usize> {
        let start = unit.start;
        let mut row = self.piece(unit).into_iter().filter_map(|(_, piece)| {
            let Piece::Line { row } = piece else {
                return None;
            };
            Some(row)
        });
        match row.next() {
            Some(first) => first.start..row.next_back().unwrap_or(first).end,
            None => {
                let next = self
                    .line_at(start)
                    .map_or(self.count, |(group, _)| self.group[group].row.start);
                next..next
            }
        }
    }

    /// Where a key leads in a view this tall. Without a cursor, any key enters at the nearest end.
    pub fn step(&self, from: Option<usize>, step: Step, height: f32) -> Option<usize> {
        let last = self.count.checked_sub(1)?;
        let Some(from) = from.map(|from| from.min(last)) else {
            let back = matches!(step, Step::Up | Step::Left | Step::PageUp | Step::Last);
            return Some(if back { last } else { 0 });
        };
        let group = self.group_of(from);
        let inside = from - self.group[group].row.start;
        let (line, column) = (inside / self.across, inside % self.across);
        let at = |group: usize, line: usize| {
            let row = self.line(group, line);
            (row.start + column).min(row.end - 1)
        };
        let up = || match (group, line) {
            (0, 0) => from,
            (_, 0) => at(group - 1, self.line_count(group - 1) - 1),
            _ => at(group, line - 1),
        };
        let down = || {
            if line + 1 < self.line_count(group) {
                at(group, line + 1)
            } else if group + 1 < self.group.len() {
                at(group + 1, 0)
            } else {
                from
            }
        };
        // One line stays in sight for orientation, and a page is never less than a line.
        let page = (height - self.metric.line).max(self.metric.line);
        let far = |y: f32| {
            let unit = (y / self.metric.head).max(0.) as usize;
            self.line_at(unit)
                .map_or(from, |(group, line)| at(group, line))
        };
        Some(match step {
            Step::Up => up(),
            Step::Down => down(),
            Step::Left => from.saturating_sub(1),
            Step::Right => (from + 1).min(last),
            Step::First => 0,
            Step::Last => last,
            Step::PageUp => far(self.top(from) - page).min(up()),
            Step::PageDown => far(self.top(from) + page).max(down()),
        })
    }

    /// The scroll position that brings a row into sight: as near as possible for a neighbour, centered for a far one.
    pub fn reveal(&self, row: usize, offset: f32, height: f32) -> f32 {
        let line = self.top(row);
        let bottom = line + self.metric.line;
        let group = self.group.get(self.group_of(row));
        // The first line of a group brings its header along.
        let head = group.is_some_and(|group| {
            group.span.is_some() && row.saturating_sub(group.row.start) < self.across
        });
        let top = if head { line - self.metric.head } else { line };
        let next = if top < offset {
            if offset - top <= height {
                top
            } else {
                (line + bottom - height) / 2.
            }
        } else if bottom > offset + height {
            if bottom - offset - height <= height {
                (bottom - height).min(line)
            } else {
                (line + bottom - height) / 2.
            }
        } else {
            offset
        };
        next.min(self.height() - height).max(0.)
    }
}

#[cfg(test)]
mod test {
    use super::*;

    const LIST: Metric = Metric {
        line: 24.,
        head: 24.,
    };
    const ICON: Metric = Metric {
        line: 124.,
        head: 31.,
    };
    fn icon(count: usize, span: &[usize]) -> Layout {
        Layout::new(count, 4, ICON, span)
    }

    #[test]
    fn without_groups_rows_fill_lines_from_the_top() {
        let list = Layout::new(250_000, 1, LIST, &[]);
        assert_eq!((list.unit(), list.unit_height()), (250_000, 24.));
        assert_eq!(list.top(249_999), 5_999_976.);
        assert_eq!(list.row_at(5_999_976.), Some(249_999));
        let icon = icon(10, &[]);
        assert_eq!((icon.unit(), icon.unit_height()), (12, 31.));
        assert_eq!([icon.top(3), icon.top(4), icon.top(9)], [0., 124., 248.]);
        assert_eq!(icon.row_at(130.), Some(4));
        assert_eq!(Layout::new(0, 1, LIST, &[]).row_at(0.), None);
    }

    #[test]
    fn a_group_starts_a_new_line_below_its_header() {
        // Folders: 5 rows on two lines. Images: 1 row. Then 4.
        let icon = icon(10, &[5, 1, 4]);
        assert_eq!(icon.top(0), 31.);
        assert_eq!(icon.top(4), 31. + 124.);
        assert_eq!(icon.top(5), 31. + 248. + 31.);
        assert_eq!(icon.top(6), 31. + 248. + 31. + 124. + 31.);
        assert_eq!(icon.unit(), 3 + 4 * 4);
        assert_eq!(
            icon.row_at(0.),
            Some(0),
            "a header stands for the rows below it"
        );
        assert_eq!(icon.row_at(290.), Some(5));
        assert_eq!(icon.row_at(9_999.), Some(6), "the last line");
    }

    #[test]
    fn a_line_partly_scrolled_away_is_drawn_from_where_it_starts() {
        let icon = icon(10, &[5, 5]);
        assert_eq!(
            icon.piece(0..5),
            [(0, Piece::Head { span: 0 }), (1, Piece::Line { row: 0..4 }),]
        );
        assert_eq!(
            icon.piece(3..10),
            [
                (1, Piece::Line { row: 0..4 }),
                (5, Piece::Line { row: 4..5 }),
                (9, Piece::Head { span: 1 }),
            ]
        );
        assert_eq!(icon.within(3..10), 0..5);
        assert_eq!(icon.within(9..10), 5..5, "a header needs no rows");
    }

    #[test]
    fn arrows_cross_a_header_and_keep_their_column() {
        let icon = icon(12, &[6, 6]);
        // 0 1 2 3 / 4 5 // 6 7 8 9 / 10 11
        let go = |from, step| icon.step(Some(from), step, 600.);
        assert_eq!(go(5, Step::Down), Some(7));
        assert_eq!(go(7, Step::Up), Some(5));
        assert_eq!(
            go(9, Step::Up),
            Some(5),
            "nothing above it: the end of that line"
        );
        assert_eq!(go(3, Step::Down), Some(5));
        assert_eq!(go(5, Step::Right), Some(6));
        assert_eq!(go(6, Step::Left), Some(5));
        assert_eq!(go(8, Step::Down), Some(11), "a shorter line below");
    }

    #[test]
    fn arrows_stop_at_the_edges_as_on_the_web() {
        let icon = icon(10, &[]);
        let go = |from, step| icon.step(from, step, 260.);
        assert_eq!(go(Some(2), Step::Up), Some(2));
        assert_eq!(go(Some(9), Step::Down), Some(9));
        assert_eq!(go(Some(0), Step::Left), Some(0));
        assert_eq!(go(Some(9), Step::Right), Some(9));
        assert_eq!(
            go(Some(7), Step::PageUp),
            Some(3),
            "one line less than fits"
        );
        assert_eq!(go(Some(5), Step::First), Some(0));
        assert_eq!(go(Some(5), Step::Last), Some(9));
        for (step, to) in [
            (Step::Down, 0),
            (Step::Right, 0),
            (Step::Up, 9),
            (Step::Left, 9),
            (Step::PageUp, 9),
            (Step::Last, 9),
        ] {
            assert_eq!(go(None, step), Some(to), "without a cursor: {step:?}");
        }
        assert_eq!(
            Layout::new(0, 1, LIST, &[]).step(None, Step::Down, 100.),
            None
        );
    }

    #[test]
    fn a_page_is_a_screen_less_one_line_and_ends_on_the_edge() {
        let list = Layout::new(100, 1, LIST, &[]);
        assert_eq!(list.step(Some(10), Step::PageDown, 240.), Some(19));
        assert_eq!(list.step(Some(95), Step::PageDown, 240.), Some(99));
        assert_eq!(list.step(Some(4), Step::PageUp, 240.), Some(0));
        assert_eq!(
            list.step(Some(4), Step::PageDown, 0.),
            Some(5),
            "before the first draw"
        );
        // Headers take their part of the screen.
        let group = Layout::new(100, 1, LIST, &[10, 10, 80]);
        assert_eq!(group.step(Some(5), Step::PageDown, 240.), Some(13));
    }

    #[test]
    fn scrolls_no_more_than_needed_nearby_and_centers_a_far_row() {
        let list = Layout::new(1_000, 1, LIST, &[]);
        assert_eq!(list.reveal(5, 0., 240.), 0., "already in sight");
        assert_eq!(list.reveal(10, 0., 240.), 24., "one line further");
        assert_eq!(list.reveal(9, 240., 240.), 216.);
        assert_eq!(list.reveal(500, 0., 240.), 12_000. - 108.);
        assert_eq!(
            list.reveal(999, 0., 240.),
            24_000. - 240.,
            "never past the end"
        );
        let group = Layout::new(20, 1, LIST, &[10, 10]);
        assert_eq!(
            group.reveal(10, 288., 96.),
            264.,
            "the first row brings its header"
        );
    }

    #[test]
    fn spans_that_do_not_add_up_never_lose_or_invent_a_row() {
        // New spans and a new count can arrive apart.
        let short = icon(10, &[4]);
        assert_eq!(
            short.top(4),
            31. + 124.,
            "rows past the spans follow without a header"
        );
        assert_eq!(short.within(0..short.unit()), 0..10);
        let long = icon(3, &[2, 9, 5]);
        assert_eq!(long.within(0..long.unit()), 0..3);
        assert_eq!(long.unit(), 5 + 5, "and no header stands over nothing");
    }
}
