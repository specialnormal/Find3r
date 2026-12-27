//! What is different on the other system. Each test plays both, wherever it runs.
mod common;
use common::stage::{NAS, Stage};
use find3r_gpui::{
    action,
    contract::ViewMode,
    finder::Finder,
    host::Host,
    state::{carry::Verb, place::Place},
    view::{caption, sheet::Sheet},
    window,
};
use gpui::{Action, Bounds, Modifiers, MouseButton, Pixels, Task, TestAppContext, point, px, size};
use std::{
    cell::{Cell, RefCell},
    path::PathBuf,
    rc::Rc,
};

const EACH: [Host; 3] = [Host::Mac, Host::Windows, Host::Linux];

/// What the chooser is asked for: files, folders.
fn asked(host: Host, command: impl Action, cx: &mut TestAppContext) -> Vec<(bool, bool)> {
    let stage = Stage::photo_on(host, cx);
    let asked = Rc::new(RefCell::new(Vec::new()));
    let heard = asked.clone();
    stage.finder.update(stage.cx, |finder, _| {
        finder.outside.choose = Box::new(move |option, _| {
            heard.borrow_mut().push((option.files, option.directories));
            Task::ready(None)
        });
    });
    stage.cx.dispatch_action(command);
    stage.cx.run_until_parked();
    asked.take()
}

/// A Windows dialog that may choose folders chooses nothing else, so asking for both would leave no way to a file.
#[gpui::test]
fn windows_is_asked_for_files_or_for_folders_and_never_for_both(cx: &mut TestAppContext) {
    let (file, folder, both) = ((true, false), (false, true), (true, true));
    assert_eq!(asked(Host::Windows, action::Upload, cx), [file]);
    assert_eq!(asked(Host::Windows, action::UploadFolder, cx), [folder]);
    assert_eq!(asked(Host::Linux, action::Upload, cx), [file]);
    assert_eq!(asked(Host::Linux, action::UploadFolder, cx), [folder]);
    assert_eq!(asked(Host::Mac, action::Upload, cx), [both]);
}

