//! What a press means is settled when it goes down. Rows that arrive before it comes up never take its place.
mod common;
use common::stage::{NAS, Stage};
use find3r_gpui::{
    contract::{Bucket, JobRequest, JobSource, Location, Picked, ViewMode},
    finder::{Catalog, Finder},
    state::place::Place,
    view::sheet::Sheet,
};
use gpui::{
    Modifiers, MouseButton, MouseDownEvent, MouseUpEvent, Pixels, Point, TestAppContext, point, px,
};
use serde_json::{Value, json};

const VIEW: [ViewMode; 4] = [
    ViewMode::List,
    ViewMode::Icon,
    ViewMode::Column,
    ViewMode::Gallery,
];

fn folder() -> Place {
    Place::bucket(NAS, "photo").folder("press/")
}
/// A folder with some items, in one view.
fn stage(cx: &mut TestAppContext, view: ViewMode, name: &[&str]) -> Stage {
    let mut stage = Stage::open(cx);
    put(&mut stage, name);
    stage
        .finder
        .update(stage.cx, |finder, cx| finder.set_view(view, cx));
    stage.go(folder());
    stage
}
fn put(stage: &mut Stage, name: &[&str]) {
    let key: Vec<_> = name.iter().map(|name| format!("press/{name}")).collect();
    stage.steer("Put", json!(key));
}
/// Refreshes until the active pane shows exactly these, and draws them.
fn refresh(stage: &mut Stage, name: &[&str]) {
    stage
        .finder
        .update(stage.cx, |finder, cx| finder.reload(cx));
    let name: Vec<_> = name.iter().map(|name| (*name).to_owned()).collect();
    stage.until("the new rows", move |finder| {
        let listing = &finder.pane().listing;
        let row: Vec<_> = (0..listing.count())
            .filter_map(|index| listing.current(index))
            .map(|row| row.name().to_owned())
            .collect();
        row == name
    });
    stage.steer("Echo", Value::Null);
}
fn middle(stage: &mut Stage, name: &str) -> Point<Pixels> {
    stage.seen(&[name.to_owned()])[0].expect(name).center()
}
/// The active pane's row of that name.
fn row(stage: &mut Stage, name: &str) -> Point<Pixels> {
    let at = stage.read(Finder::active);
    middle(stage, &format!("name-{at}-{name}"))
}
fn down(stage: &mut Stage, position: Point<Pixels>, click_count: usize) {
    stage.cx.simulate_event(MouseDownEvent {
        position,
        modifiers: Modifiers::default(),
        button: MouseButton::Left,
        click_count,
        first_mouse: false,
    });
}
fn up(stage: &mut Stage, position: Point<Pixels>, click_count: usize) {
    stage.cx.simulate_event(MouseUpEvent {
        position,
        modifiers: Modifiers::default(),
        button: MouseButton::Left,
        click_count,
    });
}
fn click(stage: &mut Stage, position: Point<Pixels>) {
    down(stage, position, 1);
    up(stage, position, 1);
}
fn told(stage: &mut Stage) -> Vec<String> {
    let done = stage.steer("Done", Value::Null);
    let act = done.as_array().unwrap().iter();
    act.map(|one| one["act"].as_str().unwrap().to_owned())
        .collect()
}

#[gpui::test]
fn a_row_that_arrives_under_a_held_button_is_not_selected_in_any_view(cx: &mut TestAppContext) {
    for view in VIEW {
        let mut stage = stage(cx, view, &["b.txt", "c.txt"]);
        let at = row(&mut stage, "b.txt");
        down(&mut stage, at, 1);
        put(&mut stage, &["a.txt"]);
        refresh(&mut stage, &["a.txt", "b.txt", "c.txt"]);
        assert_eq!(row(&mut stage, "a.txt"), at, "it took the place, {view:?}");
        up(&mut stage, at, 1);
        assert_eq!(stage.chosen(), None, "{view:?}");
    }
}

#[gpui::test]
fn a_press_on_a_row_that_moved_away_does_not_clear_the_selection(cx: &mut TestAppContext) {
    for view in VIEW {
        let mut stage = stage(cx, view, &["b.txt", "c.txt"]);
        let at = row(&mut stage, "c.txt");
        click(&mut stage, at);
        let at = row(&mut stage, "b.txt");
        down(&mut stage, at, 1);
        put(&mut stage, &["a.txt"]);
        refresh(&mut stage, &["a.txt", "b.txt", "c.txt"]);
        up(&mut stage, at, 1);
        assert_eq!(stage.chosen().as_deref(), Some("c.txt"), "{view:?}");
    }
}

