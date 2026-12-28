//! The whole window against the scripted service: real process, real frames, real keys.
mod common;
use common::stage::{NAS, Stage};
use find3r_gpui::{
    action,
    contract::{
        ConflictChoice, JobRequest, JobSource, JobState, ListingPhase, Location, PathRequest,
        Picked, Report, ReportState, Row, SortField, SortOrder, ViewMode,
    },
    finder::{Catalog, Finder},
    host::Host,
    state::{draft::Draft, listing::Row as _, place::Place, setting::Why},
    view::{form::Outcome, look::Scene, sheet::Sheet},
    window,
};
use gpui::{KeyUpEvent, Keystroke, TestAppContext, point, px, size};
use serde_json::{Value, json};
use std::{
    cell::RefCell,
    rc::Rc,
    time::{Duration, Instant},
};

#[gpui::test]
fn walks_in_and_out_of_folders_with_the_keyboard(cx: &mut TestAppContext) {
    let mut stage = Stage::open(cx);
    stage.key("end secondary-down");
    stage.until("the photo bucket", |finder| {
        finder.pane().listing.row(0).is_some()
            && finder.pane().listing.count() == 12
            && finder.title() == "photo"
    });
    assert_eq!(
        stage.name()[..4],
        [
            "2026",
            "โฟลเดอร์รูปภาพที่มีชื่อยาวมากจนล้นช่องแสดงผล",
            "9 nine.txt",
            "10 ten.txt"
        ]
    );
    stage.key("down secondary-down");
    stage.until("the folder", |finder| {
        finder.title() == "2026" && finder.pane().listing.row(1).is_some()
    });
    stage.key("secondary-up");
    stage.until("the folder just left, selected", |finder| {
        finder
            .selection
            .only()
            .is_some_and(|row| row.key() == "2026/")
    });
    stage.key("secondary-[");
    stage.until("back in the folder", |finder| finder.title() == "2026");
    stage.key("secondary-[ secondary-[");
    stage.until("the remote", |finder| finder.title() == "Home NAS");
    stage.key("secondary-]");
    stage.until("forward again", |finder| finder.title() == "photo");
}

#[gpui::test]
fn sorts_filters_and_types_ahead(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    stage.pick("sun", "sunset.jpg");
    stage
        .finder
        .update(stage.cx, |finder, cx| finder.sort(SortField::Size, cx));
    stage.until("largest first", |finder| {
        finder
            .pane()
            .meta
            .as_ref()
            .is_some_and(|meta| meta.sorted && meta.arrangement.field == SortField::Size)
            && finder
                .pane()
                .listing
                .row(2)
                .is_some_and(|row| row.size() == 2_147_483_648)
    });
    assert_eq!(
        stage.read(|finder| finder.style.order),
        SortOrder::Descending
    );
    assert_eq!(
        stage.chosen().as_deref(),
        Some("sunset.jpg"),
        "sorting keeps the selection"
    );

    stage.key("secondary-f");
    stage.cx.simulate_input("TXT");
    stage.until("only matching names", |finder| {
        finder.pane().listing.count() == 3
    });
    // A row the filter hides is not selected: a delete would take something unseen.
    stage.until("nothing selected", |finder| {
        finder.status().0 == "3 matches in 12 items"
    });
    stage.key("escape");
    stage.until("every row again", |finder| {
        finder.pane().listing.count() == 12
    });
}

#[gpui::test]
fn a_huge_folder_loads_in_windows_and_pauses(cx: &mut TestAppContext) {
    let mut stage = Stage::open(cx);
    // Loading waits, or on a busy machine it could be over before the test looks.
    stage.steer("Freeze", json!(true));
    stage.finder.update(stage.cx, |finder, cx| {
        finder.go(Place::bucket(NAS, "huge"), cx)
    });
    stage.until("the first rows, long before the last", |finder| {
        finder.pane().listing.row(0).is_some() && finder.pane().listing.count() < 100_000
    });
    stage.steer("Freeze", json!(false));
    stage.until("the pause", |finder| {
        finder
            .pane()
            .meta
            .as_ref()
            .is_some_and(|meta| meta.phase == ListingPhase::Paused)
    });
    assert_eq!(
        stage.read(|finder| finder.status()),
        (
            "The first 100,000 items. More exist.".into(),
            Some("Load More")
        )
    );
    stage.key("end");
    stage.until("the last row", |finder| {
        finder
            .selection
            .only()
            .is_some_and(|row| row.key() == "log-099999.log")
    });
    assert_eq!(
        stage.read(|finder| finder.pane().listing.row(50_000).cloned()),
        None::<Row>
    );

    stage.key("secondary-a");
    stage.until("a frozen selection", |finder| {
        finder.selection.count() == 100_000
    });
    assert!(
        stage
            .read(|finder| finder.status().0)
            .ends_with(", more exist")
    );

    stage
        .finder
        .update(stage.cx, |finder, cx| finder.more(0, cx));
    stage.until("the rest", |finder| {
        finder
            .pane()
            .meta
            .as_ref()
            .is_some_and(|meta| meta.complete)
            && finder.pane().listing.count() == 120_000
    });
    assert_eq!(
        stage.read(|finder| finder.selection.count()),
        0,
        "a new order drops it"
    );
}

#[gpui::test]
fn shift_selects_across_rows_never_held_here(cx: &mut TestAppContext) {
    let mut stage = Stage::open(cx);
    stage.go_huge();
    stage.key("down");
    stage
        .finder
        .update(stage.cx, |finder, cx| finder.reach(29_999, true, cx));
    stage.until("a frozen range", |finder| {
        finder.selection.count() == 30_000
    });
    stage.key("secondary-backspace");
    stage.until("a plan of exactly the range", |finder| {
        matches!(&finder.sheet, Some(Sheet::Plan(plan)) if plan.ready.as_ref().is_some_and(|plan| plan.count == 30_000))
    });
}

#[gpui::test]
fn delete_asks_with_the_count_and_escape_deletes_nothing(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    stage.pick("2026", "2026");
    let asked = |finder: &Finder| matches!(&finder.sheet, Some(Sheet::Plan(plan)) if plan.ready.as_ref().is_some_and(|plan| plan.count == 3));
    stage.key("secondary-backspace");
    stage.until("the question", asked);
    // The list's keys are off while a question is open.
    stage.key("secondary-backspace enter space");
    assert!(stage.read(asked));
    stage.key("escape");
    assert!(stage.read(|finder| finder.sheet.is_none()));
    assert_eq!(stage.read(|finder| finder.pane().listing.count()), 12);

    stage.key("secondary-backspace");
    stage.until("the question again", asked);
    stage
        .finder
        .update(stage.cx, |finder, cx| finder.confirm(cx));
    stage.until("the folder gone from the list", |finder| {
        finder.pane().listing.count() == 11
    });
    assert_eq!(stage.read(|finder| finder.selection.count()), 0);
}

#[gpui::test]
fn renames_in_place(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    stage.pick("notes", "notes.txt");
    stage.key("enter");
    assert!(stage.read(|finder| finder.rename.is_some()));
    stage.key("secondary-a");
    stage.cx.simulate_input("บันทึก.txt");
    stage.key("enter");
    stage.until("the new name", |finder| {
        (0..12).any(|index| {
            finder
                .pane()
                .listing
                .row(index)
                .is_some_and(|row| row.name() == "บันทึก.txt")
        })
    });
    assert!(!stage.name().contains(&"notes.txt".to_owned()));
}