/// Everything in the bar at the top that a person can press.
fn control(host: Host, filtering: bool) -> Vec<&'static str> {
    let mut name = vec![
        "sidebar",
        "back",
        "forward off",
        "view-menu",
        "group-menu",
        "sort-menu",
        "new-folder",
        "upload",
        "download off",
        "delete off",
        "info",
        "jobs",
        if filtering { "field-Filter" } else { "find" },
    ];
    if host != Host::Mac {
        name.extend(["menu", "minimize", "maximize", "close-window"]);
    }
    name
}
fn seen(stage: &mut Stage, name: &[&str]) -> Vec<Bounds<Pixels>> {
    let list: Vec<_> = name.iter().map(|name| (*name).to_owned()).collect();
    let seen = stage.seen(&list).into_iter().zip(name);
    seen.map(|(seen, name)| seen.unwrap_or_else(|| panic!("{name} is not there")))
        .collect()
}
/// Each way the bar can be: with the sidebar or without, with the search field or without.
fn each_bar(host: Host, cx: &mut TestAppContext, look: impl Fn(&mut Stage, &[&'static str])) {
    for (sidebar, filtering) in [(true, false), (true, true), (false, false), (false, true)] {
        let mut stage = Stage::photo_on(host, cx);
        stage.cx.simulate_resize(window::smallest(host));
        stage.finder.update(stage.cx, |finder, cx| {
            (finder.sidebar, finder.filtering) = (sidebar, filtering);
            cx.notify();
        });
        stage.cx.run_until_parked();
        look(&mut stage, &control(host, filtering));
    }
}

/// Windows is told that the empty bar is its title bar, and a press there never comes back to the window. So every
/// button in it has to hide the bar from the pointer.
#[gpui::test]
fn only_the_empty_bar_moves_the_window(cx: &mut TestAppContext) {
    for host in EACH {
        each_bar(host, cx, |stage, control| {
            let moved = Rc::new(Cell::new(0));
            let count = moved.clone();
            stage.finder.update(stage.cx, |finder, cx| {
                finder.outside.drag = Rc::new(move |_| count.set(count.get() + 1));
                cx.notify();
            });
            stage.cx.run_until_parked();
            let press = |stage: &mut Stage, at| {
                let none = Modifiers::default();
                stage.cx.simulate_mouse_down(at, MouseButton::Left, none);
                // Let go elsewhere, so that nothing is clicked.
                let away = point(px(500.), px(300.));
                stage.cx.simulate_mouse_move(away, MouseButton::Left, none);
                stage.cx.simulate_mouse_up(away, MouseButton::Left, none);
            };
            let place = seen(stage, control);
            for (name, place) in control.iter().zip(&place) {
                press(stage, place.center());
                assert_eq!(moved.take(), 0, "{host:?} {name}");
            }
            let between = point(place[2].right() + px(6.), place[2].center().y);
            press(stage, between);
            assert_eq!(moved.take(), 1, "{host:?} beside Forward");
            press(stage, point(px(120.), px(20.)));
            let free = usize::from(stage.read(|finder| finder.sidebar));
            assert!(moved.take() >= free, "{host:?} above the sidebar");
        });
    }
}

/// The buttons stay above what covers the window, so a preview that reached them would lose its own corner.
#[gpui::test]
fn a_preview_leaves_the_buttons_of_the_window_free(cx: &mut TestAppContext) {
    let mut stage = Stage::photo_on(Host::Windows, cx);
    stage.cx.simulate_resize(window::smallest(Host::Windows));
    stage.key("down space");
    let place = seen(&mut stage, &["look", "close-window"]);
    assert!(place[0].top() >= place[1].bottom(), "{place:?}");
}

#[gpui::test]
fn nothing_in_the_bar_lies_on_something_else_in_the_smallest_window(cx: &mut TestAppContext) {
    for host in EACH {
        each_bar(host, cx, |stage, control| {
            let min = window::smallest(host);
            let check = |stage: &mut Stage, control: &[&str], right| {
                stage.cx.simulate_resize(size(right, min.height));
                let place = seen(stage, control);
                for (at, one) in place.iter().enumerate() {
                    assert!(
                        one.left() >= px(0.) && one.right() <= right,
                        "{}",
                        control[at]
                    );
                    for (other, name) in place.iter().zip(control).skip(at + 1) {
                        assert!(
                            !one.intersects(other),
                            "{host:?}: {} and {name} at {one:?} and {other:?}",
                            control[at]
                        );
                    }
                }
            };
            check(stage, control, min.width);
            let mut controls = control.to_vec();
            stage.offer("1.2.3-edge.1 · aaaaaaa");
            controls.push("update");
            // Where the bar switches to wider gaps with and without the offer.
            for width in [min.width, px(972.), px(1062.)] {
                check(stage, &controls, width);
            }
        });
    }
}

#[gpui::test]
fn windows_gets_its_own_buttons_in_the_corner_also_over_a_question(cx: &mut TestAppContext) {
    let name = ["minimize", "maximize", "close-window"];
    let mut mac = Stage::photo_on(Host::Mac, cx);
    for name in name.into_iter().chain(["menu"]) {
        assert!(!mac.has(name), "a Mac has its own {name}");
    }
    let mut stage = Stage::photo_on(Host::Windows, cx);
    stage.cx.simulate_resize(size(px(1_200.), px(700.)));
    stage.pick("notes", "notes.txt");
    stage.key("secondary-backspace");
    stage.until(
        "the question",
        |finder| matches!(&finder.sheet, Some(Sheet::Plan(plan)) if plan.ready.is_some()),
    );
    let place = seen(&mut stage, &name);
    assert_eq!(place[0].left(), px(1_200.) - caption::WIDTH);
    assert_eq!(place[0].right(), place[1].left());
    assert_eq!(place[1].right(), place[2].left());
    // A pointer thrown into the corner is on the last one.
    assert_eq!((place[2].top(), place[2].right()), (px(0.), px(1_200.)));
}

/// On Linux nobody but the window answers its buttons and its edges.
#[gpui::test]
fn linux_closes_by_its_own_button_and_asks_while_a_job_runs(cx: &mut TestAppContext) {
    let mut stage = Stage::photo_on(Host::Linux, cx);
    let edge = ["edge-top-left", "edge-right", "edge-bottom"];
    seen(&mut stage, &edge);
    let time = serde_json::json!({"epoch":0,"label":"today"});
    let job = serde_json::from_value(serde_json::json!({
        "jobId":"j","kind":"copy","state":"running","phase":"transfer","label":"plans","target":"photo/",
        "count":2,"doneCount":0,"skippedCount":0,"failedCount":0,"keptCount":0,"size":30,"doneSize":0,
        "current":null,"conflict":null,"action":["cancel"],"detail":null,"created":time,"updated":time
    }))
    .unwrap();
    stage
        .finder
        .update(stage.cx, |finder, _| finder.board.replace(vec![job]));
    stage.press("close-window");
    stage.until("whether to stop it", |finder| {
        matches!(finder.sheet, Some(Sheet::Quit { active: 1 }))
    });
}

/// Some desktops keep the title bar to themselves. The menu button stays, as nothing else holds it.
#[gpui::test]
fn linux_leaves_the_buttons_to_a_desktop_that_draws_them(cx: &mut TestAppContext) {
    let mut stage = Stage::photo_on(Host::Linux, cx);
    stage.finder.update(stage.cx, |finder, cx| {
        finder.outside.framed = Box::new(|_| true);
        cx.notify();
    });
    stage.cx.run_until_parked();
    for name in ["minimize", "maximize", "close-window", "edge-top"] {
        assert!(!stage.has(name), "{name}");
    }
    seen(&mut stage, &["menu"]);
}

#[gpui::test]
fn the_menu_button_has_every_command_of_the_menu_bar(cx: &mut TestAppContext) {
    let mut stage = Stage::photo_on(Host::Windows, cx);
    stage.press("menu");
    // File, Edit, View, and in it the third way to show a folder.
    stage.key("down down down right down down enter");
    stage.until("the columns", |finder| {
        finder.style.view == ViewMode::Column
    });
    // The button moves over when the sidebar goes.
    stage.press("sidebar");
    stage.cx.run_until_parked();
    stage.press("menu");
    stage.key("down down down right enter");
    stage.until("the icons", |finder| finder.style.view == ViewMode::Icon);
}

#[gpui::test]
fn the_upload_button_of_windows_offers_files_and_folders(cx: &mut TestAppContext) {
    let mut stage = Stage::photo_on(Host::Windows, cx);
    let asked = Rc::new(RefCell::new(Vec::new()));
    let heard = asked.clone();
    stage.finder.update(stage.cx, |finder, _| {
        finder.outside.choose = Box::new(move |option, _| {
            heard.borrow_mut().push(option.directories);
            Task::ready(None)
        });
    });
    for way in ["down enter", "down down enter"] {
        stage.press("upload");
        stage.key(way);
        stage.cx.run_until_parked();
    }
    stage.key("secondary-u secondary-shift-u");
    assert_eq!(asked.take(), [false, true, false, true]);
}

#[gpui::test]
fn windows_has_the_keys_of_its_own_file_manager(cx: &mut TestAppContext) {
    let mut stage = Stage::photo_on(Host::Windows, cx);
    let title = |name: &'static str| move |finder: &Finder| finder.title() == name;
    stage.go(Place::bucket(NAS, "photo").folder("2026/"));
    stage.key("alt-up");
    stage.until("the folder around it", title("photo"));
    stage.key("alt-left");
    stage.until("back", title("2026"));
    stage.key("alt-right");
    stage.until("forward", title("photo"));

    stage.pick("notes", "notes.txt");
    stage.key("f2");
    assert!(stage.read(|finder| finder.rename.is_some()));
    // A key for the field, not for the file.
    stage.key("delete");
    assert!(stage.read(|finder| finder.sheet.is_none()));
    stage.key("escape");
    stage.key("delete");
    stage.until(
        "the question",
        |finder| matches!(&finder.sheet, Some(Sheet::Plan(plan)) if plan.ready.is_some()),
    );
    stage.key("escape");
    stage.steer("Done", serde_json::Value::Null);
    stage.key("f5");
    let done = stage.steer("Done", serde_json::Value::Null).to_string();
    assert!(done.contains("reload"), "{done}");
}

#[gpui::test]
fn the_key_that_copies_dragged_rows_is_the_one_people_know(cx: &mut TestAppContext) {
    let (alt, control) = (Modifiers::alt(), Modifiers::control());
    for (host, moving, copying) in [
        (Host::Mac, control, alt),
        (Host::Windows, alt, control),
        (Host::Linux, alt, control),
    ] {
        for (held, verb) in [(moving, Verb::Move), (copying, Verb::Copy)] {
            let mut stage = Stage::photo_on(host, cx);
            let place = seen(&mut stage, &["name-0-notes.txt", "name-0-2026"]);
            let (from, to) = (place[0].center(), place[1].center());
            let none = Modifiers::default();
            stage.cx.simulate_mouse_down(from, MouseButton::Left, none);
            let near = from + point(px(9.), px(3.));
            stage.cx.simulate_mouse_move(near, MouseButton::Left, none);
            stage.cx.simulate_mouse_move(to, MouseButton::Left, held);
            let there = to + point(px(1.), px(0.));
            stage.cx.simulate_mouse_move(there, MouseButton::Left, held);
            stage.cx.simulate_mouse_up(to, MouseButton::Left, held);
            // A move asks first. A copy starts by itself and is soon a job.
            let kind = |finder: &Finder| match &finder.sheet {
                Some(Sheet::Plan(plan)) => Some(plan.kind),
                _ => finder.board.job().first().map(|job| job.kind),
            };
            stage.until("a plan or its job", |finder| kind(finder).is_some());
            let kind = stage.read(kind).unwrap();
            assert_eq!(
                format!("{kind:?}"),
                format!("{verb:?}"),
                "{host:?} {held:?}"
            );
        }
    }
}

/// The window shows what the helper calls an upload. The scripted one must know a name in either system's path, or
/// every other test of an upload is about something no person sees.
#[gpui::test]
fn an_upload_is_called_by_its_name_and_not_by_its_path(cx: &mut TestAppContext) {
    for path in [
        "/Users/me/สวัสดี note.txt",
        r"C:\Users\RUNNER~1\me\สวัสดี note.txt",
        r"\\nas\me\สวัสดี note.txt",
    ] {
        let mut stage = Stage::photo_on(Host::Windows, cx);
        let count = stage.read(|finder| finder.pane().listing.count());
        stage
            .finder
            .update(stage.cx, |finder, cx| finder.upload(vec![path.into()], cx));
        stage.until("the uploaded file", |finder| {
            finder.pane().listing.count() == count + 1
        });
        let label = stage.read(|finder| finder.board.job()[0].label.clone());
        assert_eq!(label, "สวัสดี note.txt", "{path}");
        assert!(stage.name().contains(&label), "{path}");
    }
}

/// The scripted helper writes every path with `/`, also on Windows.
#[gpui::test]
fn a_file_is_opened_by_the_path_its_system_writes(cx: &mut TestAppContext) {
    for host in EACH {
        let mut stage = Stage::photo_on(host, cx);
        let opened = Rc::new(RefCell::new(None::<PathBuf>));
        let heard = opened.clone();
        stage.finder.update(stage.cx, |finder, _| {
            finder.outside.open = Box::new(move |path, _| {
                heard.replace(Some(path.to_owned()));
            });
        });
        stage.pick("notes", "notes.txt");
        stage.key("secondary-down");
        stage.until("it is open", |finder| finder.look.is_none());
        let path = opened.take().unwrap();
        let path = path.to_str().unwrap();
        assert_eq!(path.contains('/'), host != Host::Windows, "{path}");
        assert!(path.ends_with("txt"));
    }
}
