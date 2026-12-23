//! What is selected must be shown to be in the listing before anything acts on it, and is let go only when it is
//! known to be gone.
mod common;
use common::stage::Stage;
use find3r_gpui::{finder::Finder, view::sheet::Sheet};
use gpui::TestAppContext;
use serde_json::{Value, json};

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
/// Everything that acts asks this first.
#[track_caller]
fn refuses(stage: &mut Stage) {
    stage.key("cmd-backspace cmd-c");
    assert!(stage.read(|finder| finder.sheet.is_none() && finder.clip.is_none()));
}
#[track_caller]
fn deletes(stage: &mut Stage, name: &str) {
    stage.key("cmd-backspace");
    let name = name.to_owned();
    stage.until("a plan of exactly that", move |finder| {
        matches!(&finder.sheet, Some(Sheet::Plan(plan))
            if plan.ready.as_ref().is_some_and(|plan| plan.count == 1 && plan.label == name))
    });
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
    stage.key("cmd-backspace");
    assert!(stage.read(|finder| finder.sheet.is_some()));
}
