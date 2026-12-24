//! What is selected must be shown to be in the listing before anything acts on it, and is let go only when it is
//! known to be gone.
mod common;
use common::stage::{NAS, Stage};
use find3r_gpui::{
    contract::{ListingPhase, SortField},
    finder::Finder,
    state::place::Place,
    view::sheet::{Sheet, list, more},
};
use gpui::TestAppContext;
use serde_json::{Value, json};
use std::time::Duration;

/// The call that shows where selected rows are.
const CHECK: &str = "ListingCheck";

fn reload(stage: &mut Stage) {
    let before = stage.read(|finder| finder.pane().listing.revision());
    stage
        .finder
        .update(stage.cx, |finder, cx| finder.reload(cx));
    stage.until("the new order", |finder| {
        finder.pane().listing.revision() > before
    });
}
fn phase(finder: &Finder) -> Option<ListingPhase> {
    Some(finder.pane().meta.as_ref()?.phase)
}
/// Everything that acts asks this first.
#[track_caller]
fn refuses(stage: &mut Stage) {
    stage.key("secondary-backspace secondary-c");
    assert!(stage.read(|finder| finder.sheet.is_none() && finder.clip.is_none()));
}
#[track_caller]
fn deletes(stage: &mut Stage, name: &str) {
    stage.key("secondary-backspace");
    let name = name.to_owned();
    stage.until("a plan of exactly that", move |finder| {
        matches!(&finder.sheet, Some(Sheet::Plan(plan))
            if plan.ready.as_ref().is_some_and(|plan| plan.count == 1 && plan.label == name))
    });
}
/// `z.txt` is selected, and then many keys come before it: a refresh has only the first page of them.
fn buried(cx: &mut TestAppContext, count: usize) -> Stage {
    let mut stage = Stage::photo(cx);
    stage.steer("Put", json!("z.txt"));
    reload(&mut stage);
    stage.pick("z.", "z.txt");
    let key: Vec<_> = (0..count).map(|at| format!("a-{at:05}.txt")).collect();
    stage.steer("Put", json!(key));
    stage.steer("Freeze", json!(true));
    stage
}

#[gpui::test]
fn a_check_nobody_answers_is_tried_again_and_then_the_user_can(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    stage.pick("sun", "sunset.jpg");
    stage.steer("Stall", json!(CHECK));
    reload(&mut stage);
    refuses(&mut stage);
    assert!(stage.read(|finder| !finder.unsure()), "not yet");
    stage.until("the end of the tries", Finder::unsure);
    assert_eq!(stage.chosen().as_deref(), Some("sunset.jpg"));
    refuses(&mut stage);
    assert!(stage.has("check-again"));

    // Late answers of calls that were given up mean nothing.
    stage.steer("Flush", Value::Null);
    assert!(stage.read(Finder::unsure));
    stage.press("check-again");
    stage.until("the answer", |finder| !finder.unsure());
    stage.steer("Echo", Value::Null);
    assert!(!stage.has("check-again"));
    deletes(&mut stage, "sunset.jpg");
}

#[gpui::test]
fn a_check_that_failed_is_no_proof_that_a_row_is_gone(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    stage.pick("sun", "sunset.jpg");
    stage.steer("Fault", json!({"tag":CHECK,"count":1}));
    reload(&mut stage);
    stage.steer("Echo", Value::Null);
    assert_eq!(stage.chosen().as_deref(), Some("sunset.jpg"));
    refuses(&mut stage);
    stage.until("another try", |finder| finder.settled());
    assert!(
        stage.read(|finder| finder.note.is_none()),
        "no news is left"
    );
    deletes(&mut stage, "sunset.jpg");
}

#[gpui::test]
fn a_check_that_was_given_up_is_tried_again_with_the_next_news(cx: &mut TestAppContext) {
    let mut stage = buried(cx, 12_000);
    stage.steer("Fault", json!({"tag":CHECK,"count":1_000}));
    reload(&mut stage);
    stage.until("the end of the tries", Finder::unsure);
    assert_eq!(stage.chosen().as_deref(), Some("z.txt"));
    stage.steer("Fault", json!({"tag":CHECK,"count":0}));
    let before = stage.read(|finder| finder.pane().listing.revision());
    stage.steer("Page", Value::Null);
    stage.until("the answer", |finder| !finder.unsure());
    assert_eq!(
        stage.read(|finder| finder.pane().listing.revision()),
        before,
        "more rows, the same order"
    );
    assert_eq!(stage.chosen().as_deref(), Some("z.txt"));
}

