//! Folders side by side, against the scripted service.
mod common;
use common::stage::{NAS, Stage};
use find3r_gpui::{
    contract::ViewMode,
    finder::Finder,
    pane::Pane,
    state::{column::LIVE, listing::Row as _, place::Place},
    view::sheet::Sheet,
};
use gpui::{ExternalPaths, FileDropEvent, Modifiers, MouseButton, TestAppContext, point, px, size};
use serde_json::{Value, json};
use std::time::Duration;

fn photo(prefix: &str) -> Place {
    Place::bucket(NAS, "photo").folder(prefix)
}
/// The folder of every column, the remote's own as "/".
fn trail(finder: &Finder) -> Vec<String> {
    let name = |pane: &Pane| {
        let place = pane.place.as_ref().unwrap();
        place.door().unwrap_or("/".into())
    };
    finder.pane.iter().map(name).collect()
}
fn ready(pane: &Pane) -> bool {
    pane.meta.as_ref().is_some_and(|meta| meta.complete)
        && (pane.listing.count() == 0 || pane.listing.current(0).is_some())
}

impl Stage {
    fn column(cx: &mut TestAppContext, key: &[&str], prefix: &str) -> Self {
        let mut stage = Self::open(cx);
        stage.cx.simulate_resize(size(px(1_300.), px(700.)));
        stage.steer("Put", json!(key));
        stage.key("secondary-3");
        stage.go(photo(prefix));
        stage.settled();
        stage.steer("Opened", Value::Null);
        stage
    }
    fn settled(&mut self) {
        self.until("every column", |finder| {
            let mut pane = finder.pane.iter().skip(1);
            pane.all(|pane| ready(pane) || pane.fault.is_some() || pane.asleep())
        });
    }
    fn trail(&mut self) -> Vec<String> {
        self.read(trail)
    }
    /// Folders opened since this was last asked. The clock stands still.
    fn opened(&mut self) -> Value {
        self.cx.run_until_parked();
        self.steer("Opened", Value::Null)
    }
    /// A row is named by its column and its position there.
    fn click(&mut self, at: usize, index: usize) {
        self.press_at(format!("row-{at}-{index}"), Modifiers::default());
    }
    fn press_at(&mut self, name: String, modifier: Modifiers) {
        self.cx.run_until_parked();
        let name: &'static str = name.leak();
        let at = self.cx.debug_bounds(name).expect(name).center();
        self.cx.simulate_click(at, modifier);
    }
    fn live(&mut self) -> usize {
        self.read(|finder| finder.pane.iter().filter(|pane| pane.live()).count())
    }
}

#[gpui::test]
fn shows_every_level_side_by_side_and_goes_back_to_one(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    stage.pick("2026", "2026");
    stage.key("secondary-3");
    stage.until(
        "the bucket beside its remote, and the chosen folder",
        |finder| trail(finder) == ["/", "photo/", "2026/"] && ready(&finder.pane[2]),
    );
    assert_eq!(stage.read(|finder| finder.active()), 1);
    assert_eq!(
        stage.chosen().as_deref(),
        Some("2026"),
        "the selection stays"
    );
    assert_eq!(
        stage.steer("Watched", Value::Null),
        json!(2),
        "both, not only the active one"
    );

    stage.key("secondary-2");
    assert_eq!(
        stage.read(|finder| (finder.style.view == ViewMode::List, finder.pane.len())),
        (true, 1)
    );
    assert_eq!(stage.chosen().as_deref(), Some("2026"));
    assert_eq!(
        stage.steer("Live", Value::Null),
        json!(1),
        "the rest is closed"
    );
}

#[gpui::test]
fn arrows_walk_through_the_levels_and_the_way_there_stays_marked(cx: &mut TestAppContext) {
    let mut stage = Stage::column(cx, &[], "2026/");
    stage.key("down");
    stage.until("the first folder's own column", |finder| {
        trail(finder) == ["/", "photo/", "2026/", "2026/june/"] && ready(&finder.pane[3])
    });
    stage.opened();
    stage.key("right");
    stage.until("its first file", |finder| {
        finder.active() == 3
            && finder
                .selection
                .only()
                .is_some_and(|row| row.name() == "beach.jpg")
    });
    let door = stage.read(|finder| finder.door(2));
    assert_eq!(door.as_deref(), Some("2026/june/"));
    assert_eq!(
        stage.opened(),
        json!([]),
        "what is open is not opened again"
    );

    stage.key("left");
    stage.until("the folder it came from", |finder| {
        finder.active() == 2
            && finder
                .selection
                .only()
                .is_some_and(|row| row.key() == "2026/june/")
    });
    assert_eq!(stage.opened(), json!([]));
    stage.key("down right");
    stage.until("the other folder, entered without a pause", |finder| {
        finder.title() == "may"
            && finder
                .selection
                .only()
                .is_some_and(|row| row.name() == "IMG_0001.jpg")
    });
    stage.key("secondary-up secondary-up secondary-up");
    stage.until("the remote", |finder| {
        finder.active() == 0
            && finder
                .selection
                .only()
                .is_some_and(|row| row.name() == "photo")
    });
    assert_eq!(stage.trail(), ["/", "photo/"], "deeper columns close");
    stage.key("left");
    assert_eq!(stage.read(|finder| finder.active()), 0);
}