#[gpui::test]
fn leaving_the_name_field_keeps_the_new_name_and_escape_does_not(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    stage.pick("notes", "notes.txt");
    stage.key("enter secondary-a");
    stage.cx.simulate_input("given up");
    stage.key("escape");
    assert!(stage.read(|finder| finder.rename.is_none() && finder.sheet.is_none()));

    // Nothing is asked of the helper for a name that did not change.
    stage.key("enter");
    stage.press("find");
    assert!(stage.read(|finder| finder.rename.is_none() && finder.sheet.is_none()));
    stage.key("escape");

    stage.key("enter secondary-a");
    stage.cx.simulate_input("kept.txt");
    // A click elsewhere, even one that shows another folder at once.
    let away = Place::bucket(NAS, "photo").folder("2026/");
    stage.go(away);
    stage.until("the job", |finder| {
        let job = finder.board.job().first();
        job.is_some_and(|job| job.state == JobState::Succeeded)
    });
    stage.go(Place::bucket(NAS, "photo"));
    let name = stage.name();
    assert!(name.contains(&"kept.txt".to_owned()), "{name:?}");
    assert!(!name.contains(&"notes.txt".to_owned()));
}

#[gpui::test]
fn the_toolbar_deletes_what_is_selected_and_hides_the_sidebar(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    stage.press("delete off");
    assert!(
        stage.read(|finder| finder.sheet.is_none()),
        "nothing is selected"
    );
    stage.pick("notes", "notes.txt");
    stage.press("delete");
    stage.until(
        "the question",
        |finder| matches!(&finder.sheet, Some(Sheet::Plan(plan)) if plan.ready.is_some()),
    );
    stage.key("escape");
    stage.press("sidebar");
    assert!(stage.read(|finder| !finder.sidebar));
    assert_eq!(stage.chosen().as_deref(), Some("notes.txt"));
    stage.key("secondary-alt-s");
    assert!(stage.read(|finder| finder.sidebar));
}

#[gpui::test]
fn copying_over_something_asks_and_waits_for_each_answer(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    stage.pick("sun", "sunset.jpg");
    stage.key("secondary-c secondary-v");
    stage.until("the conflict", |finder| {
        matches!(&finder.sheet, Some(Sheet::Plan(plan)) if plan.ready.as_ref().is_some_and(|plan| plan.conflict_count == 1))
    });
    stage
        .finder
        .update(stage.cx, |finder, cx| finder.confirm(cx));
    stage.until("a job that waits", |finder| {
        finder.board.waiting().is_some()
    });
    assert!(
        stage.read(|finder| finder.panel),
        "the panel opens by itself"
    );
    stage.finder.update(stage.cx, |finder, cx| {
        let job = finder.board.waiting().unwrap().clone();
        let question = job.conflict.unwrap().question_id;
        finder.resolve(
            &job.job_id,
            &question,
            find3r_gpui::contract::ConflictChoice::Skip,
            cx,
        );
    });
    stage.until("the end", |finder| {
        finder
            .board
            .job()
            .first()
            .is_some_and(|job| job.state == JobState::Succeeded)
    });
}

#[gpui::test]
fn moves_a_copied_item_into_another_folder(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    stage.pick("sun", "sunset.jpg");
    stage.key("secondary-c");
    stage.go(Place::bucket(NAS, "photo").folder("2026/may/"));
    stage.key("secondary-alt-v");
    stage.until(
        "a question, because a move removes the original",
        |finder| matches!(&finder.sheet, Some(Sheet::Plan(plan)) if plan.ready.is_some()),
    );
    stage
        .finder
        .update(stage.cx, |finder, cx| finder.confirm(cx));
    stage.until("the item here", |finder| finder.pane().listing.count() == 3);
    stage.go(Place::bucket(NAS, "photo"));
    assert!(!stage.name().contains(&"sunset.jpg".to_owned()));
}

#[gpui::test]
fn uploads_dropped_files_and_makes_a_folder(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    stage.finder.update(stage.cx, |finder, cx| {
        finder.upload(vec!["/Users/me/new picture.jpg".into()], cx)
    });
    stage.until("the uploaded file", |finder| {
        finder.pane().listing.count() == 13
    });
    stage.key("secondary-shift-n");
    stage.key("secondary-a");
    stage.cx.simulate_input("โฟลเดอร์ใหม่");
    stage.key("enter");
    stage.until("the new folder, selected", |finder| {
        finder.sheet.is_none()
            && finder
                .selection
                .only()
                .is_some_and(|row| row.name() == "โฟลเดอร์ใหม่")
    });
    stage.key("secondary-backspace");
    stage.until("the list has the keyboard back", |finder| {
        finder.sheet.is_some()
    });
}

#[gpui::test]
fn quick_look_follows_the_selection(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    stage.pick("notes", "notes.txt");
    // Type-ahead treats a space as part of a name until its pause is over.
    std::thread::sleep(Duration::from_millis(950));
    stage.key("space");
    stage.until("text", |finder| {
        matches!(finder.look.as_ref().map(|look| &look.scene), Some(Scene::Text { line, .. }) if line.len() > 5)
    });
    stage.key("down");
    stage.until("a picture", |finder| {
        matches!(
            finder.look.as_ref().map(|look| &look.scene),
            Some(Scene::Image(_))
        )
    });
    stage.key("escape");
    assert!(stage.read(|finder| finder.look.is_none() && finder.selection.count() == 1));

    stage.pick("install", "install.command");
    stage.key("secondary-down");
    assert!(stage.read(|finder| finder.look.is_none() && finder.note.is_some()));
}

#[gpui::test]
fn an_animated_picture_moves_until_quick_look_shows_something_else(cx: &mut TestAppContext) {
    let picture = |finder: &Finder| match finder.look.as_ref().map(|look| &look.scene) {
        Some(Scene::Image(image)) => Some(image.id),
        _ => None,
    };
    let mut stage = Stage::open(cx);
    stage.steer("Put", json!("wave.gif"));
    stage.go(Place::bucket(NAS, "photo"));
    stage.pick("wave", "wave.gif");
    stage.key("secondary-y");
    let mut last = None;
    for _ in 0..5 {
        stage.until("the next picture", |finder| {
            picture(finder).is_some_and(|id| Some(id) != last)
        });
        last = stage.read(picture);
    }
    stage.key("up");
    stage.until("the item before it", |finder| {
        finder.look.as_ref().is_some_and(|look| {
            look.row
                .as_ref()
                .is_some_and(|row| row.name() != "wave.gif")
                && !matches!(look.scene, Scene::Loading)
        })
    });
    let shown = stage.read(picture);
    stage.key("down");
    stage.until("the animation again", |finder| {
        picture(finder).is_some_and(|id| Some(id) != shown)
    });
    stage.key("escape");
    // Longer than a picture stays, by GPUI's clock and by the one of the thread that decodes.
    std::thread::sleep(Duration::from_millis(60));
    stage.cx.executor().advance_clock(Duration::from_secs(1));
    stage.cx.run_until_parked();
    assert!(stage.read(|finder| finder.look.is_none()));
}

