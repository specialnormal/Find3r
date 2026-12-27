//! The four views, their groups and what the window keeps, against the scripted service.
mod common;
use common::stage::{NAS, Stage};
use find3r_gpui::{
    contract::{GroupField, IconSize, ListingPhase, SortField, SortOrder, ViewMode},
    finder::{Finder, Report},
    gallery,
    search::Scope,
    state::place::Place,
    view::{look::Scene, sheet::Sheet},
};
use gpui::{Modifiers, MouseButton, Pixels, Point, TestAppContext, point, px, size};
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};

fn grouped(finder: &Finder) -> bool {
    finder.pane().meta.as_ref().is_some_and(|meta| {
        meta.arrangement.group == finder.style.group && (meta.sorted && !meta.group.is_empty())
    }) && finder.pane().listing.row(0).is_some()
}
fn label(finder: &Finder) -> Vec<String> {
    let pane = finder.pane();
    (0..pane.span().len())
        .map(|span| pane.label(span).to_owned())
        .collect()
}
fn group(stage: &mut Stage, field: GroupField) {
    stage.finder.update(stage.cx, |finder, cx| {
        finder.restyle(|style| style.group = field, cx)
    });
    stage.until("the groups", grouped);
}
fn view(stage: &mut Stage, key: &str) {
    stage.key(key);
    stage.cx.run_until_parked();
}
fn middle(stage: &mut Stage, name: &str) -> Point<Pixels> {
    stage.seen(&[name.to_owned()])[0].expect(name).center()
}
fn click(stage: &mut Stage, name: &str) {
    let at = middle(stage, name);
    stage.cx.simulate_click(at, Modifiers::default());
}
/// Lets time pass and every reply come in.
fn rest(stage: &mut Stage, millis: u64) {
    stage
        .cx
        .executor()
        .advance_clock(Duration::from_millis(millis));
    for _ in 0..3 {
        stage.steer("Sent", Value::Null);
    }
}
fn large(finder: &Finder) -> Option<&'static str> {
    Some(match &finder.large.as_ref()?.stage {
        gallery::Stage::Waiting => "waiting",
        gallery::Stage::Image(_) => "image",
        gallery::Stage::Text { .. } => "text",
        gallery::Stage::Plain { .. } => "plain",
    })
}

#[gpui::test]
fn the_place_and_the_look_are_saved_once_they_rest(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    rest(&mut stage, 1_000);
    let before = stage.steer("Desk", Value::Null);
    assert_eq!(before["place"]["location"]["bucket"], "photo");
    assert_eq!(before["look"]["view"], "list");
    // Passing many views saves only the one that stays.
    stage.key("secondary-1 secondary-3 secondary-4");
    assert_eq!(stage.steer("Desk", Value::Null), before, "not yet");
    rest(&mut stage, 1_000);
    assert_eq!(stage.steer("Desk", Value::Null)["look"]["view"], "gallery");
}

#[gpui::test]
fn a_desk_with_values_nobody_knows_opens_as_if_for_the_first_time(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    stage.steer(
        "DeskSave",
        json!({"place":{"_tag":"Moon"},"look":{"view":"cards"}}),
    );
    let recall = stage.read(|finder| finder.client.desk_recall());
    assert!(common::wait(recall).is_err());
    stage.key("secondary-1");
    stage.finder.update(stage.cx, Finder::restart);
    stage.until("a new start", |finder| {
        finder.pane().listing.row(0).is_some() && !finder.dead
    });
    assert_eq!(
        stage.read(|finder| finder.style.view),
        ViewMode::Icon,
        "a restarted helper changes nothing on the screen"
    );
}