#[gpui::test]
fn passing_over_folders_opens_only_the_one_the_keyboard_rests_on(cx: &mut TestAppContext) {
    let mut stage = Stage::column(cx, &["m/a/1", "m/b/1", "m/c/1", "m/d"], "m/");
    stage.key("down");
    stage.settled();
    assert_eq!(stage.opened(), json!(["m/a/"]));
    stage.key("down down");
    assert_eq!(stage.opened(), json!([]), "not before the keyboard rests");
    assert_eq!(
        stage.trail().last().map(String::as_str),
        Some("m/c/"),
        "its place is kept"
    );
    stage
        .cx
        .executor()
        .advance_clock(Duration::from_millis(149));
    assert_eq!(stage.opened(), json!([]));
    stage.cx.executor().advance_clock(Duration::from_millis(1));
    assert_eq!(stage.opened(), json!(["m/c/"]));
    stage.key("down");
    assert_eq!(
        stage.trail().last().map(String::as_str),
        Some("m/"),
        "a file has no column"
    );
    // A click does not wait.
    stage.click(2, 1);
    assert_eq!(stage.opened(), json!(["m/b/"]));
    stage.key("up secondary-down");
    stage.until("the folder entered at once", |finder| finder.title() == "a");
    assert_eq!(stage.opened(), json!(["m/a/"]));
}

#[gpui::test]
fn a_click_in_another_column_moves_the_one_selection_there(cx: &mut TestAppContext) {
    let mut stage = Stage::column(cx, &["m/a/1", "m/a/2", "m/b/1"], "m/a/");
    stage.key("secondary-a");
    stage.until("both files", |finder| finder.selection.count() == 2);
    assert_eq!(stage.steer("Manifests", Value::Null), json!(1));
    stage.press_at("row-2-1".into(), Modifiers::secondary_key());
    stage.until("the folder in the middle", |finder| {
        finder.active() == 2
            && finder
                .selection
                .only()
                .is_some_and(|row| row.key() == "m/b/")
    });
    assert_eq!(stage.steer("Manifests", Value::Null), json!(0), "released");
    stage.settled();
    assert_eq!(stage.trail(), ["/", "photo/", "m/", "m/b/"]);
    stage.key("secondary-[");
    stage.until("back", |finder| {
        finder.title() == "a" && finder.active() == 3
    });
    // An empty part of a column takes the keyboard there and selects nothing.
    let below = stage.cx.debug_bounds("row-1-2").unwrap().center() + point(px(0.), px(500.));
    stage.cx.simulate_click(below, Modifiers::default());
    assert_eq!(
        stage.read(|finder| (finder.active(), finder.selection.count())),
        (1, 0)
    );
    assert_eq!(stage.trail(), ["/", "photo/"]);
}

#[gpui::test]
fn late_answers_reach_their_own_column_or_none(cx: &mut TestAppContext) {
    let mut stage = Stage::column(cx, &["m/a/1", "m/b/2", "m/b/3"], "m/");
    stage.steer("Stall", json!("ListingOpen"));
    stage.click(2, 0);
    stage.click(2, 1);
    stage.steer("Flush", Value::Null);
    stage.settled();
    assert_eq!(stage.trail()[3], "m/b/");
    let name = stage.read(|finder| {
        finder.pane[3]
            .listing
            .row(0)
            .map(|row| row.name().to_owned())
    });
    assert_eq!(name.as_deref(), Some("2"));

    stage.steer("Stall", json!("SelectionFreeze"));
    stage.key("secondary-a left");
    stage.steer("Flush", Value::Null);
    stage.until("the bucket's row", |finder| {
        finder.active() == 1 && finder.selection.only().is_some_and(|row| row.key() == "m/")
    });
    assert_eq!(stage.steer("Manifests", Value::Null), json!(0), "released");

    // The column to the left changes its order while this one has a selection.
    stage.click(2, 1);
    let before = stage.read(|finder| finder.pane[1].listing.revision());
    let id = stage.read(|finder| finder.pane[1].listing_id().unwrap().to_owned());
    stage.steer("Put", json!("aaa/1"));
    stage.steer("ListingRefresh", json!({"listingId":id}));
    stage.until("its new order", |finder| {
        finder.pane[1].listing.revision() > before
    });
    assert_eq!(
        stage
            .read(|finder| finder.selection.only().map(|row| row.key().to_owned()))
            .as_deref(),
        Some("m/b/")
    );
    assert_eq!(stage.trail()[1..], ["photo/", "m/", "m/b/"]);
}