#[gpui::test]
fn a_double_click_opens_only_what_both_clicks_were_on(cx: &mut TestAppContext) {
    for view in VIEW {
        let mut stage = stage(cx, view, &["b/1", "c.txt"]);
        let at = row(&mut stage, "b");
        click(&mut stage, at);
        put(&mut stage, &["a/1"]);
        refresh(&mut stage, &["a", "b", "c.txt"]);
        down(&mut stage, at, 2);
        up(&mut stage, at, 2);
        assert_eq!(stage.chosen().as_deref(), Some("a"), "one click, {view:?}");
        assert_eq!(stage.read(|finder| finder.title()), "press", "{view:?}");
        // Two clicks on the same one do open it.
        let at = row(&mut stage, "b");
        click(&mut stage, at);
        down(&mut stage, at, 2);
        up(&mut stage, at, 2);
        assert_eq!(stage.read(|finder| finder.title()), "b", "{view:?}");
    }
}

#[gpui::test]
fn a_drag_takes_the_row_that_was_pressed(cx: &mut TestAppContext) {
    for view in VIEW {
        let mut stage = stage(cx, view, &["b.txt", "c.txt"]);
        let at = row(&mut stage, "b.txt");
        down(&mut stage, at, 1);
        put(&mut stage, &["a.txt"]);
        refresh(&mut stage, &["a.txt", "b.txt", "c.txt"]);
        let none = Modifiers::default();
        stage
            .cx
            .simulate_mouse_move(at + point(px(8.), px(2.)), MouseButton::Left, none);
        stage.cx.run_until_parked();
        let name = stage.read(|finder| finder.carry.as_ref().and_then(|carry| carry.name.clone()));
        assert_eq!(name.as_deref(), Some("b.txt"), "{view:?}");
        assert_eq!(stage.chosen().as_deref(), Some("b.txt"), "{view:?}");
        stage.offer("1.2.3");
        assert!(!stage.has("install-update"));
        stage.key("escape");
        if !stage.has("install-update") {
            stage.press("update");
        }
        stage.press("install-update");
        assert!(stage.has("restart-now"), "{view:?}");
    }
}

#[gpui::test]
fn a_drag_of_a_row_that_is_gone_takes_nothing(cx: &mut TestAppContext) {
    let mut stage = stage(cx, ViewMode::List, &["b.txt", "c.txt"]);
    let at = row(&mut stage, "b.txt");
    down(&mut stage, at, 1);
    stage.steer("Drop", json!("press/b.txt"));
    refresh(&mut stage, &["c.txt"]);
    stage.cx.simulate_mouse_move(
        at + point(px(8.), px(2.)),
        MouseButton::Left,
        Modifiers::default(),
    );
    assert!(stage.read(|finder| finder.carry.is_none()));
    assert_eq!(stage.chosen(), None);
}

#[gpui::test]
fn letting_go_over_a_folder_that_took_the_place_of_another_does_nothing(cx: &mut TestAppContext) {
    let mut stage = stage(cx, ViewMode::List, &["n/1", "z.txt"]);
    let none = Modifiers::default();
    let (from, to) = (row(&mut stage, "z.txt"), row(&mut stage, "n"));
    down(&mut stage, from, 1);
    let near = from + point(px(8.), px(2.));
    stage.cx.simulate_mouse_move(near, MouseButton::Left, none);
    stage.cx.simulate_mouse_move(to, MouseButton::Left, none);
    stage.cx.run_until_parked();
    assert!(stage.read(|finder| finder.aimed(false).is_some()));
    put(&mut stage, &["m/1"]);
    refresh(&mut stage, &["m", "n", "z.txt"]);
    up(&mut stage, to, 1);
    stage.steer("Echo", Value::Null);
    assert!(stage.read(|finder| finder.sheet.is_none() && finder.carry.is_none()));
    assert!(stage.read(|finder| finder.note.is_some()), "it says so");
}