#[gpui::test]
fn a_dead_helper_is_announced_and_restart_brings_the_place_back(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    stage.finder.update(stage.cx, |finder, cx| {
        finder.create_folder("crash".into(), cx)
    });
    stage.until("the banner", |finder| finder.dead);
    assert_eq!(
        stage.read(|finder| finder.pane().listing.count()),
        12,
        "rows stay readable"
    );
    stage
        .finder
        .update(stage.cx, |finder, cx| finder.restart(cx));
    stage.until("the same place, alive", |finder| {
        !finder.dead
            && finder.title() == "photo"
            && finder.pane().listing.row(0).is_some()
            && finder.pane().meta.is_some()
    });
}

/// Types into the open form.
fn fill(stage: &mut Stage, value: &[(&str, &str)]) {
    let finder = stage.finder.clone();
    stage.cx.update(|window, cx| {
        finder.update(cx, |finder, cx| {
            let form = finder.form.as_ref().unwrap();
            for (name, value) in value {
                let field = match *name {
                    "name" => &form.name,
                    "endpoint" => &form.endpoint,
                    "region" => &form.region,
                    "bucket" => &form.bucket,
                    "access" => &form.access,
                    _ => &form.secret,
                };
                field.update(cx, |field, cx| {
                    field.set_value(value.to_string(), window, cx)
                });
            }
        })
    });
}
fn typed(stage: &mut Stage) -> Option<Draft> {
    let finder = stage.finder.clone();
    finder.read_with(stage.cx, |finder, cx| {
        finder.form.as_ref().map(|form| form.draft(cx))
    })
}
fn refused(finder: &Finder) -> Option<(&str, bool)> {
    match &finder.form.as_ref()?.outcome {
        Outcome::Refused { why, anyway } => Some((why, anyway.is_some())),
        Outcome::Editing | Outcome::Waiting(_) => None,
    }
}

#[gpui::test]
fn a_remote_is_saved_once_the_provider_agrees_and_a_refusal_costs_nothing(cx: &mut TestAppContext) {
    let mut stage = Stage::open(cx);
    stage.cx.dispatch_action(action::NewRemote);
    stage.press("save");
    assert!(
        stage.read(|finder| refused(finder).is_some_and(|(_, anyway)| !anyway)),
        "a form without a key is refused here"
    );
    assert!(!stage.has("anyway"));

    let key = [("access", " AK "), ("secret", "SK\n")];
    fill(&mut stage, &[("name", "refuse")]);
    fill(&mut stage, &key);
    stage.press("save");
    stage.until("the refusal", |finder| {
        refused(finder).is_some_and(|(_, anyway)| anyway)
    });
    assert_eq!(
        stage.read(|finder| refused(finder).map(|(why, _)| why.to_owned())),
        Some("Amazon S3 did not accept this key. Copy both parts again.".into())
    );
    let kept = typed(&mut stage).unwrap();
    assert!(!kept.secret.is_empty(), "it need not be pasted again");

    assert!(stage.has("anyway"));
    let endpoint = kept.endpoint;
    fill(&mut stage, &[("endpoint", "https://other.example")]);
    assert!(!stage.has("anyway"), "nobody was asked about that");
    fill(&mut stage, &[("endpoint", &endpoint)]);
    stage.press("anyway");
    stage.until("the new remote", |finder| {
        finder.form.is_none() && finder.remote.iter().any(|remote| remote.name() == "refuse")
    });
    stage.key("secondary-f");
    assert!(
        stage.read(|finder| finder.filtering),
        "the window has the keyboard back"
    );
}

#[gpui::test]
fn an_address_is_understood_as_it_was_pasted(cx: &mut TestAppContext) {
    let mut stage = Stage::open(cx);
    stage.cx.dispatch_action(action::NewRemote);
    let finder = stage.finder.clone();
    stage.cx.update(|window, cx| {
        finder.update(cx, |finder, cx| {
            finder.form.as_mut().unwrap().choose(1, window, cx)
        })
    });
    let account = "0123456789abcdef0123456789abcdef";
    let host = format!("https://{account}.r2.cloudflarestorage.com");
    fill(&mut stage, &[("endpoint", &format!("{host}/photo"))]);
    stage.press("save");
    let read = typed(&mut stage).unwrap();
    assert_eq!(
        (read.endpoint, read.bucket, read.name),
        (host, "photo".into(), "Cloudflare R2".into()),
        "and shown, so that it can be corrected"
    );
}

#[gpui::test]
fn closing_the_form_takes_the_question_back(cx: &mut TestAppContext) {
    let mut stage = Stage::open(cx);
    stage.cx.dispatch_action(action::NewRemote);
    fill(
        &mut stage,
        &[("name", "wait"), ("access", "AK"), ("secret", "SK")],
    );
    stage.press("save");
    assert!(stage.has("save off") && !stage.has("save"));
    stage.press("cancel");
    assert!(stage.read(|finder| finder.form.is_none()));
    let end = Instant::now() + Duration::from_secs(10);
    while stage.steer("Interrupted", Value::Null) != 1 {
        assert!(Instant::now() < end, "the helper is told");
    }
    stage.cx.dispatch_action(action::NewRemote);
    stage.press("save");
    assert!(
        stage.read(|finder| refused(finder).is_some()),
        "the next form is not the one that waits"
    );
}

#[gpui::test]
fn the_form_can_be_sent_from_the_smallest_window(cx: &mut TestAppContext) {
    let mut stage = Stage::open(cx);
    let small = window::smallest(Host::OWN);
    stage.cx.simulate_resize(small);
    stage.cx.dispatch_action(action::NewRemote);
    stage.finder.update(stage.cx, |finder, cx| {
        finder.form.as_mut().unwrap().advanced = true;
        cx.notify();
    });
    let name = ["save", "cancel"].map(str::to_owned);
    for (name, seen) in name.iter().zip(stage.seen(&name)) {
        let bottom = seen.unwrap().bottom();
        assert!(bottom <= small.height, "{name} ends at {bottom:?}");
    }
}

#[gpui::test]
fn a_key_for_certain_buckets_leads_to_their_names(cx: &mut TestAppContext) {
    let mut stage = Stage::open(cx);
    stage.steer("Deny", Value::Null);
    stage.cx.dispatch_action(action::NewRemote);
    fill(
        &mut stage,
        &[("name", "Office"), ("access", "AK"), ("secret", "SK")],
    );
    stage.press("save");
    stage.until("its buckets are refused", |finder| {
        (finder.catalog.values()).any(|one| matches!(one, Catalog::Denied))
    });
    stage.press("name-bucket-Office");
    assert_eq!(typed(&mut stage).unwrap().name, "Office");
}