#[gpui::test]
fn groups_have_headers_in_every_view_and_no_offset(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    let count = stage.read(|finder| finder.pane().listing.count());
    group(&mut stage, GroupField::Kind);
    let all = stage.read(label);
    assert_eq!(all[..3], ["Folders", "Images", "Movies"]);
    assert_eq!(stage.read(|finder| finder.pane().listing.count()), count);
    for key in ["secondary-1", "secondary-2", "secondary-4", "secondary-3"] {
        view(&mut stage, key);
        stage.until("rows", |finder| finder.pane().listing.row(3).is_some());
        let at = stage.read(Finder::active);
        let head: Vec<_> = all[..3]
            .iter()
            .map(|label| format!("head-{at}-{label}"))
            .collect();
        for (name, seen) in head.iter().zip(stage.seen(&head)) {
            assert!(seen.is_some(), "{name} after {key}");
        }
    }
}

#[gpui::test]
fn the_next_day_changes_the_headers_and_moves_no_row(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    group(&mut stage, GroupField::Modified);
    // A new set of headers can arrive before the matching page has replaced the old visible rows.
    stage.until("the grouped rows", |finder| {
        finder.pane().listing.current(0).is_some()
    });
    let before = stage.read(label);
    assert!(before.contains(&"Yesterday".to_owned()), "{before:?}");
    let name = stage.name();
    stage.steer("Midnight", Value::Null);
    stage.until("other names", move |finder| {
        label(finder) != before && finder.pane().listing.current(0).is_some()
    });
    let after = stage.read(label);
    assert!(!after.contains(&"Today".to_owned()), "{after:?}");
    assert_eq!(stage.name(), name);
}

#[gpui::test]
fn a_header_is_passed_over_by_arrows_and_is_empty_space_to_a_click(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    group(&mut stage, GroupField::Kind);
    stage.key("home down down");
    let first = stage.chosen().unwrap();
    assert!(first.ends_with(".jpg"), "{first} follows the header");
    let head = middle(&mut stage, "head-0-Images");
    stage.cx.simulate_click(head, Modifiers::default());
    assert!(stage.read(|finder| finder.selection.is_empty()));
    stage.key("home secondary-a");
    stage.until("all of it", |finder| {
        finder.selection.count() == finder.pane().listing.count() as u64
    });
}

#[gpui::test]
fn a_paused_folder_has_its_groups_and_loses_them_when_it_goes_on(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    stage.steer("Freeze", json!(true));
    stage.finder.update(stage.cx, |finder, cx| {
        finder.restyle(|style| style.group = GroupField::Name, cx);
        finder.go(Place::bucket(NAS, "huge"), cx);
    });
    stage.until(
        "the first rows",
        |finder| matches!(&finder.pane().meta, Some(meta) if meta.phase == ListingPhase::Loading),
    );
    let (text, _) = stage.read(Finder::status);
    assert!(text.contains("Groups appear"), "{text}");
    stage.steer("Freeze", json!(false));
    stage.until(
        "the pause",
        |finder| matches!(&finder.pane().meta, Some(meta) if meta.phase == ListingPhase::Paused),
    );
    assert_eq!(stage.read(label), ["L"]);
    stage.steer("Freeze", json!(true));
    let at = stage.read(Finder::active);
    stage
        .finder
        .update(stage.cx, |finder, cx| finder.more(at, cx));
    stage.until("no groups", |finder| finder.pane().span().is_empty());
    stage.steer("Freeze", json!(false));
    stage.until("everything", |finder| {
        matches!(&finder.pane().meta, Some(meta) if meta.complete && !meta.group.is_empty())
    });
}

#[gpui::test]
fn the_strip_of_a_huge_folder_holds_only_what_is_in_sight(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    view(&mut stage, "secondary-4");
    stage.go_huge();
    let cell = |at: usize| format!("row-0-{at}");
    let seen = stage.seen(&[cell(0), cell(1_000)]);
    assert!(seen[0].is_some() && seen[1].is_none());
    stage.key("end");
    stage.until("the last row", |finder| {
        finder.selection.at(&finder.pane().listing) == Some(99_999)
    });
    let seen = stage.seen(&[cell(0), cell(99_999)]);
    assert!(seen[0].is_none() && seen[1].is_some());
    let held = stage.read(|finder| {
        let listing = &finder.pane().listing;
        (0..listing.count())
            .filter(|at| listing.row(*at).is_some())
            .count()
    });
    assert!(held < 10_000, "{held} rows are kept");
}

