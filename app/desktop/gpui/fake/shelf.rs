//! The groups of a pretend listing, by the rules and in the words of `server/usecase/group.usecase.ts`.
use serde_json::Value;

/// "Now" for the pretend helper, shortly after its newest photo.
pub const NOW: i64 = 1_790_100_000_000;
const DAY: i64 = 86_400_000;
const KIND: [&str; 8] = [
    "Images",
    "Movies",
    "Audio",
    "PDF Documents",
    "Documents",
    "Code and Data",
    "Archives",
    "Other",
];
const SIZE: [(u64, &str); 7] = [
    (1_000_000_000, "1 GB or more"),
    (100_000_000, "100 MB to 1 GB"),
    (10_000_000, "10 to 100 MB"),
    (1_000_000, "1 to 10 MB"),
    (100_000, "100 KB to 1 MB"),
    (1, "Under 100 KB"),
    (0, "Zero bytes"),
];
const AGE: [(i64, &str); 6] = [
    (-1, "Future"),
    (0, "Today"),
    (1, "Yesterday"),
    (7, "Previous 7 Days"),
    (30, "Previous 30 Days"),
    (i64::MAX, "Earlier"),
];

fn kind(row: &Value) -> usize {
    match row["label"].as_str() {
        Some("JPEG image") => 0,
        Some("MPEG-4 movie") => 1,
        Some("PDF document") => 3,
        Some("Plain text") => 4,
        Some("ZIP archive") => 6,
        _ => 7,
    }
}

/// Where a row's group is in the listed order, and its label.
fn place(row: &Value, group: &str, now: i64) -> (i64, String) {
    if row["kind"] == "folder" {
        return (i64::MIN, "Folders".into());
    }
    match group {
        "name" => {
            let name = row["name"].as_str().unwrap_or_default().to_uppercase();
            // Thai vowels that are written first belong to the consonant after them.
            let first = name.chars().find(|c| !('เ'..='ไ').contains(c));
            match first.unwrap_or(' ') {
                c if c.is_ascii_digit() => (0, "0-9".into()),
                c @ ('A'..='Z' | 'ก'..='ฮ') => (i64::from(u32::from(c)), c.into()),
                _ => (i64::MAX, "Other".into()),
            }
        }
        "kind" => (kind(row) as i64, KIND[kind(row)].into()),
        "size" => {
            let size = row["size"].as_u64().unwrap_or(0);
            let at = SIZE.iter().position(|(least, _)| size >= *least);
            let at = at.unwrap_or(SIZE.len() - 1);
            (at as i64, SIZE[at].1.into())
        }
        _ => {
            let epoch = row["modified"]["epoch"].as_i64().unwrap_or(0);
            let age = now.div_euclid(DAY) - epoch.div_euclid(DAY);
            let at = AGE.iter().position(|(most, _)| age <= *most);
            let at = at.unwrap_or(AGE.len() - 1);
            (at as i64, AGE[at].1.into())
        }
    }
}

/// Puts sorted rows together by group and tells how many are in each.
pub fn put(
    view: &mut [usize],
    source: &[Value],
    arrangement: &Value,
    now: i64,
) -> Vec<(String, usize)> {
    let group = arrangement["group"].as_str().unwrap_or("none");
    if group == "none" {
        return Vec::new();
    }
    let first = if matches!(group, "modified" | "size") {
        "descending"
    } else {
        "ascending"
    };
    let turned = arrangement["field"] == group && arrangement["order"] != first;
    let rank = |at: usize| {
        let (rank, label) = place(&source[at], group, now);
        let rank = if turned && rank != i64::MIN {
            -rank
        } else {
            rank
        };
        (rank, label)
    };
    view.sort_by_cached_key(|at| rank(*at).0);
    let mut span: Vec<(String, usize)> = Vec::new();
    for at in view {
        let (_, label) = rank(*at);
        match span.last_mut() {
            Some((last, count)) if *last == label => *count += 1,
            _ => span.push((label, 1)),
        }
    }
    span
}