#[gpui::test]
fn a_preset_is_ready_to_use_and_its_address_follows_the_region(cx: &mut TestAppContext) {
    let stage = Stage::open(cx);
    stage.cx.dispatch_action(action::NewRemote);
    let finder = stage.finder.clone();
    let mut act = |choose: Option<usize>, field: &[(&str, &str)]| {
        stage.cx.update(|window, cx| {
            finder.update(cx, |finder, cx| {
                let form = finder.form.as_mut().unwrap();
                if let Some(at) = choose {
                    form.choose(at, window, cx);
                }
                for (name, value) in field {
                    let input = match *name {
                        "name" => &form.name,
                        "endpoint" => &form.endpoint,
                        "region" => &form.region,
                        "access" => &form.access,
                        _ => &form.secret,
                    };
                    input.update(cx, |input, cx| {
                        input.set_value(value.to_string(), window, cx)
                    });
                }
            })
        });
        stage.cx.run_until_parked();
        let draft = finder.read_with(stage.cx, |finder, cx| {
            finder.form.as_ref().unwrap().draft(cx)
        });
        (draft.endpoint, draft.region)
    };
    let own = [("name", "Photos"), ("access", "AK"), ("secret", "SK")];
    let wanted = |endpoint: &str, region: &str| (endpoint.to_owned(), region.to_owned());
    assert_eq!(
        act(None, &own),
        wanted("https://s3.us-east-1.amazonaws.com", "us-east-1")
    );
    assert_eq!(
        act(None, &[("region", "eu-west-1")]),
        wanted("https://s3.eu-west-1.amazonaws.com", "eu-west-1")
    );
    assert_eq!(
        act(Some(2), &[]),
        (String::new(), "us-west-004".into()),
        "only the user knows the address"
    );
    assert_eq!(
        act(None, &[("endpoint", "https://s3.example.com")]),
        wanted("https://s3.example.com", "us-west-004")
    );
    assert_eq!(
        act(Some(3), &[("region", "eu-west-1")]),
        wanted("https://s3.example.com", "eu-west-1"),
        "a typed address stays"
    );
}

#[gpui::test]
fn icons_move_by_line_and_long_names_are_drawn(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    stage.cx.simulate_resize(size(px(900.), px(640.)));
    stage.key("secondary-1");
    stage.cx.run_until_parked();
    let across = stage.read(|finder| finder.pane().across);
    assert!(stage.read(|finder| finder.style.view == ViewMode::Icon) && across > 2);
    stage.key("home right down");
    let at = stage.read(|finder| finder.selection.at(&finder.pane().listing));
    assert_eq!(at, Some(1 + across));
    stage.key("secondary-i secondary-2");
    stage.until("its facts", |finder| {
        matches!(finder.detail, Some(find3r_gpui::finder::Detail::Ready(_)))
    });
}

/// Copies one file of the photo bucket onto itself, which always asks.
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
fn every_conflict_means_those_of_the_job_it_was_ticked_for(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    let older = stage.job(copy_onto_itself("sunset.jpg"));
    let newer = stage.job(copy_onto_itself("notes.txt"));
    let question = |stage: &mut Stage, id: &str| {
        let id = id.to_owned();
        stage.read(move |finder| {
            let job = finder.board.job().iter().find(|job| job.job_id == id);
            job.unwrap().conflict.clone().unwrap().question_id
        })
    };
    let (first, second) = (question(&mut stage, &older), question(&mut stage, &newer));
    // Newest first: card 0 is `newer`, card 1 is `older`.
    stage.press("every-0");
    assert!(stage.read(|finder| finder.board.every(&newer) && !finder.board.every(&older)));
    stage.press("Replace-1");
    stage.until("the older job's end", |finder| finder.board.active() == 1);
    assert_eq!(
        stage.steer("Answers", Value::Null),
        json!([{"jobId":older,"resolution":{"questionId":first,"choice":"replace","everyItem":false}}])
    );
    assert!(
        stage.read(|finder| finder.board.every(&newer)),
        "its own tick stays"
    );
    stage.press("Skip-0");
    stage.until("no more jobs", |finder| finder.board.active() == 0);
    assert_eq!(
        stage.steer("Answers", Value::Null)[1],
        json!({"jobId":newer,"resolution":{"questionId":second,"choice":"skip","everyItem":true}})
    );
}

#[gpui::test]
fn a_download_asks_again_when_the_local_file_changed(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    // On a busy Mac the download would otherwise end before it is asked anything.
    stage.steer("Freeze", json!(true));
    // The file has the same size and time again, so only the id says that it was replaced.
    let question = |id: &str| {
        json!({"questionId":id,"item":0,"name":"sunset.jpg","sourceSize":812,"targetSize":10,
            "targetModified":{"epoch":1,"label":"27 Dec 2026 at 10:00"}})
    };
    stage.finder.update(stage.cx, |finder, cx| {
        let JobRequest::Copy { source, .. } = copy_onto_itself("sunset.jpg") else {
            unreachable!()
        };
        finder.plan_path(
            PathRequest::DownloadPath {
                source,
                directory: "/Users/me/Downloads".into(),
            },
            cx,
        )
    });
    stage.until("the download", |finder| finder.board.active() == 1);
    let id = stage.read(|finder| finder.board.job()[0].job_id.clone());
    stage.steer("Question", json!({"jobId":id,"conflict":question("first")}));
    stage.steer("Freeze", json!(false));
    stage.asking(&id);
    stage.steer("Freeze", json!(true));
    stage.steer("Stall", json!("JobResolve"));
    stage.press("every-0");
    stage.press("Replace-0");
    // A second press on the same question, before its reply.
    stage.finder.update(stage.cx, |finder, cx| {
        finder.resolve(&id, "first", ConflictChoice::Replace, cx)
    });
    assert_eq!(
        stage.steer("Answers", Value::Null).as_array().map(Vec::len),
        Some(1),
        "one question takes one answer"
    );
    stage
        .finder
        .update(stage.cx, |finder, _| finder.panel = false);
    // The file changed once more, so the job asks about the same item again.
    stage.steer(
        "Question",
        json!({"jobId":id,"conflict":question("second")}),
    );
    stage.steer("Freeze", json!(false));
    stage.steer("Flush", Value::Null);
    stage.until("the second question", |finder| {
        finder.board.waiting().is_some_and(|job| {
            job.conflict
                .as_ref()
                .is_some_and(|asked| asked.question_id == "second")
        })
    });
    assert!(stage.read(|finder| finder.panel), "shown again");
    assert!(
        !stage.read(|finder| finder.board.every(&id)),
        "the tick was for the first question"
    );
    stage.finder.update(stage.cx, |finder, cx| {
        finder.resolve(&id, "first", ConflictChoice::Replace, cx)
    });
    stage.press("Skip-0");
    assert_eq!(
        stage.steer("Answers", Value::Null)[1],
        json!({"jobId":id,"resolution":{"questionId":"second","choice":"skip","everyItem":false}})
    );
}