#[gpui::test]
fn the_gallery_reads_a_file_only_after_a_rest_and_lets_go_of_its_image(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    view(&mut stage, "secondary-4");
    assert!(stage.read(|finder| finder.large.is_none()), "nobody chose");
    click(&mut stage, "name-0-sunset.jpg");
    stage.until("the image", |finder| large(finder) == Some("image"));
    let image = stage.read(|finder| match &finder.large.as_ref().unwrap().stage {
        gallery::Stage::Image(image) => Arc::downgrade(image),
        _ => unreachable!(),
    });
    let part = stage.seen(&["large-image".into(), "large-caption".into()]);
    let (shown, caption) = (part[0].expect("image"), part[1].expect("caption"));
    assert!(shown.bottom() <= caption.top(), "{shown:?} {caption:?}");
    click(&mut stage, "name-0-notes.txt");
    stage.until("the text", |finder| large(finder) == Some("text"));
    // Both frames that GPUI keeps have to be drawn without it.
    stage.has("large-text");
    assert_eq!(image.strong_count(), 0, "only one image lives");

    // Holding an arrow asks about nothing on the way.
    let heard = |stage: &mut Stage| stage.steer("Heard", Value::Null).as_u64().unwrap();
    rest(&mut stage, 1_000);
    let before = heard(&mut stage);
    stage.key("left left left");
    let after = heard(&mut stage);
    assert_eq!(after, before, "no question before the rest");
    // Opened in an app, a movie needs all of itself. Here, it only gets a reason.
    click(&mut stage, "name-0-movie.mp4");
    stage.until("a reason", |finder| large(finder) == Some("plain"));
    assert!(stage.has("large-open") && stage.has("large-download"));
    assert_eq!(stage.steer("Done", Value::Null), json!([]));
    view(&mut stage, "secondary-2");
    assert!(stage.read(|finder| finder.large.is_none()));
}

#[gpui::test]
fn icons_come_in_three_sizes_and_keep_the_selected_row_in_sight(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    view(&mut stage, "secondary-1");
    stage.go_huge();
    stage.finder.update(stage.cx, |finder, cx| {
        finder.reach(50_000, false, cx);
    });
    stage.until("the row", |finder| {
        finder.pane().listing.row(50_000).is_some()
    });
    let mut across = Vec::new();
    for size in [IconSize::Large, IconSize::Medium, IconSize::Small] {
        stage.finder.update(stage.cx, |finder, cx| {
            finder.restyle(|style| style.icon_size = size, cx)
        });
        stage.cx.run_until_parked();
        assert!(stage.has("row-0-50000"), "{size:?}");
        across.push(stage.read(|finder| finder.pane().across));
    }
    assert!(across.is_sorted() && across[0] < across[2], "{across:?}");
}

#[gpui::test]
fn view_options_show_only_what_changes_the_view(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    let option = ["size-large", "item-info", "detail", "group-kind", "sort-up"];
    let option = option.map(str::to_owned);
    stage.key("secondary-j");
    for (key, own) in [
        ("secondary-1", [true, true, false, true, true]),
        ("secondary-2", [false, false, false, true, true]),
        ("secondary-3", [false, false, true, true, true]),
        ("secondary-4", [false, false, false, true, true]),
    ] {
        view(&mut stage, key);
        let seen: Vec<_> = stage.seen(&option).iter().map(Option::is_some).collect();
        assert_eq!(seen, own, "{key}");
    }
    stage.press("close-option");
    assert!(!stage.has("view-option"));
}

#[gpui::test]
fn the_toolbar_keeps_every_button_inside_a_narrow_window(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    let name = ["sidebar", "view-menu", "group-menu", "sort-menu", "jobs"].map(str::to_owned);
    for filter in [false, true] {
        for sidebar in [true, false] {
            stage.finder.update(stage.cx, |finder, cx| {
                finder.sidebar = sidebar;
                cx.notify();
            });
            stage.cx.simulate_resize(size(px(860.), px(560.)));
            let mut right = px(0.);
            for (name, seen) in name.iter().zip(stage.seen(&name)) {
                let seen = seen.expect(name);
                assert!(seen.left() >= right, "{name} begins after the one before");
                right = seen.right();
            }
            let last = if filter { "field-Filter" } else { "find" };
            let last = stage.seen(&[last.to_owned()])[0].expect(last);
            assert!(last.left() >= right && last.right() <= px(860.), "{last:?}");
        }
        stage
            .finder
            .update(stage.cx, |finder, _| finder.sidebar = true);
        stage.key("secondary-f");
    }
}