#[gpui::test]
fn letting_go_of_rows_that_are_not_selected_any_more_does_nothing(cx: &mut TestAppContext) {
    let mut stage = stage(cx, ViewMode::List, &["n/1", "z.txt"]);
    let none = Modifiers::default();
    let (from, to) = (row(&mut stage, "z.txt"), row(&mut stage, "n"));
    down(&mut stage, from, 1);
    let near = from + point(px(8.), px(2.));
    stage.cx.simulate_mouse_move(near, MouseButton::Left, none);
    stage.cx.simulate_mouse_move(to, MouseButton::Left, none);
    stage.steer("Drop", json!("press/z.txt"));
    refresh(&mut stage, &["n"]);
    up(&mut stage, to, 1);
    stage.steer("Echo", Value::Null);
    let note = stage.read(|finder| finder.note.clone()).unwrap();
    assert_eq!(
        note,
        "The selection changed during the drag. Nothing was moved or copied."
    );
    assert!(stage.read(|finder| finder.sheet.is_none()));
}

#[gpui::test]
fn a_column_that_took_the_place_of_another_gets_no_click(cx: &mut TestAppContext) {
    let mut stage = stage(cx, ViewMode::Column, &["b/1", "c.txt"]);
    let at = row(&mut stage, "c.txt");
    click(&mut stage, at);
    // The empty part of the active column is pressed, and another folder comes to stand there.
    let blank = at + point(px(0.), px(200.));
    down(&mut stage, blank, 1);
    stage.go(Place::bucket(NAS, "photo").folder("2026/may/"));
    stage.key("down");
    stage.until("a row", |finder| finder.selection.count() == 1);
    up(&mut stage, blank, 1);
    assert_eq!(stage.read(|finder| finder.selection.count()), 1);
    assert_eq!(stage.read(|finder| finder.title()), "may");
}

#[gpui::test]
fn a_bucket_that_arrives_under_a_held_button_is_not_opened(cx: &mut TestAppContext) {
    let mut stage = Stage::open(cx);
    let at = middle(&mut stage, "bucket-huge");
    down(&mut stage, at, 1);
    stage.finder.update(stage.cx, |finder, cx| {
        let Some(Catalog::Ready(bucket)) = finder.catalog.get_mut(NAS) else {
            unreachable!()
        };
        let name = "camera".into();
        bucket.insert(
            1,
            Bucket {
                name,
                created: None,
            },
        );
        cx.notify();
    });
    assert_eq!(middle(&mut stage, "bucket-camera"), at);
    up(&mut stage, at, 1);
    assert_eq!(stage.read(|finder| finder.title()), "Home NAS");
}

#[gpui::test]
fn a_step_of_the_path_that_changed_under_a_held_button_is_not_followed(cx: &mut TestAppContext) {
    let mut stage = stage(cx, ViewMode::List, &["b/1", "c/1"]);
    stage.go(folder().folder("press/b/"));
    let at = middle(&mut stage, "step-3-b");
    down(&mut stage, at, 1);
    stage.go(folder().folder("press/c/"));
    assert_eq!(middle(&mut stage, "step-3-c"), at);
    // Something behind the step, so that following it would be seen.
    put(&mut stage, &["c/d/1"]);
    stage.go(folder().folder("press/c/d/"));
    up(&mut stage, at, 1);
    assert_eq!(stage.read(|finder| finder.title()), "d");
}

fn copy_onto_itself(key: &str) -> JobRequest {
    JobRequest::Copy {
        source: JobSource {
            remote_id: NAS.into(),
            bucket: "photo".into(),
            selection: Picked::Pick {
                key: vec![key.into()],
            },
        },
        target: Location {
            remote_id: NAS.into(),
            bucket: "photo".into(),
            prefix: String::new(),
        },
    }
}

#[gpui::test]
fn a_job_that_arrives_under_a_held_button_is_neither_canceled_nor_answered(
    cx: &mut TestAppContext,
) {
    for button in ["Cancel-0", "Replace-0"] {
        let mut stage = Stage::photo(cx);
        stage.job(copy_onto_itself("sunset.jpg"));
        stage
            .finder
            .update(stage.cx, |finder, _| finder.panel = true);
        let at = middle(&mut stage, button);
        down(&mut stage, at, 1);
        let second = stage.job(copy_onto_itself("notes.txt"));
        let first = stage.read(|finder| finder.board.job()[0].job_id.clone());
        assert_eq!(first, second, "the newest is above the others");
        assert_eq!(middle(&mut stage, button), at);
        told(&mut stage);
        up(&mut stage, at, 1);
        stage.steer("Echo", Value::Null);
        assert_eq!(told(&mut stage), [""; 0], "{button}");
    }
}