const DEEP: &str = "1/2/3/4/5/6/7/8/9/10/";

#[gpui::test]
fn a_deep_trail_keeps_eight_columns_live_and_wakes_the_others(cx: &mut TestAppContext) {
    let mut stage = Stage::column(cx, &[&format!("{DEEP}end")], DEEP);
    assert_eq!(stage.read(|finder| finder.pane.len()), 12);
    assert_eq!(stage.live(), LIVE);
    assert_eq!(
        stage.steer("Watched", Value::Null),
        json!(LIVE),
        "every live one is watched"
    );
    assert_eq!(stage.steer("Live", Value::Null), json!(LIVE));
    let asleep = stage.read(|finder| finder.pane.iter().map(Pane::asleep).collect::<Vec<_>>());
    assert_eq!(
        asleep.iter().position(|asleep| !asleep),
        Some(0),
        "buckets are always here"
    );
    assert_eq!(asleep[1..5], [true, true, true, false]);

    for level in (1..=10).rev() {
        stage.key("left");
        stage.until("the way back", |finder| {
            finder.active() == level && finder.selection.only().is_some_and(|row| row.is_folder())
        });
        assert!(stage.live() <= LIVE);
    }
    stage.settled();
    assert_eq!(stage.trail(), ["/", "photo/", "1/"]);
    assert_eq!(stage.steer("Live", Value::Null), json!(2));
}

#[gpui::test]
fn the_window_shares_its_pages_between_the_columns(cx: &mut TestAppContext) {
    let mut stage = Stage::open(cx);
    stage.cx.simulate_resize(size(px(1_300.), px(700.)));
    stage.key("secondary-3");
    stage.go_huge();
    let held = |finder: &Finder| -> usize {
        finder
            .pane
            .iter()
            .skip(1)
            .map(|pane| pane.listing.held())
            .sum()
    };
    for page in 0..60 {
        stage.finder.update(stage.cx, |finder, cx| {
            finder.show(1, page * 200);
            cx.notify();
        });
        stage.until("a page", |finder| {
            finder.pane[1].listing.current(page * 200).is_some()
        });
    }
    assert_eq!(stage.read(held), 40);
    stage.press("load-1");
    stage.until("the rest", |finder| {
        finder.pane[1].listing.count() == 120_000
    });
    stage.key("left");
    stage.until("the bucket", |finder| {
        finder.active() == 0 && finder.selection.count() == 1
    });
    assert!(stage.read(held) <= 2, "{}", stage.read(held));
}

#[gpui::test]
fn a_crowded_folder_closes_the_farthest_column_first(cx: &mut TestAppContext) {
    let mut stage = Stage::column(cx, &["m/a/1"], "m/a/");
    let id = stage.read(|finder| finder.pane().listing_id().unwrap().to_owned());
    stage.steer("Crowd", json!(id));
    stage.until("room", |finder| finder.pane[1].asleep());
    stage.settled();
    assert_eq!(stage.live(), 2);
    assert_eq!(
        stage.trail(),
        ["/", "photo/", "m/", "m/a/"],
        "its place stays"
    );
    stage.key("left left");
    stage.until("it reopened when entered", |finder| {
        finder.active() == 1 && finder.selection.only().is_some_and(|row| row.key() == "m/")
    });
}