#[gpui::test]
fn searches_every_folder_below_by_the_start_of_the_name(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    view(&mut stage, "secondary-3");
    stage.key("secondary-f");
    stage.cx.simulate_input("2026/may");
    stage.until("no such name here", |finder| {
        finder.pane().listing.count() == 0
    });
    stage.press("scope-prefix");
    stage.until("what lies below", |finder| {
        finder.searching() && finder.pane().listing.row(1).is_some()
    });
    assert_eq!(stage.name(), ["IMG_0001.jpg", "IMG_0002.jpg"]);
    assert_eq!(
        stage.read(Finder::shape),
        ViewMode::List,
        "results have no columns"
    );
    assert_eq!(stage.steer("Live", Value::Null), 1, "one listing is open");
    stage.key("escape");
    stage.until("the folder again", |finder| {
        !finder.searching() && finder.pane().listing.count() == 12
    });
    assert_eq!(stage.read(|finder| finder.search.scope), Scope::Loaded);
    assert_eq!(stage.read(|finder| finder.style.view), ViewMode::Column);
}

/// Presses a row and moves to a place without letting go.
fn drag(stage: &mut Stage, from: &str, to: &str, held: Modifiers) -> Point<Pixels> {
    let (from, to) = (middle(stage, from), middle(stage, to));
    let none = Modifiers::default();
    stage.cx.simulate_mouse_down(from, MouseButton::Left, none);
    let near = from + point(px(8.), px(2.));
    stage.cx.simulate_mouse_move(near, MouseButton::Left, none);
    stage.cx.simulate_mouse_move(to, MouseButton::Left, held);
    stage.cx.run_until_parked();
    to
}

#[gpui::test]
fn dragging_says_what_will_happen_before_it_asks(cx: &mut TestAppContext) {
    use find3r_gpui::state::carry::Verb;
    let mut stage = Stage::photo(cx);
    let none = Modifiers::default();
    let aim = |stage: &mut Stage, copy: bool| {
        stage.read(|finder| {
            finder
                .aimed(copy)
                .map(|(to, verb)| (to.title().unwrap(), verb))
        })
    };
    let to = drag(&mut stage, "name-0-notes.txt", "name-0-2026", none);
    assert_eq!(aim(&mut stage, false), Some(("2026".into(), Verb::Move)));
    assert_eq!(aim(&mut stage, true), Some(("2026".into(), Verb::Copy)));
    assert!(
        stage.cx.debug_bounds("ghost").is_some(),
        "it follows the pointer"
    );
    // Escape lets go of it, and nothing happens.
    stage.key("escape");
    stage.cx.simulate_mouse_up(to, MouseButton::Left, none);
    assert!(stage.read(|finder| finder.sheet.is_none()));

    drag(&mut stage, "name-0-notes.txt", "bucket-backup", none);
    assert_eq!(aim(&mut stage, false), Some(("backup".into(), Verb::Copy)));
    stage.key("escape");
    // Its own folder takes nothing.
    let to = drag(&mut stage, "name-0-notes.txt", "step-1-photo", none);
    assert_eq!(aim(&mut stage, false), None);
    stage.cx.simulate_mouse_up(to, MouseButton::Left, none);
    assert!(stage.read(|finder| finder.sheet.is_none()));

    let to = drag(&mut stage, "name-0-notes.txt", "name-0-2026", none);
    stage.cx.simulate_mouse_up(to, MouseButton::Left, none);
    stage.until(
        "the question",
        |finder| matches!(&finder.sheet, Some(Sheet::Plan(plan)) if plan.ready.is_some()),
    );
}

