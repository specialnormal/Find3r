//! Where the pages of a document lie, one below the other, and which of them are wanted.
use std::ops::Range;

/// Around and between pages.
pub const GAP: f32 = 16.;
/// How much of the sheet a page key leaves in sight.
const REST: f32 = 40.;

/// Every page has the same width. A page of absurd proportions gets a side it can be seen by.
pub struct Paper {
    /// Height over width.
    shape: Vec<f32>,
}
impl Paper {
    pub fn new(page: &[[f32; 2]]) -> Self {
        let shape = page
            .iter()
            .map(|[wide, high]| (high / wide).clamp(0.05, 20.))
            .collect();
        Self { shape }
    }
    pub fn count(&self) -> usize {
        self.shape.len()
    }
    /// The top and the height of each page.
    pub fn place(&self, width: f32) -> impl Iterator<Item = (f32, f32)> {
        self.shape.iter().scan(GAP, move |top, shape| {
            let own = (*top, width * shape);
            *top += own.1 + GAP;
            Some(own)
        })
    }
    pub fn height(&self, width: f32) -> f32 {
        self.place(width)
            .last()
            .map_or(0., |(top, height)| top + height + GAP)
    }
    /// The pages in sight, and one more on each side.
    pub fn near(&self, width: f32, top: f32, view: f32) -> Range<usize> {
        let place = || self.place(width);
        let first = place().take_while(|(at, high)| at + high < top).count();
        let end = place().take_while(|(at, _)| *at < top + view).count();
        first.saturating_sub(1)..(end + 1).min(self.shape.len())
    }
}

/// Where a page key leads from `top`, in a view so high over pages so high.
pub fn turn(top: f32, view: f32, height: f32, down: bool) -> f32 {
    let step = (view - REST).max(REST);
    let next = if down { top + step } else { top - step };
    next.clamp(0., (height - view).max(0.))
}

#[cfg(test)]
mod test {
    use super::*;

    #[test]
    fn pages_of_any_shape_lie_below_each_other() {
        let paper = Paper::new(&[[100., 200.], [200., 100.], [1., 9_000.]]);
        let place: Vec<_> = paper.place(100.).collect();
        assert_eq!(place, [(16., 200.), (232., 50.), (298., 2_000.)]);
        assert_eq!(paper.height(100.), 2_314.);
    }

    #[test]
    fn only_pages_near_the_view_are_wanted() {
        let paper = Paper::new(&[[100., 100.]; 500]);
        assert_eq!(paper.near(100., 0., 200.), 0..3);
        assert_eq!(paper.near(100., 1_160., 200.), 8..13);
        assert_eq!(paper.near(100., 1e9, 200.), 499..500);
        assert_eq!(Paper::new(&[[1., 1.]]).near(100., 0., 200.), 0..1);
    }

    #[test]
    fn a_page_key_moves_by_the_view_and_stops_at_the_ends() {
        assert_eq!(turn(0., 540., 5_000., true), 500.);
        assert_eq!(turn(500., 540., 5_000., false), 0.);
        assert_eq!(turn(4_400., 540., 5_000., true), 4_460.);
        assert_eq!(turn(0., 540., 100., true), 0.);
    }
}