#[gpui::test]
fn a_column_that_failed_is_tried_again_by_itself(cx: &mut TestAppContext) {
    let mut stage = Stage::column(cx, &["m/a/1", "m/b/1"], "m/");
    stage.steer("Refuse", json!(["m/a/"]));
    stage.click(2, 0);
    stage.until("the failure", |finder| finder.pane[3].fault.is_some());
    assert_eq!(stage.chosen().as_deref(), Some("a"));
    stage.opened();
    stage.press("retry-3");
    stage.until("another failure", |finder| finder.pane[3].fault.is_some());
    stage.steer("Refuse", Value::Null);
    stage.press("retry-3");
    stage.until("its rows", |finder| ready(&finder.pane[3]));
    assert_eq!(
        stage.opened(),
        json!(["m/a/", "m/a/"]),
        "and no other column"
    );
    assert_eq!(stage.read(|finder| finder.active()), 2);
}

#[gpui::test]
fn a_column_the_helper_forgot_opens_again_in_its_place(cx: &mut TestAppContext) {
    let mut stage = Stage::column(cx, &["m/a/1"], "m/a/");
    stage.key("down");
    let id = stage.read(|finder| finder.pane[1].listing_id().unwrap().to_owned());
    stage.steer("Expire", json!(id));
    stage.until("a new listing", |finder| {
        finder.pane[1].listing_id().is_some_and(|new| new != id) && ready(&finder.pane[1])
    });
    assert_eq!(stage.opened(), json!([""]));
    assert_eq!(
        stage.chosen().as_deref(),
        Some("1"),
        "elsewhere nothing changes"
    );
}

#[gpui::test]
fn an_empty_folder_keeps_the_keyboard_outside(cx: &mut TestAppContext) {
    let mut stage = Stage::column(cx, &["m/none/", "m/z"], "m/");
    stage.key("down");
    stage.settled();
    stage.key("right");
    assert_eq!(stage.read(|finder| finder.active()), 2);
    stage.key("secondary-down");
    assert_eq!(
        stage.read(|finder| finder.title()),
        "none",
        "but it can be opened"
    );
    stage.key("secondary-shift-n");
    stage.key("secondary-a");
    stage.cx.simulate_input("new");
    stage.key("enter");
    stage.until("a folder in the active column", |finder| {
        finder
            .selection
            .only()
            .is_some_and(|row| row.key() == "m/none/new/")
    });
}

#[gpui::test]
fn a_filter_belongs_to_one_column_and_a_sort_to_all(cx: &mut TestAppContext) {
    let mut stage = Stage::column(cx, &["m/a", "m/b", "m/c"], "m/");
    stage.key("secondary-f");
    stage.cx.simulate_input("b");
    stage.until("one match", |finder| finder.pane[2].listing.count() == 1);
    assert_eq!(stage.read(|finder| finder.pane[1].listing.count()), 13);
    stage.key("enter left");
    stage.until("every row again", |finder| {
        !finder.filtering && finder.pane[2].listing.count() == 3
    });
    stage.finder.update(stage.cx, |finder, cx| {
        finder.sort(find3r_gpui::contract::SortField::Size, cx)
    });
    stage.until("both sorted", |finder| {
        let size = |pane: &Pane| {
            let meta = pane.meta.as_ref();
            meta.is_some_and(|meta| {
                meta.arrangement.field == find3r_gpui::contract::SortField::Size
            })
        };
        size(&finder.pane[1]) && size(&finder.pane[2])
    });
}

#[gpui::test]
fn files_from_finder_go_to_the_column_under_the_pointer(cx: &mut TestAppContext) {
    let mut stage = Stage::column(cx, &["m/a/1"], "m/a/");
    let over = |stage: &mut Stage, at: usize| {
        stage
            .finder
            .update(stage.cx, |finder, _| finder.note = None);
        stage.cx.run_until_parked();
        let position = stage
            .cx
            .debug_bounds(format!("row-{at}-0").leak())
            .unwrap()
            .center();
        let paths = ExternalPaths::default();
        stage
            .cx
            .simulate_event(FileDropEvent::Entered { position, paths });
        stage.cx.simulate_event(FileDropEvent::Pending { position });
        stage.cx.simulate_event(FileDropEvent::Submit { position });
        stage.read(|finder| finder.note.clone())
    };
    assert!(over(&mut stage, 0).is_some(), "a remote takes no files");
    assert_eq!(over(&mut stage, 2), None);
    stage.finder.update(stage.cx, |finder, cx| {
        let target = finder.pane[2].location();
        finder.upload_into(target, vec!["/Users/me/new.jpg".into()], cx)
    });
    stage.until("the file in the middle column", |finder| {
        finder.pane[2].listing.count() == 2
    });
    assert_eq!(
        stage.read(|finder| finder.active()),
        3,
        "the keyboard stays"
    );
}