#[gpui::test]
fn select_all_takes_the_rows_listed_here_and_none_the_helper_read_since(cx: &mut TestAppContext) {
    let mut stage = Stage::open(cx);
    stage.go_huge();
    // News of the later pages has not come yet. They do not change the revision.
    let heard = |stage: &mut Stage, count: usize| {
        stage.finder.update(stage.cx, |finder, _| {
            let revision = finder.pane().listing.revision();
            assert!(finder.pane[0].listing.announce(revision, count));
        });
    };
    heard(&mut stage, 5_000);
    stage.steer("Stall", json!("SelectionFreeze"));
    stage.key("secondary-a");
    heard(&mut stage, 6_000);
    stage.steer("Flush", Value::Null);
    assert_eq!(stage.read(|finder| finder.selection.count()), 5_000);
    heard(&mut stage, 100_000);
    let lit = |finder: &Finder| {
        (0..finder.pane().listing.count())
            .filter_map(|index| Some((index, finder.pane().listing.current(index)?)))
            .filter(|(index, row)| {
                finder
                    .selection
                    .has(&finder.pane().listing, *index, row.key())
            })
            .map(|(index, _)| index)
            .max()
    };
    stage
        .finder
        .update(stage.cx, |finder, cx| finder.need(0, 4_990..5_010, cx));
    stage.until("rows on both sides of the end", |finder| {
        finder.pane().listing.current(4_999).is_some()
            && finder.pane().listing.current(5_000).is_some()
    });
    assert_eq!(stage.read(lit), Some(4_999));
    stage.key("secondary-backspace");
    stage.until("a plan of exactly those rows", |finder| {
        matches!(&finder.sheet, Some(Sheet::Plan(plan)) if plan.ready.as_ref().is_some_and(|plan| plan.count == 5_000))
    });
}

#[gpui::test]
fn a_late_select_all_never_lands_in_another_folder(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    stage.steer("Stall", json!("SelectionFreeze"));
    stage.key("secondary-a");
    stage.go(Place::bucket(NAS, "backup"));
    stage.steer("Flush", Value::Null);
    assert_eq!(stage.read(|finder| finder.selection.count()), 0);
    assert_eq!(stage.steer("Manifests", Value::Null), json!(0), "released");
}

#[gpui::test]
fn a_late_select_all_never_replaces_a_newer_choice(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    stage.steer("Stall", json!("SelectionFreeze"));
    stage.key("secondary-a home");
    stage.steer("Flush", Value::Null);
    assert_eq!(stage.chosen().as_deref(), Some("2026"));
    assert_eq!(stage.steer("Manifests", Value::Null), json!(0), "released");
}

#[gpui::test]
fn nothing_is_deleted_or_copied_before_the_selection_is_known(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    stage.key("home");
    stage.steer("Stall", json!("SelectionFreeze"));
    stage.key("secondary-a secondary-backspace secondary-c");
    assert!(
        stage.read(|finder| finder.sheet.is_none()
            && finder.clip.is_none()
            && finder.note.is_some())
    );
    stage.steer("Flush", Value::Null);
    assert_eq!(stage.read(|finder| finder.selection.count()), 12);
    stage.key("secondary-backspace");
    assert!(stage.read(|finder| finder.sheet.is_some()));
}

#[gpui::test]
fn a_late_search_never_moves_a_newer_choice(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    stage.steer("Stall", json!("ListingLocate"));
    stage.cx.simulate_input("sun");
    stage.key("home");
    stage.steer("Flush", Value::Null);
    assert_eq!(
        stage.chosen().as_deref(),
        Some("2026"),
        "in the same folder"
    );

    stage.steer("Stall", json!("ListingLocate"));
    std::thread::sleep(Duration::from_millis(950));
    stage.cx.simulate_input("9");
    stage.go(Place::bucket(NAS, "backup"));
    stage.steer("Flush", Value::Null);
    assert_eq!(
        stage.read(|finder| finder.selection.count()),
        0,
        "in another"
    );
}

#[gpui::test]
fn a_late_search_never_changes_what_a_question_is_about(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    stage.key("home");
    stage.steer("Stall", json!("ListingLocate"));
    stage.cx.simulate_input("sun");
    stage.key("secondary-backspace");
    stage.steer("Flush", Value::Null);
    assert!(stage.read(|finder| finder.sheet.is_some()));
    assert_eq!(stage.chosen().as_deref(), Some("2026"));
}

#[gpui::test]
fn a_refresh_with_as_many_but_other_rows_drops_what_is_gone(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    stage.pick("notes", "notes.txt");
    stage.steer("Drop", json!("notes.txt"));
    stage.steer("Put", json!("nova.txt"));
    let before = stage.read(|finder| finder.pane().listing.revision());
    stage
        .finder
        .update(stage.cx, |finder, cx| finder.reload(cx));
    stage.until("the new rows", |finder| {
        finder.pane().listing.revision() > before && finder.pane().listing.current(0).is_some()
    });
    stage.steer("Echo", Value::Null);
    assert_eq!(stage.read(|finder| finder.pane().listing.count()), 12);
    assert_eq!(stage.read(|finder| finder.selection.count()), 0);
    stage.key("secondary-backspace");
    assert!(stage.read(|finder| finder.sheet.is_none()));
    // The keyboard is not stuck on a row that is gone.
    stage.key("down");
    stage.until("the first row", |finder| finder.selection.count() == 1);
}

#[gpui::test]
fn nothing_is_deleted_until_a_new_order_proves_the_choice(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    stage.pick("sun", "sunset.jpg");
    let before = stage.read(|finder| finder.pane().listing.revision());
    stage.steer("Stall", json!("ListingCheck"));
    stage
        .finder
        .update(stage.cx, |finder, cx| finder.reload(cx));
    stage.until("the new order", |finder| {
        finder.pane().listing.revision() > before
    });
    stage.key("secondary-backspace");
    assert!(stage.read(|finder| finder.sheet.is_none() && finder.note.is_some()));
    stage.steer("Flush", Value::Null);
    stage.key("secondary-backspace");
    assert!(stage.read(|finder| finder.sheet.is_some()));
}

#[gpui::test]
fn a_new_order_first_heard_of_from_a_refused_page_drops_the_manifest(cx: &mut TestAppContext) {
    let mut stage = Stage::open(cx);
    stage.go_huge();
    stage.key("secondary-a");
    stage.until("everything", |finder| finder.selection.count() == 100_000);
    stage.steer("Stall", json!("ListingWatch"));
    let id = stage.read(|finder| finder.pane().meta.as_ref().unwrap().listing_id.clone());
    let arrangement = json!({"field":"name","order":"ascending","filter":"9"});
    stage.steer(
        "ListingArrange",
        json!({"listingId":id,"arrangement":arrangement}),
    );
    let before = stage.read(|finder| finder.pane().listing.revision());
    stage
        .finder
        .update(stage.cx, |finder, cx| finder.need(0, 50_000..50_010, cx));
    stage.until("the refusal", |finder| {
        finder.pane().listing.revision() > before
    });
    assert_eq!(stage.read(|finder| finder.selection.count()), 0);
    assert_eq!(stage.steer("Manifests", Value::Null), json!(0), "released");
}

#[gpui::test]
fn a_late_refresh_never_shows_one_folder_as_another(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    stage.steer("Stall", json!("ListingRefresh"));
    stage.steer("Stall", json!("ListingOpen"));
    stage.finder.update(stage.cx, |finder, cx| {
        finder.reload(cx);
        finder.go(Place::bucket(NAS, "backup"), cx);
    });
    stage.steer("Echo", Value::Null);
    stage.steer("Flush", Value::Null);
    stage.until("the folder's own rows", |finder| {
        finder.pane().listing.count() == 3
            && finder
                .pane()
                .listing
                .current(0)
                .is_some_and(|row| row.name() == "disk-0.zip")
    });
}