#[gpui::test]
fn another_choice_ends_the_news_of_a_check_that_was_given_up(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    stage.pick("sun", "sunset.jpg");
    stage.steer("Stall", json!(CHECK));
    reload(&mut stage);
    stage.until("the end of the tries", Finder::unsure);
    stage.until("the rows", |finder| {
        finder.pane().listing.current(0).is_some()
    });
    stage.key("home");
    assert!(stage.read(|finder| !finder.unsure() && finder.settled()));
    stage.key("secondary-backspace");
    assert!(stage.read(|finder| finder.sheet.is_some()));
}

#[gpui::test]
fn a_row_the_first_page_lacks_stays_selected_until_the_listing_has_it(cx: &mut TestAppContext) {
    let mut stage = buried(cx, 1_500);
    reload(&mut stage);
    stage.steer("Echo", Value::Null);
    assert_eq!(stage.read(phase), Some(ListingPhase::Loading));
    assert_eq!(stage.read(|finder| finder.pane().listing.count()), 1_000);
    assert_eq!(stage.chosen().as_deref(), Some("z.txt"));
    refuses(&mut stage);
    stage.steer("Freeze", json!(false));
    stage.until("the row", |finder| finder.settled());
    assert_eq!(stage.read(phase), Some(ListingPhase::Complete));
    let at = stage.read(|finder| finder.selection.at(&finder.pane().listing));
    assert_eq!(at, Some(1_511), "one name comes after it");
    deletes(&mut stage, "z.txt");
}

#[gpui::test]
fn a_row_that_is_gone_is_let_go_when_everything_was_read(cx: &mut TestAppContext) {
    let mut stage = buried(cx, 1_500);
    stage.steer("Drop", json!("z.txt"));
    reload(&mut stage);
    stage.steer("Echo", Value::Null);
    assert_eq!(stage.chosen().as_deref(), Some("z.txt"), "nobody knows yet");
    stage.steer("Freeze", json!(false));
    stage.until("the end of the selection", |finder| {
        finder.selection.is_empty()
    });
    assert_eq!(stage.read(phase), Some(ListingPhase::Complete));
    refuses(&mut stage);
}

/// The first page does not have it. That answer comes only after the next page brought it and it was chosen again,
/// all in the same order of the rows.
#[gpui::test]
fn an_answer_from_before_a_choice_never_touches_it(cx: &mut TestAppContext) {
    let mut stage = buried(cx, 4_000);
    let key: Vec<_> = (0..12_000).map(|at| format!("zz-{at:05}.txt")).collect();
    stage.steer("Put", json!(key));
    stage.steer("Stall", json!(CHECK));
    reload(&mut stage);
    let order = stage.read(|finder| finder.pane().listing.revision());
    stage.steer("Page", Value::Null);
    stage.until("another page", |finder| {
        finder.pane().listing.count() == 6_000
    });
    stage
        .finder
        .update(stage.cx, |finder, cx| finder.need(0, 3_990..4_020, cx));
    stage.until("its row", |finder| {
        finder.pane().listing.find("z.txt").is_some()
    });
    stage.finder.update(stage.cx, |finder, cx| {
        let index = finder.pane().listing.find("z.txt").unwrap();
        finder.reach(index, false, cx);
    });
    assert!(stage.read(Finder::settled), "it was seen");
    stage.steer("Flush", Value::Null);
    assert_eq!(stage.chosen().as_deref(), Some("z.txt"));
    assert!(stage.read(Finder::settled));
    let now = stage.read(|finder| finder.pane().listing.revision());
    assert_eq!(now, order);
}

