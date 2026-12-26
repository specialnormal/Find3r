//! What Quick Look does with a file, decided from its description and before a byte of it is read.
use crate::contract::{Preview, PreviewKind};

/// The whole file is copied before it opens, so what is larger waits for a person to open it in its app.
const PAPER_BYTE: u64 = 64 * 1_024 * 1_024;

#[derive(Debug, PartialEq, Eq)]
pub enum Offer {
    Image,
    Text,
    Paper,
    /// It could be shown if it were smaller than this.
    Large(u64),
    /// Only its facts.
    Plain,
}
impl Offer {
    /// `viewer` says whether this system can read more than pictures and text by itself.
    pub fn of(preview: &Preview, viewer: bool) -> Self {
        match preview.kind {
            PreviewKind::Image => Self::Image,
            PreviewKind::Text => Self::Text,
            PreviewKind::Pdf if viewer && preview.size > PAPER_BYTE => Self::Large(preview.size),
            PreviewKind::Pdf if viewer => Self::Paper,
            PreviewKind::Pdf | PreviewKind::Audio | PreviewKind::Video | PreviewKind::None => {
                Self::Plain
            }
        }
    }
}

#[cfg(test)]
mod test {
    use super::*;

    fn preview(kind: PreviewKind, size: u64) -> Preview {
        Preview {
            kind,
            size,
            preview_size: size,
            automatic: false,
            version: String::new(),
        }
    }

    #[test]
    fn a_document_is_offered_where_the_system_reads_it_and_up_to_a_size() {
        let small = preview(PreviewKind::Pdf, PAPER_BYTE);
        assert_eq!(Offer::of(&small, true), Offer::Paper);
        assert_eq!(Offer::of(&small, false), Offer::Plain);
        let large = preview(PreviewKind::Pdf, PAPER_BYTE + 1);
        assert_eq!(Offer::of(&large, true), Offer::Large(PAPER_BYTE + 1));
    }

    #[test]
    fn what_the_window_draws_itself_needs_no_viewer() {
        for viewer in [true, false] {
            let of = |kind| Offer::of(&preview(kind, 1), viewer);
            assert_eq!(of(PreviewKind::Image), Offer::Image);
            assert_eq!(of(PreviewKind::Text), Offer::Text);
            assert_eq!(of(PreviewKind::Video), Offer::Plain);
            assert_eq!(of(PreviewKind::None), Offer::Plain);
        }
    }
}