#[gpui::test]
fn the_details_of_a_job_open_and_close(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    stage.pick("sun", "sunset.jpg");
    stage.key("secondary-c secondary-v");
    stage.begin();
    stage.key("secondary-alt-j secondary-alt-j");
    assert!(stage.read(|finder| finder.panel));
    let id = stage.read(|finder| finder.board.job()[0].job_id.clone());
    stage
        .finder
        .update(stage.cx, |finder, cx| finder.toggle_report(&id, cx));
    let own = id.clone();
    stage.until("the report", move |finder| {
        matches!(finder.report.get(&own), Some(Report::Ready(_)))
    });
    assert!(stage.has("report-2026/may/IMG_0001.jpg"));
    stage
        .finder
        .update(stage.cx, |finder, cx| finder.toggle_report(&id, cx));
    assert!(!stage.has("report-2026/may/IMG_0001.jpg"));
}

#[gpui::test]
fn sorting_from_a_menu_starts_in_the_natural_direction_of_the_field(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    for (field, order) in [
        (SortField::Size, SortOrder::Descending),
        (SortField::Modified, SortOrder::Descending),
        (SortField::Kind, SortOrder::Ascending),
        (SortField::Name, SortOrder::Ascending),
    ] {
        stage
            .finder
            .update(stage.cx, |finder, cx| finder.sort_by(field, cx));
        assert_eq!(stage.read(|finder| finder.style.order), order, "{field:?}");
    }
}

#[gpui::test]
fn a_narrow_window_keeps_room_for_the_rows_beside_both_panels(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    stage.key("secondary-i secondary-alt-j");
    let mut room = |wide: f32| {
        stage.cx.simulate_resize(size(px(wide), px(560.)));
        let name = ["row-0-0", "close-info", "close-job"].map(String::from);
        let part = stage.seen(&name);
        let [row, info, job] = [0, 1, 2].map(|at| part[at].expect("all three"));
        (row.size.width, info.top() == job.top())
    };
    let (row, beside) = room(860.);
    assert!(row >= px(300.) && !beside, "one above the other: {row:?}");
    let (row, beside) = room(1_300.);
    assert!(row >= px(300.) && beside, "side by side: {row:?}");
}

#[gpui::test]
fn a_smaller_window_keeps_the_selected_icon_of_the_strip_in_sight(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    view(&mut stage, "secondary-4");
    click(&mut stage, "name-0-sunset.jpg");
    for wide in [1_300., 860.] {
        stage.cx.simulate_resize(size(px(wide), px(560.)));
        let part = stage.seen(&["name-0-sunset.jpg".into(), "strip".into()]);
        let (icon, strip) = (part[0].expect("the icon"), part[1].expect("the strip"));
        assert!(icon.right() <= strip.right(), "{wide}: {icon:?} {strip:?}");
    }
}

/// What Quick Look or the gallery says about a file, if it shows only its icon.
fn why(finder: &Finder) -> Option<String> {
    if let Some(gallery::Stage::Plain { why, .. }) = finder.large.as_ref().map(|one| &one.stage) {
        return why.clone();
    }
    match &finder.look.as_ref()?.scene {
        Scene::Failed(why) => Some(why.clone()),
        _ => None,
    }
}

#[gpui::test]
fn a_file_that_changes_while_it_is_looked_at_is_described_again(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    stage.pick("notes", "notes.txt");
    let look = |stage: &mut Stage| {
        stage
            .finder
            .update(stage.cx, |finder, cx| finder.toggle_look(cx))
    };
    stage.steer("Race", json!({"count":1}));
    look(&mut stage);
    stage.until(
        "its text",
        |finder| matches!(&finder.look, Some(look) if matches!(look.scene, Scene::Text { .. })),
    );
    look(&mut stage);
    // One that never rests is given up, and the window says why.
    stage.steer("Race", json!({"count":5}));
    look(&mut stage);
    stage.until("a reason", |finder| why(finder).is_some());
    assert!(stage.read(why).unwrap().contains("changed"));
    assert_eq!(stage.steer("Race", json!({"count":0})), 3, "two attempts");
}

