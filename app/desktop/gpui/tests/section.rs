//! The recorded places of rows and headers, `app/parity/section.json`, which the web app must reach too.
use find3r_gpui::state::{
    layout::{Layout, Metric, Piece},
    strip::{CELL, Strip},
};
use serde::Deserialize;
use std::{fs, path::Path};

#[derive(Deserialize)]
struct Group {
    label: String,
    count: usize,
}
#[derive(Debug, PartialEq, Deserialize)]
struct Header {
    label: String,
    line: usize,
    column: usize,
}
#[derive(Debug, PartialEq, Deserialize)]
struct Cell {
    offset: usize,
    line: usize,
    column: usize,
}
#[derive(Deserialize)]
struct Visible {
    first: usize,
    last: usize,
    start: usize,
    end: usize,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Vector {
    name: String,
    lane: Option<usize>,
    row_count: usize,
    group: Vec<Group>,
    line: usize,
    header: Vec<Header>,
    cell: Vec<Cell>,
    visible: Vec<Visible>,
}
#[derive(Deserialize)]
struct Section {
    vector: Vec<Vector>,
}

/// One unit for a line and one for a header, so that units are the recorded lines.
const LINE: Metric = Metric { line: 1., head: 1. };

fn play(vector: &Vector, lane: usize, span: &[usize]) {
    let name = &vector.name;
    let layout = Layout::new(vector.row_count, lane, LINE, span);
    assert_eq!(layout.unit(), vector.line, "{name}");
    let mut header = Vec::new();
    for want in &vector.header {
        let piece = layout.piece(want.line..want.line + 1);
        if let [(line, Piece::Head { span })] = piece.as_slice() {
            let label = vector.group[*span].label.clone();
            let line = *line;
            header.push(Header {
                label,
                line,
                column: 0,
            });
        }
    }
    assert_eq!(header, vector.header, "{name}");
    for want in &vector.cell {
        let line = layout.top(want.offset) as usize;
        let start = layout.within(line..line + 1).start;
        let got = Cell {
            offset: want.offset,
            line,
            column: want.offset - start,
        };
        assert_eq!(got, *want, "{name}");
    }
    for want in &vector.visible {
        let row = layout.within(want.first..want.last + 1);
        assert_eq!((row.start, row.end), (want.start, want.end), "{name}");
    }
}

#[test]
fn rows_and_headers_are_where_the_recording_has_them() {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../parity/section.json");
    let section: Section = serde_json::from_str(&fs::read_to_string(path).unwrap()).unwrap();
    assert!(section.vector.len() > 20);
    for vector in &section.vector {
        let span: Vec<_> = vector.group.iter().map(|group| group.count).collect();
        if let Some(lane) = vector.lane {
            play(vector, lane, &span);
            continue;
        }
        let strip = Strip::new(vector.row_count);
        let header: Vec<_> = strip
            .group(&span)
            .into_iter()
            .map(|(at, column)| Header {
                label: vector.group[at].label.clone(),
                line: 0,
                column: column.start,
            })
            .collect();
        assert_eq!(header, vector.header, "{}", vector.name);
        for cell in &vector.cell {
            assert_eq!(strip.left(cell.offset), cell.column as f32 * CELL);
        }
    }
}
