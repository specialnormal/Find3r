//! Fits a name into a width the way Finder does: the middle goes, the ending stays.
use unicode_segmentation::UnicodeSegmentation;

const ELLIPSIS: &str = "…";

/// Cuts only between grapheme clusters, so a Thai tone mark never leaves its consonant.
/// `width` measures a string in whatever unit `room` uses.
pub fn fit(name: &str, room: f32, width: impl Fn(&str) -> f32) -> String {
    // A line break or tab in a key must not break a row.
    let name: String = name
        .chars()
        .map(|c| if c.is_control() { '\u{FFFD}' } else { c })
        .collect();
    if width(&name) <= room {
        return name;
    }
    let cluster: Vec<&str> = name.graphemes(true).collect();
    let cut = |keep: usize| {
        let tail = keep / 2;
        let head = keep - tail;
        let mut text = cluster[..head].concat();
        text.truncate(text.trim_end().len());
        text.push_str(ELLIPSIS);
        text.push_str(cluster[cluster.len() - tail..].concat().trim_start());
        text
    };
    // Largest number of clusters that still fits.
    let (mut low, mut high) = (0, cluster.len().saturating_sub(1));
    while low < high {
        let middle = (low + high).div_ceil(2);
        if width(&cut(middle)) <= room {
            low = middle
        } else {
            high = middle - 1
        }
    }
    cut(low)
}

#[cfg(test)]
mod test {
    use super::*;

    fn count(text: &str) -> f32 {
        text.graphemes(true).count() as f32
    }

    #[test]
    fn a_name_that_fits_is_untouched() {
        assert_eq!(fit("report.pdf", 10., count), "report.pdf");
    }

    #[test]
    fn a_long_name_keeps_its_start_and_its_extension() {
        assert_eq!(fit("quarterly-report.pdf", 11., count), "quart…t.pdf");
    }

    #[test]
    fn thai_is_cut_between_whole_clusters() {
        // Five clusters, each a consonant with a vowel and a tone mark.
        let name = "กี่ขี่คี่งี่จี่";
        assert_eq!(fit(name, 4., count), "กี่ขี่…จี่");
        assert_eq!(fit(name, 3., count), "กี่…จี่");
    }

    #[test]
    fn no_room_still_shows_something() {
        assert_eq!(fit("name", 0., count), "…");
        assert_eq!(fit("", 0., count), "");
    }

    #[test]
    fn control_characters_cannot_break_the_row() {
        assert_eq!(fit("a\nb", 9., count), "a\u{FFFD}b");
    }
}