#[gpui::test]
fn a_long_folder_scrolls_to_the_row_the_keyboard_reaches(cx: &mut TestAppContext) {
    let mut stage = Stage::open(cx);
    stage.go_huge();
    for view in ["secondary-2", "secondary-1"] {
        stage.key(view);
        stage.key("end");
        stage.until("the last row, drawn", |finder| {
            finder.pane().listing.current(99_999).is_some() && finder.selection.count() == 1
        });
        let (top, offset, height) = stage.read(|finder| {
            let (offset, height) = finder.pane().view();
            (finder.layout(0).top(99_999), offset, height)
        });
        assert!(
            top >= offset && top + 24. <= offset + height,
            "{view}: {top} is not between {offset} and {height} further"
        );
        // Drawing the end again and again must not fetch the beginning.
        stage.key("home");
        stage.until("the first row", |finder| {
            finder.selection.at(&finder.pane().listing) == Some(0)
        });
        assert_eq!(stage.read(|finder| finder.pane().view().0), 0.);
        stage.key("pagedown");
        let at = stage.read(|finder| finder.selection.at(&finder.pane().listing));
        assert!(at > Some(8), "{view}: {at:?}");
    }
}

const CLOUD: &str = "1c9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d22";

#[gpui::test]
fn the_buckets_of_the_last_look_stay_when_the_provider_cannot_be_reached(cx: &mut TestAppContext) {
    let mut stage = Stage::open(cx);
    stage.steer("Recall", json!("seen-before"));
    stage
        .finder
        .update(stage.cx, |finder, cx| finder.go(Place::remote(CLOUD), cx));
    stage.until("the failure", |finder| finder.note.is_some());
    assert_eq!(stage.name(), ["seen-before"]);
    assert!(stage.read(|finder| finder.pane().fault.is_none()));
}

#[gpui::test]
fn the_buckets_of_the_last_look_show_after_the_failure_too(cx: &mut TestAppContext) {
    let mut stage = Stage::open(cx);
    stage.steer("Recall", json!("seen-before"));
    stage.steer("Stall", json!("BucketRecall"));
    stage
        .finder
        .update(stage.cx, |finder, cx| finder.go(Place::remote(CLOUD), cx));
    stage.until("the failure", |finder| finder.pane().fault.is_some());
    stage.steer("Flush", Value::Null);
    stage.until("the buckets", |finder| finder.pane().listing.count() == 1);
    assert_eq!(stage.name(), ["seen-before"]);
    assert!(stage.read(|finder| finder.note.is_some() && finder.pane().fault.is_none()));
}

#[gpui::test]
fn the_buckets_of_an_earlier_setting_are_not_shown(cx: &mut TestAppContext) {
    let mut stage = Stage::open(cx);
    stage.steer("Recall", json!("another-key"));
    stage.steer("Stall", json!("BucketRecall"));
    stage
        .finder
        .update(stage.cx, |finder, cx| finder.go(Place::remote(CLOUD), cx));
    stage.until("the failure", |finder| finder.pane().fault.is_some());
    stage.steer("Recall", Value::Null);
    stage.finder.update(stage.cx, |finder, cx| {
        finder.renew(CLOUD, cx);
    });
    stage.steer("Flush", Value::Null);
    stage.until("the failure again", |finder| finder.pane().fault.is_some());
    assert_eq!(stage.name(), Vec::<String>::new());
}

#[gpui::test]
fn buckets_on_screen_go_when_their_remote_is_saved(cx: &mut TestAppContext) {
    let mut stage = Stage::open(cx);
    stage.steer("Recall", json!("another-key"));
    stage
        .finder
        .update(stage.cx, |finder, cx| finder.go(Place::remote(CLOUD), cx));
    stage.until("the failure", |finder| finder.note.is_some());
    assert_eq!(stage.name(), ["another-key"]);
    stage.steer("Recall", Value::Null);
    stage.finder.update(stage.cx, |finder, cx| {
        finder.renew(CLOUD, cx);
    });
    stage.until("the failure again", |finder| finder.pane().fault.is_some());
    assert_eq!(stage.name(), Vec::<String>::new());
    assert_eq!(stage.read(|finder| finder.pane().listing.count()), 0);
}

#[gpui::test]
fn a_new_name_is_not_given_to_an_object_of_other_settings(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    stage.pick("notes", "notes.txt");
    stage.key("enter secondary-a");
    stage.cx.simulate_input("other.txt");
    stage.finder.update(stage.cx, |finder, cx| {
        let id = finder.place().unwrap().remote.clone();
        finder.renew(&id, cx);
        assert!(finder.rename.is_none() && finder.sheet.is_none());
    });
    stage.until("the folder", |finder| finder.pane().listing.count() == 12);
    stage.steer("Echo", Value::Null);
    let name = stage.name();
    assert!(name.contains(&"notes.txt".to_owned()) && !name.contains(&"other.txt".to_owned()));
}

#[gpui::test]
fn an_earlier_list_of_buckets_does_not_replace_a_later_one(cx: &mut TestAppContext) {
    let mut stage = Stage::open(cx);
    let id = stage
        .read(|finder| finder.catalog.keys().next().cloned())
        .unwrap();
    stage
        .finder
        .update(stage.cx, |finder, cx| finder.go(Place::remote(&id), cx));
    stage.until("the list", |finder| finder.pane().listing.count() == 3);
    stage.steer("Stall", json!("BucketList"));
    stage
        .finder
        .update(stage.cx, |finder, cx| finder.load_bucket(&id, cx));
    stage.steer("Empty", Value::Null);
    stage
        .finder
        .update(stage.cx, |finder, cx| finder.load_bucket(&id, cx));
    stage.steer("Swap", Value::Null);
    stage.steer("Flush", Value::Null);
    stage.until("the later list", |finder| {
        finder.pane().listing.count() == 1
    });
    stage.steer("Echo", Value::Null);
    assert_eq!(stage.name(), ["photo"]);
}

#[gpui::test]
fn an_open_folder_is_read_anew_when_its_remote_is_saved(cx: &mut TestAppContext) {
    let mut stage = Stage::open(cx);
    stage.go_huge();
    let old = stage.read(|finder| finder.pane().listing_id().map(str::to_owned));
    assert!(old.is_some());
    stage.finder.update(stage.cx, |finder, cx| {
        let id = finder.place().unwrap().remote.clone();
        finder.renew(&id, cx);
        assert_eq!(finder.pane().listing.count(), 0);
    });
    stage.until("another listing", |finder| {
        let now = finder.pane().listing_id();
        now.is_some() && now != old.as_deref() && finder.pane().listing.count() > 0
    });
}

#[gpui::test]
fn the_buckets_of_the_last_look_never_replace_newer_ones(cx: &mut TestAppContext) {
    let mut stage = Stage::open(cx);
    let id = stage
        .read(|finder| finder.catalog.keys().next().cloned())
        .unwrap();
    stage.steer("Recall", json!("seen-before"));
    stage.steer("Stall", json!("BucketRecall"));
    stage.finder.update(stage.cx, |finder, cx| {
        finder.catalog.clear();
        finder.go(Place::remote(&id), cx);
    });
    stage.until("the list", |finder| finder.pane().listing.count() == 3);
    stage.steer("Flush", Value::Null);
    assert_eq!(stage.name(), ["backup", "huge", "photo"]);
}