/// To keep a row in its place, the window asks where it went. By then the user may be somewhere else.
#[gpui::test]
fn a_late_place_never_scrolls_away_from_a_newer_choice(cx: &mut TestAppContext) {
    let mut stage = Stage::open(cx);
    stage.go_huge();
    stage.finder.update(stage.cx, |finder, cx| {
        finder.show(0, 50_000);
        cx.notify();
    });
    stage.until("the rows there", |finder| {
        finder.pane().listing.current(50_000).is_some()
    });
    stage.steer("Stall", json!("ListingLocate"));
    let before = stage.read(|finder| finder.pane().listing.revision());
    stage.key("secondary-a");
    stage.until("everything", |finder| finder.selection.count() == 100_000);
    stage
        .finder
        .update(stage.cx, |finder, cx| finder.sort(SortField::Size, cx));
    stage.until("another order", |finder| {
        finder.pane().listing.revision() > before
    });
    stage.key("home");
    stage.steer("Flush", Value::Null);
    let shown = stage.read(|finder| finder.pane().view().0);
    assert_eq!(shown, 0.);
}

#[gpui::test]
fn a_listing_that_stops_half_way_says_that_the_choice_is_unsure(cx: &mut TestAppContext) {
    let mut stage = buried(cx, 1_500);
    reload(&mut stage);
    stage.steer("Echo", Value::Null);
    let id = stage.read(|finder| finder.pane().listing_id().unwrap().to_owned());
    stage.steer("Crowd", json!(id));
    stage.until("the news", Finder::unsure);
    assert_eq!(stage.chosen().as_deref(), Some("z.txt"));
    refuses(&mut stage);
}

/// What the open question says: how many objects it holds, and the first names of what was chosen.
fn said(finder: &Finder) -> Option<(u64, Vec<String>, u64)> {
    let Some(Sheet::Plan(plan)) = &finder.sheet else {
        return None;
    };
    let ready = plan.ready.as_ref()?;
    Some((ready.count, list(ready).to_vec(), more(ready)))
}

#[gpui::test]
fn a_question_describes_what_it_holds_and_not_what_is_selected_by_now(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    // As they are listed: a key has 10 before 9.
    let key = ["9.txt", "10.txt", "11.txt", "12.txt"];
    stage.steer("Put", json!(key));
    reload(&mut stage);
    stage.until("the rows", |finder| {
        finder.pane().listing.current(0).is_some()
    });
    stage.finder.update(stage.cx, |finder, cx| {
        for key in key {
            let index = finder.pane().listing.find(key).unwrap();
            finder.select(cx, |selection, listing| selection.toggle(listing, index));
        }
    });
    stage.key("secondary-backspace");
    stage.until("the question", |finder| said(finder).is_some());
    let first = ["9.txt", "10.txt", "11.txt"].map(str::to_owned).to_vec();
    assert_eq!(stage.read(said), Some((4, first.clone(), 1)));

    // One of them goes, and then something else is chosen.
    stage.steer("Drop", json!("9.txt"));
    reload(&mut stage);
    stage.until("the rest of the choice", |finder| {
        finder.selection.count() == 3
    });
    assert_eq!(stage.read(said), Some((4, first.clone(), 1)));
    stage.finder.update(stage.cx, |finder, cx| {
        finder.select(cx, |selection, listing| selection.set(listing, 0));
    });
    assert_eq!(stage.read(said), Some((4, first, 1)));
}

#[gpui::test]
fn a_question_about_everything_names_the_first_rows(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    let first: Vec<_> = stage.name().into_iter().take(3).collect();
    stage.key("secondary-a");
    stage.until("everything", |finder| finder.selection.count() == 12);
    stage.key("secondary-c secondary-backspace");
    stage.until("the question", |finder| said(finder).is_some());
    let (_, name, more) = stage.read(said).unwrap();
    assert_eq!((&name, more), (&first, 9));
    stage.key("escape");

    // Copied, and pasted where none of them is.
    stage.go(Place::bucket(NAS, "backup"));
    stage
        .finder
        .update(stage.cx, |finder, cx| finder.paste(true, cx));
    stage.until("the question about a move", |finder| said(finder).is_some());
    let (_, name, more) = stage.read(said).unwrap();
    assert_eq!((name, more), (first, 9));
}

