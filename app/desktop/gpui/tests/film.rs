//! Quick Look at a sound and a video, played by this system in a process of its own.
// The systems with readers of their own. `app/parity` holds what Linux shows instead.
#![cfg(not(target_os = "linux"))]
mod common;
use common::{
    helper_at,
    stage::{NAS, Stage, VIEWER},
    wait,
};
use find3r_gpui::{
    finder::Finder,
    state::place::Place,
    view::{film::Player, look::Scene},
    viewer::{Act, Ask, Refusal, Tell, Viewer},
};
use gpui::{App, Entity, Modifiers, MouseButton, TestAppContext, point, px};
use std::{
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

fn fixture(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("fixture")
        .join(name)
}
/// One answer. Nothing moves the clock of the test, so nobody loses patience.
#[track_caller]
fn ask(viewer: &Viewer, ask: Ask, cx: &mut TestAppContext) -> (Tell, Vec<u8>) {
    wait(viewer.ask(ask, &cx.executor())).unwrap()
}
fn now(viewer: &Viewer, act: Ask, cx: &mut TestAppContext) -> (f64, bool, Vec<u8>) {
    match ask(viewer, act, cx) {
        (Tell::Now { at, playing, .. }, byte) => (at, playing, byte),
        other => panic!("{:?}", other.0),
    }
}
/// The newest of the pictures that come in the next moment.
#[track_caller]
fn next_picture(viewer: &Viewer, cx: &mut TestAppContext) -> Vec<u8> {
    let end = Instant::now() + Duration::from_secs(8);
    loop {
        let (_, _, byte) = now(viewer, Ask::Now, cx);
        if !byte.is_empty() {
            return byte;
        }
        assert!(Instant::now() < end, "no picture");
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[gpui::test]
fn a_video_waits_plays_and_goes_where_it_is_sent(cx: &mut TestAppContext) {
    let viewer = Viewer::start(VIEWER.as_ref(), &fixture("film.mp4")).unwrap();
    let (tell, _) = ask(&viewer, Ask::Film, cx);
    let Tell::Film { length, pictured } = tell else {
        panic!("{tell:?}")
    };
    assert!((2.8..3.3).contains(&length) && pictured, "{length}");
    let picture = next_picture(&viewer, cx);
    assert_eq!(picture.len(), 320 * 180 * 4);
    let (at, playing, _) = now(&viewer, Ask::Now, cx);
    assert!(at < 0.1 && !playing, "it starts by itself");
    now(&viewer, Ask::Act(Act::Mute(true)), cx);
    now(&viewer, Ask::Act(Act::Play), cx);
    let end = Instant::now() + Duration::from_secs(8);
    let (mut moved, mut changed) = (false, false);
    while !(moved && changed) {
        let (at, _, byte) = now(&viewer, Ask::Now, cx);
        moved |= at > 0.3;
        changed |= !byte.is_empty() && byte != picture;
        assert!(Instant::now() < end, "moved {moved}, changed {changed}");
        std::thread::sleep(Duration::from_millis(20));
    }
    assert!(!now(&viewer, Ask::Act(Act::Pause), cx).1);
    now(&viewer, Ask::Act(Act::Seek(2.)), cx);
    let end = Instant::now() + Duration::from_secs(8);
    while (now(&viewer, Ask::Now, cx).0 - 2.).abs() > 0.2 {
        assert!(Instant::now() < end, "it does not arrive");
        std::thread::sleep(Duration::from_millis(20));
    }
}

/// A telephone stores what it films upright on its side, with a note to turn it.
#[gpui::test]
fn a_video_that_was_filmed_upright_is_shown_upright(cx: &mut TestAppContext) {
    let viewer = Viewer::start(VIEWER.as_ref(), &fixture("turned.mp4")).unwrap();
    ask(&viewer, Ask::Film, cx);
    let picture = next_picture(&viewer, cx);
    assert_eq!(picture.len(), 180 * 320 * 4);
    // Blue above red, all the way across. On its side, one of the corners would have the other color.
    let blue = |x: usize, y: usize| {
        let at = (y * 180 + x) * 4;
        picture[at] > 180 && picture[at + 2] < 80
    };
    let corner = [(9, 9), (170, 9), (9, 310), (170, 310)].map(|(x, y)| blue(x, y));
    assert_eq!(corner, [true, true, false, false]);
}

/// A build machine may have nothing to play sound with, and says so.
#[gpui::test]
fn a_sound_has_a_length_and_no_picture(cx: &mut TestAppContext) {
    for name in ["tone.m4a", "tone.mp3"] {
        let viewer = Viewer::start(VIEWER.as_ref(), &fixture(name)).unwrap();
        match ask(&viewer, Ask::Film, cx).0 {
            Tell::Film { length, pictured } => {
                assert!((2.8..3.3).contains(&length) && !pictured, "{name} {length}")
            }
            tell => assert!(
                cfg!(windows) && tell == Tell::Refused(Refusal::Mute),
                "{name} {tell:?}"
            ),
        }
    }
}

#[gpui::test]
fn a_broken_video_is_refused(cx: &mut TestAppContext) {
    let viewer = Viewer::start(VIEWER.as_ref(), &fixture("broken.mp4")).unwrap();
    let refused = Tell::Refused(Refusal::Unreadable);
    assert_eq!(ask(&viewer, Ask::Film, cx).0, refused);
    // Nothing is open, so there is nothing to start.
    assert_eq!(ask(&viewer, Ask::Act(Act::Play), cx).0, refused);
}

fn player(finder: &Finder) -> Option<&Entity<Player>> {
    match finder.look.as_ref().map(|look| &look.scene) {
        Some(Scene::Film(player)) => Some(player),
        _ => None,
    }
}
#[track_caller]
fn until(stage: &mut Stage, what: &str, done: impl Fn(&Player) -> bool) {
    let end = Instant::now() + Duration::from_secs(20);
    while !stage.finder.read_with(stage.cx, |finder, cx: &App| {
        player(finder).is_some_and(|player| done(player.read(cx)))
    }) {
        assert!(Instant::now() < end, "waited for {what}");
        stage.pass(Duration::from_millis(33));
        std::thread::sleep(Duration::from_millis(5));
    }
}
fn open(stage: &mut Stage) {
    stage.go(Place::bucket(NAS, "photo"));
    stage.pick("movie", "movie.mp4");
    stage
        .finder
        .update(stage.cx, |finder, cx| finder.toggle_look(cx));
    stage.until("the video", |finder| player(finder).is_some());
}

#[gpui::test]
fn quick_look_plays_a_video_and_lets_go_of_it(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    open(&mut stage);
    assert!(stage.has("look-video"));
    until(&mut stage, "a picture", |player| player.image().is_some());
    // All of the picture is above the controls.
    let place = stage.seen(&["film-picture", "film-play"].map(str::to_owned));
    let (picture, play) = (place[0].unwrap(), place[1].unwrap());
    assert!(picture.bottom() <= play.top(), "{picture:?} {play:?}");
    let sound = stage.seen(&["film-sound".to_owned()])[0].unwrap().center();
    stage.cx.simulate_click(sound, Modifiers::default());
    stage.key("p");
    until(&mut stage, "it to move", |player| {
        player.clock().playing && player.clock().at > 0.1
    });
    stage.key("p");
    until(&mut stage, "it to stop", |player| {
        player.settled() && !player.clock().playing
    });
    // Twice before anybody answers is once and back.
    stage.key("p p");
    until(&mut stage, "it to stay", |player| {
        player.settled() && !player.clock().playing
    });
    // A press on the track, and the knob follows the pointer beyond it.
    let track = stage.seen(&["film-track".to_owned()])[0].unwrap();
    let none = Modifiers::default();
    stage
        .cx
        .simulate_mouse_down(track.center(), MouseButton::Left, none);
    until(&mut stage, "the middle", |player| {
        player.settled() && (player.clock().at - 1.5).abs() < 0.2
    });
    let away = point(track.left() + track.size.width * 0.25, px(2.));
    stage.cx.simulate_mouse_move(away, MouseButton::Left, none);
    stage.cx.simulate_mouse_up(away, MouseButton::Left, none);
    until(&mut stage, "a quarter", |player| {
        player.settled() && (player.clock().at - 0.75).abs() < 0.2
    });
    stage.cx.simulate_mouse_move(track.center(), None, none);
    until(&mut stage, "a quarter still", |player| {
        player.settled() && (player.clock().at - 0.75).abs() < 0.2
    });
    let player = stage.read(|finder| player(finder).unwrap().downgrade());
    stage.key("escape");
    stage.has("content");
    assert!(player.upgrade().is_none(), "nothing keeps the video");
}

#[gpui::test]
fn a_video_whose_viewer_is_gone_says_so(cx: &mut TestAppContext) {
    let mut stage = Stage::photo(cx);
    let folder = std::env::temp_dir().join(format!("find3r-film-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&folder).unwrap();
    let broken = folder.join("crash.viewer");
    helper_at(&broken);
    stage
        .finder
        .update(stage.cx, |finder, _| finder.outside.viewer = Some(broken));
    open(&mut stage);
    until(&mut stage, "a reason", |player| player.fault().is_some());
    assert!(stage.has("look-video") && !stage.has("film-play"));
    // The key does nothing now, and neither does it type.
    let before = stage.chosen();
    stage.key("p");
    assert_eq!(stage.chosen(), before);
}