#[gpui::test]
fn asks_once_whether_to_look_for_new_versions_and_then_tells_of_one(cx: &mut TestAppContext) {
    let mut stage = Stage::open(cx);
    stage.cx.simulate_resize(window::smallest(Host::OWN));
    let undecided =
        json!({"enabled":true,"automatic":null,"state":null,"latest":null,"checked":null});
    let latest = json!({"state":"available","latest":"0.6.0"});
    stage.steer("Publish", json!({"update":undecided,"latest":latest}));
    let opened = Rc::new(RefCell::new(Vec::new()));
    let heard = opened.clone();
    stage.finder.update(stage.cx, |finder, cx| {
        finder.outside.link =
            Box::new(move |address, _| heard.borrow_mut().push(address.to_owned()));
        // Settings hear anew what is known.
        finder.open_setting(cx);
    });
    stage.until("what is known", |finder| {
        finder
            .setting
            .update
            .as_ref()
            .is_some_and(|update| update.automatic.is_none())
    });
    stage.press("done");
    assert!(stage.has("look-updates") && stage.has("no-updates"));
    stage.press("look-updates");
    // Agreeing looks at once, without anybody pressing another button.
    stage.until("a newer version", |finder| {
        let update = finder.setting.update.as_ref();
        update.is_some_and(|update| update.latest.as_deref() == Some("0.6.0"))
    });
    assert!(!stage.has("look-updates"));
    stage.press("download-page");
    assert_eq!(
        opened.take(),
        ["https://github.com/specialnormal/Find3r/releases/latest"]
    );
}

#[gpui::test]
fn tells_that_reports_are_sent_before_it_asks_anything(cx: &mut TestAppContext) {
    let mut stage = Stage::open(cx);
    stage.cx.simulate_resize(window::smallest(Host::OWN));
    stage.steer(
        "Publish",
        json!({"report":{"state":"on","notice":true},"update":{"enabled":true,"automatic":null,"state":null,"latest":null,"checked":null}}),
    );
    // A hidden notice is not a seen one.
    stage.finder.update(stage.cx, |finder, cx| {
        finder.sidebar = false;
        finder.open_setting(cx);
    });
    stage.until("the notice", |finder| {
        finder
            .setting
            .report
            .as_ref()
            .is_some_and(|report| report.notice)
            && finder
                .setting
                .update
                .as_ref()
                .is_some_and(|update| update.automatic.is_none())
    });
    // Nor is one behind a question.
    stage.finder.update(stage.cx, |finder, cx| {
        finder.sidebar = true;
        cx.notify();
    });
    stage.cx.run_until_parked();
    assert!(!stage.read(|finder| finder.setting.shown));
    stage.press("done");
    stage.cx.run_until_parked();
    assert!(stage.has("agree-reports") && stage.has("no-reports"));
    assert!(!stage.has("look-updates"));
    assert!(stage.read(|finder| finder.setting.shown));
    stage.press("no-reports");
    stage.until("no reports", |finder| {
        let report = finder.setting.report.as_ref();
        report.is_some_and(|report| report.state == ReportState::Off && !report.notice)
    });
    assert!(!stage.has("no-reports") && stage.has("look-updates"));
}

#[gpui::test]
fn a_notice_behind_a_form_is_not_a_seen_one(cx: &mut TestAppContext) {
    let mut stage = Stage::open(cx);
    stage.press("add-remote");
    stage.finder.update(stage.cx, |finder, cx| {
        finder.setting.report = Some(Report {
            state: ReportState::On,
            notice: true,
        });
        cx.notify();
    });
    stage.cx.run_until_parked();
    assert!(stage.has("agree-reports"));
    assert!(!stage.read(|finder| finder.setting.shown));
    stage.press("cancel");
    stage.cx.run_until_parked();
    assert!(stage.read(|finder| finder.setting.shown));
}

#[gpui::test]
fn a_long_message_pushes_nothing_out_of_the_smallest_window(cx: &mut TestAppContext) {
    let mut stage = Stage::open(cx);
    let smallest = window::smallest(Host::OWN);
    stage.cx.simulate_resize(smallest);
    stage.key("secondary-,");
    stage.until("what is kept", |finder| finder.setting.cache.is_some());
    for text in [
        "No.",
        "The disk is full.",
        &"The answer cannot be kept. ".repeat(40),
    ] {
        stage.finder.update(stage.cx, |finder, cx| {
            let text = Some(text.to_owned());
            finder.setting.update_fault = text.clone();
            finder.setting.report_fault = text.clone();
            finder.setting.cache_fault = text;
            cx.notify();
        });
        stage.cx.run_until_parked();
        let done = stage.seen(&["done".to_owned()])[0].expect("the button");
        assert!(
            done.top() >= px(0.) && done.bottom() <= smallest.height,
            "{done:?}"
        );
    }
    stage.press("done");
    assert!(stage.read(|finder| finder.sheet.is_none()));
}

#[gpui::test]
fn settings_look_for_a_newer_version_and_clear_the_cache(cx: &mut TestAppContext) {
    let mut stage = Stage::open(cx);
    stage.cx.simulate_resize(window::smallest(Host::OWN));
    stage.key("secondary-,");
    stage.until("what is kept", |finder| finder.setting.cache.is_some());
    // All of it fits the smallest window.
    let name = [
        "daily",
        "check-update",
        "send",
        "clear-cache",
        "setting-help",
        "done",
    ]
    .map(str::to_owned);
    let seen = stage.seen(&name);
    let height = window::smallest(Host::OWN).height;
    for (seen, name) in seen.iter().zip(&name) {
        let seen = seen.unwrap_or_else(|| panic!("{name} is not there"));
        assert!(
            seen.top() >= px(0.) && seen.bottom() <= height,
            "{name}: {seen:?}"
        );
    }
    assert_eq!(
        stage.read(|finder| finder.setting.cache_text()).as_deref(),
        Some("48 MB used")
    );
    stage.press("check-update");
    stage.until("an answer", |finder| finder.setting.update_text().is_some());
    assert_eq!(
        stage.read(|finder| finder.setting.update_text()).as_deref(),
        Some("You have the newest version for this computer.")
    );
    stage.press("clear-cache");
    stage.until("an empty cache", |finder| finder.setting.cleared);

    // Without a cache there is nothing to clear, and nothing claims otherwise.
    stage.key("escape");
    assert!(stage.read(|finder| finder.sheet.is_none()));
    stage.steer("Publish", json!({"kept":null}));
    stage.steer("Fault", json!({"tag":"UpdateRecall","count":1}));
    stage.key("secondary-,");
    stage.until("no cache", |finder| {
        finder
            .setting
            .cache
            .as_ref()
            .is_some_and(|cache| cache.size.is_none())
            && finder.setting.update_fault.is_some()
    });
    assert!(stage.has("clear-cache off") && !stage.has("clear-cache"));
}

