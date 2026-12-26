//! Quick Look at a document: read by this system in a process of its own, which may fail in any way it likes.
// The systems with readers of their own. `app/parity` holds what Linux shows instead.
#![cfg(not(target_os = "linux"))]
mod common;
use common::{
    helper_at,
    stage::{NAS, Stage, VIEWER},
};
use find3r_gpui::{
    finder::Finder,
    state::place::Place,
    view::look::Scene,
    viewer::{Ask, Lost, PATIENCE, Refusal, Tell, Viewer},
};
use gpui::{Modifiers, TestAppContext, px, size};
use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};

/// Documents that the scripted helper has, and what is typed to select them.
const BOOK: [&str; 2] = [
    "รายงาน",
    "รายงานสรุปผลการดำเนินงานประจำไตรมาสที่สี่ของสำนักงานใหญ่กรุงเทพมหานคร ฉบับแก้ไขครั้งสุดท้าย.pdf",
];
/// Two gigabytes.
const LARGE: [&str; 2] = [
    "a-very",
    "a-very-long-latin-file-name-that-goes-on-and-on-until-it-cannot-possibly-fit-in-any-column-final-v2.pdf",
];

fn fixture(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("fixture")
        .join(name)
}
/// A viewer that fails in one way.
fn broken(how: &str) -> PathBuf {
    let folder = std::env::temp_dir().join(format!("find3r-viewer-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&folder).unwrap();
    let path = folder.join(format!("{how}.viewer"));
    helper_at(&path);
    path
}
/// One answer. The other process takes real time, so the clock of the test only moves by `skip`.
#[track_caller]
fn ask(
    viewer: &Arc<Viewer>,
    ask: Ask,
    skip: Duration,
    cx: &mut TestAppContext,
) -> Result<(Tell, Vec<u8>), Lost> {
    let (viewer, clock) = (viewer.clone(), cx.executor());
    let (to, answer) = async_channel::bounded(1);
    cx.executor()
        .spawn(async move {
            let _ = to.send(viewer.ask(ask, &clock).await).await;
        })
        .detach();
    cx.run_until_parked();
    cx.executor().advance_clock(skip);
    let end = Instant::now() + Duration::from_secs(30);
    loop {
        cx.run_until_parked();
        if let Ok(answer) = answer.try_recv() {
            return answer;
        }
        assert!(Instant::now() < end, "no answer");
        std::thread::sleep(Duration::from_millis(5));
    }
}
fn view(program: impl AsRef<Path>, path: &Path) -> Arc<Viewer> {
    Arc::new(Viewer::start(program.as_ref(), path).unwrap())
}

#[gpui::test]
fn pages_are_drawn_upright_and_cut_to_what_a_reader_sees(cx: &mut TestAppContext) {
    let viewer = view(VIEWER, &fixture("book.pdf"));
    let (tell, _) = ask(&viewer, Ask::Paper, Duration::ZERO, cx).unwrap();
    let Tell::Paper { page, count } = tell else {
        panic!("{tell:?}")
    };
    assert_eq!(count, 3);
    // Windows counts in another unit, so only the shape is the same.
    let shape: Vec<_> = page.iter().map(|[wide, high]| high / wide).collect();
    for (shape, wanted) in shape.iter().zip([4. / 3., 3. / 4., 2.]) {
        assert!((shape - wanted).abs() < 0.01, "{page:?}");
    }
    for (at, shape) in shape.into_iter().enumerate() {
        let page = Ask::Page { at, width: 300 };
        let (tell, byte) = ask(&viewer, page, Duration::ZERO, cx).unwrap();
        let Tell::Picture { width, height } = tell else {
            panic!("page {at}: {tell:?}")
        };
        let ratio = height as f32 / width as f32;
        assert!((ratio - shape).abs() < 0.02, "{width} x {height}");
        // Each page has a red square in the corner where reading begins.
        let pixel = |x: u32, y: u32| {
            let start = (y * width + x) as usize * 4;
            [
                byte[start],
                byte[start + 1],
                byte[start + 2],
                byte[start + 3],
            ]
        };
        let near = |one: [u8; 4], wanted: [u8; 4]| {
            one.iter()
                .zip(wanted)
                .all(|(one, two)| one.abs_diff(two) < 60)
        };
        assert!(
            near(pixel(9, 9), [0, 0, 255, 255]),
            "page {at}: {:?}",
            pixel(9, 9)
        );
        for (x, y) in [(width - 9, 9), (9, height - 9), (width - 9, height - 9)] {
            assert_eq!(pixel(x, y), [255; 4], "page {at} at {x}, {y}");
        }
    }
    // A page that is not there is refused, and the document stays open.
    let none = Ask::Page { at: 9, width: 300 };
    let refused = Ok((Tell::Refused(Refusal::Unreadable), vec![]));
    assert_eq!(ask(&viewer, none, Duration::ZERO, cx), refused);
    assert!(
        ask(
            &viewer,
            Ask::Page {
                at: 0,
                width: 9_000
            },
            Duration::ZERO,
            cx
        )
        .is_ok()
    );
}

#[gpui::test]
fn a_document_that_cannot_be_opened_says_why(cx: &mut TestAppContext) {
    let not = std::env::temp_dir().join(format!("find3r-not-{}.pdf", uuid::Uuid::new_v4()));
    std::fs::write(&not, "%PDF-1.4 and nothing else").unwrap();
    for (path, refusal) in [
        (fixture("locked.pdf"), Refusal::Locked),
        (not.clone(), Refusal::Unreadable),
        (fixture("none.pdf"), Refusal::Unreadable),
    ] {
        let viewer = view(VIEWER, &path);
        let refused = Ok((Tell::Refused(refusal), vec![]));
        assert_eq!(
            ask(&viewer, Ask::Paper, Duration::ZERO, cx),
            refused,
            "{path:?}"
        );
    }
    let _ = std::fs::remove_file(not);
}

#[gpui::test]
fn one_that_hangs_crashes_or_lies_is_lost(cx: &mut TestAppContext) {
    for (how, skip) in [
        ("hang", PATIENCE),
        ("crash", Duration::ZERO),
        ("lie", Duration::ZERO),
    ] {
        let viewer = view(broken(how), Path::new("any"));
        assert!(ask(&viewer, Ask::Paper, Duration::ZERO, cx).is_ok());
        let page = || Ask::Page { at: 0, width: 300 };
        // One that waits behind the first is not forgotten.
        let clock = cx.executor();
        let behind = (viewer.ask(page(), &clock), viewer.ask(page(), &clock));
        assert_eq!(ask(&viewer, page(), skip, cx), Err(Lost), "{how}");
        for behind in [behind.0, behind.1] {
            assert_eq!(common::wait(behind), Err(Lost), "{how}");
        }
        assert_eq!(ask(&viewer, page(), Duration::ZERO, cx), Err(Lost), "{how}");
    }
}

fn drawn(finder: &Finder, cx: &gpui::App) -> usize {
    match finder.look.as_ref().map(|look| &look.scene) {
        Some(Scene::Paper(reader)) => reader.read(cx).held(),
        _ => 0,
    }
}
/// Waits for so many pages.
#[track_caller]
fn until_drawn(stage: &mut Stage, count: usize) {
    let end = Instant::now() + Duration::from_secs(30);
    loop {
        stage.cx.run_until_parked();
        let seen = stage.finder.read_with(stage.cx, drawn);
        if seen == count {
            return;
        }
        assert!(Instant::now() < end, "{seen} pages");
        std::thread::sleep(Duration::from_millis(5));
    }
}
fn paper(finder: &Finder) -> bool {
    matches!(&finder.look, Some(look) if matches!(look.scene, Scene::Paper(_)))
}
fn open(stage: &mut Stage) {
    stage.go(Place::bucket(NAS, "photo"));
    stage.pick(BOOK[0], BOOK[1]);
    stage
        .finder
        .update(stage.cx, |finder, cx| finder.toggle_look(cx));
}

#[gpui::test]
fn quick_look_turns_the_pages_and_lets_go_of_them(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    open(&mut stage);
    stage.until("the document", paper);
    assert!(stage.has("look-pdf"));
    until_drawn(&mut stage, 2);
    let top = |stage: &mut Stage| {
        stage.finder.read_with(stage.cx, |finder, cx| {
            match &finder.look.as_ref().unwrap().scene {
                Scene::Paper(reader) => -f32::from(reader.read(cx).scroll.offset().y),
                _ => panic!("no document"),
            }
        })
    };
    assert_eq!(top(&mut stage), 0.);
    stage.key("pagedown");
    let one = top(&mut stage);
    assert!(one > 100., "{one}");
    stage.key("pagedown pagedown pagedown pagedown pagedown pagedown pagedown");
    let last = top(&mut stage);
    assert!(last > one);
    until_drawn(&mut stage, 2);
    stage.key("pageup");
    assert!(top(&mut stage) < last);
    let reader = stage.read(|finder| match &finder.look.as_ref().unwrap().scene {
        Scene::Paper(reader) => reader.downgrade(),
        _ => panic!("no document"),
    });
    stage.key("escape");
    stage.has("content");
    assert!(reader.upgrade().is_none(), "nothing keeps the document");
    // Closed, the page keys move through the files again.
    let before = stage.chosen();
    stage.key("pageup");
    assert_ne!(stage.chosen(), before);
}

#[gpui::test]
fn a_viewer_that_fails_takes_neither_the_window_nor_the_next_file_with_it(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    let start = |stage: &mut Stage, viewer: Option<PathBuf>| {
        stage
            .finder
            .update(stage.cx, |finder, _| finder.outside.viewer = viewer)
    };
    start(&mut stage, Some(broken("crash")));
    open(&mut stage);
    // It opened, so the pages say what became of them.
    stage.until("the document", paper);
    let end = Instant::now() + Duration::from_secs(30);
    while !stage.finder.read_with(stage.cx, |finder, cx| {
        match &finder.look.as_ref().unwrap().scene {
            Scene::Paper(reader) => reader.read(cx).lost(),
            _ => false,
        }
    }) {
        assert!(Instant::now() < end, "nobody heard of the end");
        stage.cx.run_until_parked();
        std::thread::sleep(Duration::from_millis(5));
    }
    assert!(stage.has("look-pdf"));
    stage.key("escape");
    start(&mut stage, Some("/none".into()));
    open(&mut stage);
    let failed = |finder: &Finder| matches!(&finder.look, Some(look) if matches!(&look.scene, Scene::Failed(why) if why.contains("cannot be shown")));
    stage.until("a reason", failed);
    stage.key("escape");
    // Where the system reads nothing, the file has its facts.
    start(&mut stage, None);
    open(&mut stage);
    let plain =
        |finder: &Finder| matches!(&finder.look, Some(look) if matches!(look.scene, Scene::Plain));
    stage.until("its facts", plain);
    stage.key("escape");
    start(&mut stage, Some(VIEWER.into()));
    open(&mut stage);
    until_drawn_after(&mut stage);
}
fn until_drawn_after(stage: &mut Stage) {
    stage.until("the document", paper);
    until_drawn(stage, 2);
}

#[gpui::test]
fn the_gallery_leaves_a_document_to_quick_look(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    stage.key("secondary-4");
    stage.pick(BOOK[0], BOOK[1]);
    stage.until("a reason", |finder| {
        use find3r_gpui::gallery::Stage::Plain;
        matches!(&finder.large, Some(large) if matches!(&large.stage, Plain { why: Some(why), look: true } if why.contains("Quick Look")))
    });
    let button = ["large-look".to_owned()];
    let at = stage.seen(&button)[0].unwrap().center();
    stage.cx.simulate_click(at, Modifiers::default());
    until_drawn_after(&mut stage);
}

#[gpui::test]
fn a_document_that_is_too_large_is_not_fetched(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    stage.pick(LARGE[0], LARGE[1]);
    stage
        .finder
        .update(stage.cx, |finder, cx| finder.toggle_look(cx));
    stage.until("a reason", |finder| {
        matches!(&finder.look, Some(look) if matches!(&look.scene, Scene::Failed(why) if why.contains("2.15 GB")))
    });
    assert!(stage.has("look-open"), "its app may still show it");
}

#[gpui::test]
fn another_size_of_the_window_keeps_the_page(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    stage.cx.simulate_resize(size(px(1_300.), px(800.)));
    open(&mut stage);
    until_drawn_after(&mut stage);
    stage.key("pagedown pagedown");
    let place = |stage: &mut Stage| {
        stage.has("look-pdf");
        stage.finder.read_with(stage.cx, |finder, cx| {
            match &finder.look.as_ref().unwrap().scene {
                Scene::Paper(reader) => {
                    let scroll = &reader.read(cx).scroll;
                    let all = scroll.max_offset().height + scroll.bounds().size.height;
                    -scroll.offset().y / all
                }
                _ => panic!("no document"),
            }
        })
    };
    let before = place(&mut stage);
    stage.cx.simulate_resize(size(px(700.), px(800.)));
    let after = place(&mut stage);
    assert!(
        before > 0.1 && (before - after).abs() < 0.03,
        "{before} {after}"
    );
}

#[gpui::test]
fn a_page_key_pressed_too_early_does_not_leave_the_document(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    stage.finder.update(stage.cx, |finder, _| {
        finder.outside.viewer = Some(broken("mute"))
    });
    open(&mut stage);
    stage.until(
        "it to be on its way",
        |finder| matches!(&finder.look, Some(look) if matches!(look.scene, Scene::Fetching(_))),
    );
    let before = stage.chosen();
    stage.key("pageup");
    assert_eq!(stage.chosen(), before);
    stage.key("up");
    assert_ne!(stage.chosen(), before);
}