#[gpui::test]
fn the_gallery_does_not_load_a_file_that_grew_meanwhile(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    view(&mut stage, "secondary-4");
    stage.steer("Race", json!({"count":1,"size":900_000_000}));
    click(&mut stage, "name-0-sunset.jpg");
    stage.until("a reason", |finder| why(finder).is_some());
    let text = stage.read(why).unwrap();
    assert!(text.contains("only when you ask"), "{text}");
    // It changes twice while it is small enough.
    click(&mut stage, "name-0-notes.txt");
    stage.until("text", |finder| large(finder) == Some("text"));
    stage.steer("Race", json!({"count":5}));
    click(&mut stage, "name-0-install.command");
    click(&mut stage, "name-0-notes.txt");
    stage.until("a reason", |finder| why(finder).is_some());
    let text = stage.read(why).unwrap();
    assert!(text.contains("changed"), "{text}");
}

#[gpui::test]
fn quick_look_holds_one_decoded_image_and_lets_go_of_it(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    let none = Modifiers::default();
    // Whatever ends the look: Escape, another file, another folder, or opening the file in its app.
    for end in ["escape", "down", "go", "open"] {
        stage.go(Place::bucket(NAS, "photo"));
        click(&mut stage, "name-0-sunset.jpg");
        stage
            .finder
            .update(stage.cx, |finder, cx| finder.toggle_look(cx));
        stage.until(
            "the image",
            |finder| matches!(&finder.look, Some(look) if matches!(look.scene, Scene::Image(_))),
        );
        assert!(stage.has("look-image"));
        let image = stage.read(|finder| match &finder.look.as_ref().unwrap().scene {
            Scene::Image(image) => Arc::downgrade(image),
            _ => unreachable!(),
        });
        assert_eq!(image.upgrade().unwrap().frame_count(), 1);
        match end {
            "go" => stage.go(Place::bucket(NAS, "backup")),
            "open" => {
                stage.finder.update(stage.cx, |finder, cx| {
                    finder.outside.open = Box::new(|_, _| {});
                    finder.open_row(cx)
                });
                stage.until("it is open", |finder| finder.look.is_none());
            }
            key => stage.key(key),
        }
        // Both frames that GPUI keeps have to be drawn without it.
        stage.has("content");
        assert_eq!(image.strong_count(), 0, "after {end}");
        stage.key("escape");
        stage
            .cx
            .simulate_mouse_move(point(px(1.), px(1.)), None, none);
    }
}

#[gpui::test]
fn with_nothing_selected_an_arrow_enters_at_its_end(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    let name = stage.name();
    let (first, last) = (name.first().cloned(), name.last().cloned());
    let door = Some("photo".to_owned());
    let held = Modifiers::secondary_key();
    // Icons, list, columns and gallery. Beside a list there is nothing, and beside a column its parent.
    for (key, left, right) in [
        ("secondary-1", &last, &first),
        ("secondary-2", &None, &None),
        ("secondary-3", &door, &first),
        ("secondary-4", &last, &first),
    ] {
        for (arrow, end) in [
            ("down", &first),
            ("up", &last),
            ("right", right),
            ("left", left),
        ] {
            for before in ["empty space", "a row left out"] {
                stage.go(Place::bucket(NAS, "photo"));
                view(&mut stage, key);
                stage.finder.update(stage.cx, |finder, cx| {
                    finder.select(cx, |one, _| one.clear())
                });
                if before == "a row left out" {
                    // The keyboard stands on a row that is not selected any more, and nobody sees it there.
                    let at = stage.read(Finder::active);
                    let at = middle(&mut stage, &format!("name-{at}-movie.mp4"));
                    stage.cx.simulate_click(at, Modifiers::default());
                    stage.cx.simulate_click(at, held);
                    assert!(stage.read(|finder| finder.selection.is_empty()));
                }
                stage.key(arrow);
                rest(&mut stage, 200);
                assert_eq!(stage.chosen(), *end, "{key} {arrow} after {before}");
            }
        }
    }
}