#[gpui::test]
fn a_setting_turns_by_its_words_its_switch_and_the_keyboard(cx: &mut TestAppContext) {
    let mut stage = Stage::open(cx);
    stage.key("secondary-,");
    stage.until("the choice", |finder| finder.setting.report.is_some());
    let on = |finder: &Finder| {
        finder
            .setting
            .report
            .as_ref()
            .is_some_and(|report| report.state == ReportState::On)
    };
    let mut now = stage.read(on);
    let mut turned = |stage: &mut Stage, how: &str| {
        now = !now;
        stage.until(how, move |finder| on(finder) == now);
    };
    let line = stage.seen(&["send".to_owned()])[0].expect("the line");
    for (how, x) in [
        ("words", line.left() + px(8.)),
        ("switch", line.right() - px(8.)),
    ] {
        stage
            .cx
            .simulate_click(point(x, line.center().y), Default::default());
        turned(&mut stage, how);
    }
    // Tab comes to it in the end, whatever else it stops at.
    let mut found = false;
    for _ in 0..12 {
        stage.key("tab space");
        let keystroke = Keystroke::parse("space").unwrap();
        stage.cx.simulate_event(KeyUpEvent { keystroke });
        let next = stage.read(on);
        if next != now {
            found = true;
            break;
        }
    }
    assert!(found, "the keyboard does not reach it");
}

/// Notes every address the window opens.
fn links(stage: &mut Stage) -> Rc<RefCell<Vec<String>>> {
    let opened = Rc::new(RefCell::new(Vec::new()));
    let heard = opened.clone();
    stage.finder.update(stage.cx, |finder, _| {
        finder.outside.link =
            Box::new(move |address, _| heard.borrow_mut().push(address.to_owned()));
    });
    opened
}
const HELP: &str = "https://github.com/specialnormal/Find3r/blob/main/SUPPORT.md";

#[gpui::test]
fn a_helper_that_cannot_start_tells_the_user_what_to_do(cx: &mut TestAppContext) {
    let folder = std::path::PathBuf::from(env!("CARGO_TARGET_TMPDIR"));
    let smallest = window::smallest(Host::OWN);
    // It is needed most here, where Settings cannot open and no helper could say where it is.
    let helps = |stage: &mut Stage, main: &str| {
        stage.cx.simulate_resize(smallest);
        stage.cx.run_until_parked();
        let seen = stage.seen(&["get-help".to_owned(), main.to_owned()]);
        let [help, main] = [0, 1].map(|index| seen[index].expect("a button"));
        assert!(help.right() <= main.left() && main.right() <= smallest.width);
        let opened = links(stage);
        stage.press("get-help");
        stage.cx.dispatch_action(action::GetHelp);
        assert_eq!(opened.take(), [HELP, HELP]);
    };
    for (code, why) in [(71, Why::Locked), (72, Why::Key), (73, Why::Newer)] {
        let program = folder.join(format!("window-{code}"));
        let _ = std::fs::create_dir_all(&program);
        let program = program.join(format!("{code}.exit"));
        let _ = std::fs::remove_file(&program);
        common::helper_at(&program);
        let mut stage = Stage::over(program, cx);
        stage.until("the reason", move |finder| finder.dead && finder.why == why);
        assert_eq!(stage.has("newer-page"), why == Why::Newer);
        assert_eq!(stage.has("restart"), why != Why::Newer);
        let main = if why == Why::Newer {
            "newer-page"
        } else {
            "restart"
        };
        helps(&mut stage, main);
        stage.key("secondary-,");
        assert!(stage.read(|finder| finder.sheet.is_none()));
    }
    let mut stage = Stage::over("/nonexistent/find3r-service".into(), cx);
    stage.until("no helper", |finder| {
        finder.dead && finder.why == Why::Absent
    });
    helps(&mut stage, "restart");
}

#[gpui::test]
fn help_is_there_in_settings_and_over_any_sheet(cx: &mut TestAppContext) {
    let mut stage = Stage::open(cx);
    let opened = links(&mut stage);
    stage.key("secondary-,");
    stage.until("what is kept", |finder| finder.setting.cache.is_some());
    stage.press("setting-help");
    // The menu bar of a Mac stays in reach while a sheet is open.
    stage.cx.dispatch_action(action::GetHelp);
    assert_eq!(opened.take(), [HELP, HELP]);
    assert!(stage.read(|finder| finder.sheet.is_some()));
    // A copy that was built here is not for sale, whatever is recorded.
    assert!(!stage.has("setting-buy"));
    stage.cx.dispatch_action(action::Buy);
    assert!(opened.take().is_empty());
}

#[gpui::test]
fn a_download_asks_before_restart_and_later_keeps_the_verified_offer(cx: &mut TestAppContext) {
    use find3r_gpui::update::Phase;
    let mut stage = Stage::open(cx);
    stage.cx.simulate_resize(window::smallest(Host::OWN));
    stage.until("the report choice", |finder| {
        finder.setting.report.is_some()
    });
    let opened = Rc::new(RefCell::new(Vec::new()));
    let heard = opened.clone();
    let release = "https://github.com/specialnormal/Find3r/releases/tag/v1.2.3";
    let snapshot = |phase| common::stage::update("1.2.3", phase);
    stage.finder.update(stage.cx, |finder, cx| {
        finder.outside.link =
            Box::new(move |address, _| heard.borrow_mut().push(address.to_owned()));
        finder.receive_update(snapshot(Phase::Downloading(1200)), cx);
    });
    stage.cx.run_until_parked();
    stage.press("update");
    assert!(!stage.has("install-update") && !stage.has("restart-now"));
    stage.key("escape");
    stage.finder.update(stage.cx, |finder, cx| {
        finder.receive_update(snapshot(Phase::Ready), cx)
    });
    stage.cx.run_until_parked();
    assert!(stage.has("install-update") && stage.has("skip-version"));
    stage.press("release-notes");
    assert_eq!(opened.take(), [release]);
    stage.press("install-update");
    assert!(stage.has("restart-now"));
    stage.press("update-later");
    assert!(!stage.has("restart-now"));
    assert!(stage.has("update"));
    stage.press("update");
    assert!(stage.has("install-update"));
    stage.key("escape");
    assert!(!stage.has("install-update"));
    stage
        .finder
        .update(stage.cx, |finder, cx| finder.open_setting(cx));
    stage.cx.run_until_parked();
    assert!(stage.has("auto-download"));
    stage.press("done");
    assert!(!stage.has("install-update"));
}

#[gpui::test]
fn restart_stays_unavailable_while_a_transfer_needs_an_answer(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    let job = stage.job(copy_onto_itself("sunset.jpg"));
    stage.offer("1.2.3-edge.1 · aaaaaaa");
    stage
        .finder
        .update(stage.cx, |finder, cx| finder.show_update(cx));
    stage.press("install-update");
    assert!(stage.has("restart-now off"));
    stage.press("restart-now off");
    assert!(stage.read(|finder| !finder.desktop.preparing && !finder.dead));
    stage.press("update-later");
    stage.asking(&job);
    stage.press("Skip-0");
    stage.until("the job to finish", |finder| finder.board.active() == 0);
    stage.press("update");
    stage.press("install-update");
    assert!(stage.has("restart-now"));
}

#[gpui::test]
fn a_ready_offer_waits_for_settings_to_close_and_dismissal_lasts(cx: &mut TestAppContext) {
    let mut stage = Stage::open(cx);
    stage.until("the report choice", |finder| {
        finder.setting.report.is_some()
    });
    stage
        .finder
        .update(stage.cx, |finder, cx| finder.open_setting(cx));
    stage.offer("1.2.3");
    assert!(!stage.has("install-update"));
    stage.press("done");
    assert!(stage.has("install-update"));
    stage.key("escape");
    stage.offer("1.2.3");
    assert!(!stage.has("install-update"));
}