/// The rows change, and the window has not been drawn since.
fn change_unseen(stage: &mut Stage, name: &str) {
    stage.finder.update(stage.cx, |finder, _| {
        let at = finder.active();
        let listing = &mut finder.pane[at].listing;
        let left: Vec<_> = (0..listing.count())
            .filter_map(|index| listing.row(index).cloned())
            .filter(|row| row.name() != name)
            .collect();
        let revision = listing.revision();
        listing.announce(revision, left.len());
        listing.accept(revision, 0, left);
    });
}

#[gpui::test]
fn a_click_on_a_row_that_is_already_gone_does_not_reach_the_next_one(cx: &mut TestAppContext) {
    for button in [MouseButton::Left, MouseButton::Right] {
        for view in VIEW {
            let mut stage = stage(cx, view, &["a.txt", "b.txt", "c.txt"]);
            let at = row(&mut stage, "c.txt");
            click(&mut stage, at);
            let at = row(&mut stage, "a.txt");
            change_unseen(&mut stage, "a.txt");
            let none = Modifiers::default();
            stage.cx.simulate_mouse_down(at, button, none);
            stage.cx.simulate_mouse_up(at, button, none);
            let left = (button == MouseButton::Left).then_some("c.txt");
            assert_eq!(stage.chosen().as_deref(), left, "{button:?} {view:?}");
        }
    }
}

#[gpui::test]
fn files_go_to_the_folder_they_were_chosen_for(cx: &mut TestAppContext) {
    use std::{cell::RefCell, rc::Rc};
    let mut stage = stage(cx, ViewMode::List, &["b.txt"]);
    let (answer, wait) = async_channel::bounded::<Option<Vec<std::path::PathBuf>>>(1);
    let wait = Rc::new(RefCell::new(wait));
    stage.finder.update(stage.cx, |finder, cx| {
        finder.outside.choose = Box::new(move |_, cx| {
            let wait = wait.borrow().clone();
            cx.spawn(async move |_| wait.recv().await.ok()?)
        });
        finder.choose_upload(false, cx);
    });
    stage.go(Place::bucket(NAS, "backup"));
    answer
        .try_send(Some(vec!["/Users/me/new.jpg".into()]))
        .unwrap();
    stage.until("the upload", |finder| !finder.board.job().is_empty());
    let target = stage.read(|finder| finder.board.job()[0].target.clone());
    assert_eq!(target.as_deref(), Some("photo/press/"));
}

#[gpui::test]
fn a_row_hidden_by_a_filter_is_never_deleted(cx: &mut TestAppContext) {
    let mut stage = stage(cx, ViewMode::List, &["b.txt", "c.txt"]);
    let at = row(&mut stage, "b.txt");
    click(&mut stage, at);
    stage.key("secondary-f");
    stage.cx.simulate_input("c");
    stage.until("the filter", |finder| {
        finder.pane().listing.count() == 1 && finder.pane().listing.current(0).is_some()
    });
    stage.key("enter secondary-backspace");
    assert!(stage.read(|finder| !matches!(finder.sheet, Some(Sheet::Plan(_)))));
    stage.steer("Echo", Value::Null);
    stage.key("secondary-backspace");
    assert!(stage.read(|finder| finder.sheet.is_none() && finder.selection.is_empty()));
}

#[gpui::test]
fn letting_go_of_rows_nobody_has_checked_says_the_same(cx: &mut TestAppContext) {
    let mut stage = stage(cx, ViewMode::List, &["n/1", "z.txt"]);
    let none = Modifiers::default();
    let (from, to) = (row(&mut stage, "z.txt"), row(&mut stage, "n"));
    down(&mut stage, from, 1);
    let near = from + point(px(8.), px(2.));
    stage.cx.simulate_mouse_move(near, MouseButton::Left, none);
    stage.cx.simulate_mouse_move(to, MouseButton::Left, none);
    stage.steer("Stall", json!("ListingCheck"));
    refresh(&mut stage, &["n", "z.txt"]);
    up(&mut stage, to, 1);
    let note = stage.read(|finder| finder.note.clone()).unwrap();
    assert!(note.starts_with("The selection changed"), "{note}");
    assert!(stage.read(|finder| finder.sheet.is_none()));
}