#[gpui::test]
fn a_question_names_nothing_that_is_gone(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    let name = stage.name();
    stage.steer("Put", json!(["0/only.txt"]));
    reload(&mut stage);
    stage.key("secondary-a");
    stage.until("everything", |finder| finder.selection.count() == 13);
    assert_eq!(stage.name()[0], "0");
    // Somebody else deletes it, and nobody here knows.
    stage.steer("Drop", json!("0/only.txt"));
    stage.key("secondary-backspace");
    stage.until("the question", |finder| said(finder).is_some());
    let (_, root, more) = stage.read(said).unwrap();
    assert_eq!((root, more), (name[..3].to_vec(), 9));
}

#[gpui::test]
fn a_select_all_nobody_answers_is_asked_again_and_then_the_user_can(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    stage.key("home");
    stage.steer("Stall", json!("SelectionFreeze"));
    stage.key("secondary-a");
    refuses(&mut stage);
    stage.until("the end of the tries", Finder::unsure);
    refuses(&mut stage);
    // Something else can still be chosen.
    stage.key("home");
    assert!(stage.read(|finder| finder.settled() && !finder.unsure()));
    assert!(!stage.has("check-again"));
}

#[gpui::test]
fn a_select_all_nobody_answers_is_asked_again_with_the_button(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    stage.steer("Stall", json!("SelectionFreeze"));
    stage.key("secondary-a");
    stage.until("the end of the tries", Finder::unsure);
    stage.press("check-again");
    assert!(stage.read(|finder| !finder.unsure() && !finder.settled()));
    stage.steer("Flush", Value::Null);
    stage.until("everything", |finder| finder.selection.count() == 12);
    assert_eq!(stage.steer("Manifests", Value::Null), json!(1));
}

/// How many calls with this name the helper still has to answer.
fn open(stage: &mut Stage, tag: &str) -> Value {
    stage.steer("Echo", Value::Null);
    stage.steer("Late", json!(tag))
}

#[gpui::test]
fn a_question_to_the_helper_ends_when_nobody_waits_for_it(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    stage.pick("sun", "sunset.jpg");
    for tag in [CHECK, "SelectionFreeze"] {
        stage.steer("Stall", json!(tag));
        match tag {
            CHECK => reload(&mut stage),
            _ => stage.key("secondary-a"),
        }
        assert_eq!(open(&mut stage, tag), json!(1), "{tag}");
        stage.until("the end of the tries", Finder::unsure);
        assert_eq!(open(&mut stage, tag), json!(0), "{tag}: given up");
        for _ in 0..3 {
            stage.press("check-again");
            assert_eq!(open(&mut stage, tag), json!(1), "{tag}: once more");
            stage
                .finder
                .update(stage.cx, |finder, cx| finder.check_again(cx));
            assert_eq!(open(&mut stage, tag), json!(1), "{tag}: at most one");
            stage.until("the end of the tries", Finder::unsure);
        }
        stage.press("check-again");
        stage.until("the rows", |finder| {
            finder.pane().listing.current(0).is_some()
        });
        stage.key("home");
        assert_eq!(open(&mut stage, tag), json!(0), "{tag}: chosen anew");
    }
    assert_eq!(stage.steer("Manifests", Value::Null), json!(0));
}

#[gpui::test]
fn a_search_for_a_row_ends_with_the_next_one(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    stage.steer("Stall", json!("ListingLocate"));
    for text in ["s", "u", "n"] {
        stage.cx.simulate_input(text);
        assert_eq!(open(&mut stage, "ListingLocate"), json!(1));
    }
    stage.key("home");
    assert_eq!(open(&mut stage, "ListingLocate"), json!(0));
}

#[gpui::test]
fn a_manifest_that_crosses_with_the_end_of_its_call_is_released(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    stage.steer("Stall", json!("SelectionFreeze"));
    stage.steer("Cross", json!(true));
    stage.key("secondary-a");
    assert_eq!(open(&mut stage, "SelectionFreeze"), json!(1));
    assert_eq!(stage.steer("Manifests", Value::Null), json!(1));
    stage.key("home");
    stage.steer("Echo", Value::Null);
    assert_eq!(stage.steer("Manifests", Value::Null), json!(0));
    assert_eq!(stage.chosen().as_deref(), Some("2026"));
}