#[gpui::test]
fn a_column_is_as_wide_as_its_edge_is_dragged(cx: &mut TestAppContext) {
    let mut stage = Stage::column(cx, &["m/a/1"], "m/");
    stage.cx.run_until_parked();
    let before = stage.read(|finder| finder.width(1));
    let edge = stage.cx.debug_bounds("edge-1").unwrap().center();
    let to = |by: f32| edge + point(px(by), px(0.));
    stage
        .cx
        .simulate_mouse_down(edge, MouseButton::Left, Modifiers::default());
    stage
        .cx
        .simulate_mouse_move(to(20.), MouseButton::Left, Modifiers::default());
    stage
        .cx
        .simulate_mouse_move(to(80.), MouseButton::Left, Modifiers::default());
    assert!((stage.read(|finder| finder.width(1)) - before - 80.).abs() < 6.);
    stage
        .cx
        .simulate_mouse_move(to(-900.), MouseButton::Left, Modifiers::default());
    stage
        .cx
        .simulate_mouse_up(to(-900.), MouseButton::Left, Modifiers::default());
    assert_eq!(stage.read(|finder| finder.width(1)), 140.);
    assert_eq!(
        stage.read(|finder| finder.width(2)),
        before,
        "only that one"
    );
    assert_eq!(
        stage.read(|finder| finder.active()),
        2,
        "and the keyboard stays"
    );
}

#[gpui::test]
fn the_column_with_the_keyboard_is_always_in_sight(cx: &mut TestAppContext) {
    let mut stage = Stage::column(cx, &[&format!("{DEEP}end")], "1/");
    stage.cx.simulate_resize(size(px(900.), px(600.)));
    let seen_within = |stage: &mut Stage, right: f32| {
        stage.cx.run_until_parked();
        let at = stage.read(|finder| finder.active());
        let row = stage.cx.debug_bounds(format!("row-{at}-0").leak()).unwrap();
        assert!(
            row.left() >= px(212.) && row.right() <= px(right),
            "{at}: {row:?}"
        );
    };
    let seen = |stage: &mut Stage| seen_within(stage, 900.);
    stage.key("down");
    for level in 3..=10 {
        stage.key("right");
        stage.until("the next level", |finder| {
            finder.active() == level && finder.selection.count() == 1
        });
        seen(&mut stage);
    }
    // The window grows and shrinks around the same column.
    stage.cx.simulate_resize(size(px(2_600.), px(600.)));
    seen_within(&mut stage, 2_600.);
    stage.cx.simulate_resize(size(px(900.), px(600.)));
    seen(&mut stage);
    for level in (1..10).rev() {
        stage.key("left");
        stage.until("the level above", |finder| {
            finder.active() == level && finder.selection.count() == 1
        });
        seen(&mut stage);
    }
}

#[gpui::test]
fn types_ahead_and_deletes_in_the_active_column_only(cx: &mut TestAppContext) {
    let mut stage = Stage::column(cx, &["m/apple/1", "m/pear/1", "pear.txt"], "m/");
    stage.pick("pe", "pear");
    stage.settled();
    assert_eq!(stage.trail()[2..], ["m/", "m/pear/"]);
    stage.key("secondary-backspace");
    stage.until("a question about one file", |finder| {
        matches!(&finder.sheet, Some(Sheet::Plan(plan)) if plan.ready.as_ref().is_some_and(|plan| plan.count == 1))
    });
    stage
        .finder
        .update(stage.cx, |finder, cx| finder.confirm(cx));
    stage.until("the folder gone, and its column", |finder| {
        finder.pane[2].listing.count() == 1 && trail(finder) == ["/", "photo/", "m/"]
    });
    assert_eq!(stage.read(|finder| finder.pane[1].listing.count()), 14);
}

#[gpui::test]
fn a_restarted_helper_brings_every_column_back(cx: &mut TestAppContext) {
    let mut stage = Stage::column(cx, &[], "2026/june/");
    stage.finder.update(stage.cx, |finder, cx| {
        finder.create_folder("crash".into(), cx)
    });
    stage.until("the banner", |finder| finder.dead);
    assert_eq!(stage.read(|finder| finder.pane[2].listing.count()), 2);
    stage
        .finder
        .update(stage.cx, |finder, cx| finder.restart(cx));
    stage.until("each column", |finder| {
        !finder.dead && finder.pane.iter().skip(1).all(ready)
    });
    assert_eq!(stage.trail(), ["/", "photo/", "2026/", "2026/june/"]);
    assert_eq!(stage.steer("Watched", Value::Null), json!(3));
}
