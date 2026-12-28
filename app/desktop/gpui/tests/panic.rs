//! What the helper hears when the window panics. One test, since the hook and its limit belong to the whole process.
mod common;
use common::wait;
use find3r_gpui::{fault, service::Service};
use serde_json::{Value, json};
use std::{
    thread,
    time::{Duration, Instant},
};

const SECRET: &str = "salary-2026.xlsx";
/// Less than the hook waits for an answer that does not come.
const SOON: Duration = Duration::from_millis(1_500);

fn fake() -> (
    Service,
    async_channel::Receiver<find3r_gpui::service::Death>,
) {
    Service::start(env!("CARGO_BIN_EXE_find3r-fake").into())
}
fn heard(service: &Service) -> Vec<Value> {
    let heard = wait(service.call("Panicked", Value::Null)).unwrap();
    heard.as_array().unwrap().clone()
}
/// Panics on a thread of its own, and says how long that took.
fn panicked(run: impl FnOnce() + Send + 'static) -> Duration {
    let start = Instant::now();
    assert!(thread::spawn(run).join().is_err());
    start.elapsed()
}

#[test]
fn a_panic_is_told_by_its_place_alone_and_never_holds_the_window_up() {
    // The time is ours alone. A second panic prints a backtrace, and Windows first reads all symbols for that.
    std::panic::set_hook(Box::new(|_| {}));
    fault::watch();

    // Before there is a helper.
    assert!(panicked(|| panic!("{SECRET}")) < SOON);

    // Of the helpers, the latest hears it.
    let (old, _) = fake();
    let (service, _) = fake();
    let line = line!() + 1;
    let took = panicked(|| panic!("{SECRET}"));
    assert!(took < SOON, "answered: {took:?}");
    let place = json!({"path":file!(),"line":line,"column":28});
    assert_eq!(heard(&service), [json!({"place":place})]);
    assert!(heard(&old).is_empty());

    // The panicking thread holds the table of requests: its own answer must reach it all the same. What it was about to
    // do again while it unwinds is not told twice.
    let own = service.clone();
    let took = panicked(move || {
        struct Again;
        impl Drop for Again {
            fn drop(&mut self) {
                let _ = std::panic::catch_unwind(|| panic!("{SECRET}"));
            }
        }
        let _again = Again;
        let undo = |_: &Value| -> Option<(&'static str, Value)> { panic!("{SECRET}") };
        let unread = own.call_or_undo("Echo", json!({}), Some(undo));
        assert!(wait(own.call("Echo", json!({}))).is_ok());
        drop(unread);
    });
    assert!(took < SOON, "answered: {took:?}");
    let all = heard(&service);
    assert_eq!(all.len(), 2);
    assert!(!json!(all).to_string().contains(SECRET));

    // A helper that says nothing is waited for, but not long.
    let (mute, _) = fake();
    assert!(wait(mute.call("Stall", json!("ReportPanic"))).is_ok());
    let took = panicked(|| panic!("{SECRET}"));
    assert!(took >= SOON && took < SOON * 3, "not answered: {took:?}");

    // One that ended is not waited for.
    let (dead, died) = fake();
    assert!(wait(dead.call("Crash", Value::Null)).is_err());
    assert!(wait(async move { died.recv().await }).is_ok());
    assert!(panicked(|| panic!("{SECRET}")) < SOON);

    // Five were told or tried. More are not.
    let (last, _) = fake();
    assert!(panicked(|| panic!("{SECRET}")) < SOON);
    assert!(heard(&last).is_empty());
}

#[test]
fn a_path_longer_than_the_contract_takes_is_left_out() {
    assert_eq!(fault::word(&"a".repeat(257), 1, 1), json!({"place":null}));
    let place = json!({"path":"src/a.rs","line":1,"column":2});
    assert_eq!(fault::word("src/a.rs", 1, 2), json!({"place":place}));
}