#[gpui::test]
fn an_order_nobody_answers_for_stops_no_action(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    stage.pick("sun", "sunset.jpg");
    stage.steer("Stall", json!("ListingArrange"));
    stage
        .finder
        .update(stage.cx, |finder, cx| finder.sort(SortField::Size, cx));
    deletes(&mut stage, "sunset.jpg");
}

#[gpui::test]
fn a_question_about_a_folder_names_the_folder_and_counts_what_is_in_it(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    stage.steer("Put", json!(["box/only.txt"]));
    reload(&mut stage);
    stage.pick("box", "box");
    deletes(&mut stage, "box");
}

/// The bucket as it was seen earlier, before the provider was asked again.
fn copied(cx: &mut TestAppContext) -> Stage {
    let mut stage = Stage::open(cx);
    stage.steer("Copy", json!("loading"));
    stage.finder.update(stage.cx, |finder, cx| {
        finder.go(Place::bucket(NAS, "photo"), cx)
    });
    stage.until("the copy", |finder| {
        finder.pane().listing.current(0).is_some()
    });
    stage
}

#[gpui::test]
fn the_rows_of_a_copy_are_shown_and_nothing_is_done_to_them_until_they_are_read_again(
    cx: &mut TestAppContext,
) {
    let mut stage = copied(cx);
    let (text, more) = stage.read(Finder::status);
    assert!(
        text.starts_with("12 items, as of ") && text.ends_with(", checking…"),
        "{text}"
    );
    assert_eq!(more, None);
    assert!(!stage.read(|finder| finder.takes(0)));
    stage.pick("sun", "sunset.jpg");
    refuses(&mut stage);
    for _ in 0..30 {
        stage.steer("Echo", Value::Null);
        stage.cx.executor().advance_clock(Duration::from_secs(1));
    }
    assert!(stage.read(|finder| !finder.unsure()), "still being read");

    let order = stage.read(|finder| finder.pane().listing.revision());
    stage.steer("Copy", Value::Null);
    stage.until("the proof", Finder::settled);
    let now = stage.read(|finder| finder.pane().listing.revision());
    assert_eq!(now, order, "the same rows");
    assert_eq!(stage.read(Finder::status).0, "1 of 12 selected, 812 bytes");
    deletes(&mut stage, "sunset.jpg");
}

#[gpui::test]
fn a_folder_of_a_copy_opens_at_once(cx: &mut TestAppContext) {
    let mut stage = copied(cx);
    stage.pick("202", "2026");
    stage.key("secondary-down");
    stage.until("the folder", |finder| {
        finder
            .location()
            .is_some_and(|location| location.prefix == "2026/")
    });
}

#[gpui::test]
fn a_copy_that_cannot_be_read_again_says_so_and_offers_another_try(cx: &mut TestAppContext) {
    let mut stage = copied(cx);
    stage.steer("Copy", json!("failed"));
    stage.until("the end", |finder| {
        phase(finder) == Some(ListingPhase::Failed)
    });
    let (text, more) = stage.read(Finder::status);
    assert!(text.contains(", not updated."), "{text}");
    assert_eq!(more, Some("Try Again"));
    stage.pick("sun", "sunset.jpg");
    refuses(&mut stage);
}

#[gpui::test]
fn select_all_waits_for_the_rows_of_a_copy_and_only_then_may_be_late(cx: &mut TestAppContext) {
    let mut stage = copied(cx);
    stage.steer("Stall", json!("SelectionFreeze"));
    stage.key("secondary-a");
    for _ in 0..30 {
        stage.steer("Echo", Value::Null);
        stage.cx.executor().advance_clock(Duration::from_secs(1));
    }
    assert!(stage.read(|finder| !finder.settled() && !finder.unsure()));
    stage.steer("Copy", Value::Null);
    stage.until("the end of the tries", Finder::unsure);
    stage.press("check-again");
    stage.steer("Flush", Value::Null);
    stage.until("everything", |finder| finder.selection.count() == 12);
}
