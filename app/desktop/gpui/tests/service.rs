//! The connection against a scripted helper process.
mod common;
use common::{helper_at, wait};
use find3r_gpui::{
    service::{Death, Service, Stream},
    state::setting::Why,
    wire::Failure,
};
use serde_json::{Value, json};

fn fake() -> (Service, async_channel::Receiver<Death>) {
    Service::start(env!("CARGO_BIN_EXE_find3r-fake").into())
}

#[cfg(target_os = "macos")]
#[test]
fn the_window_finds_its_helper_in_the_same_executable_folder() {
    let expected = std::env::current_exe()
        .unwrap()
        .with_file_name("find3r-service");
    assert_eq!(find3r_gpui::service::program(), expected);
}

/// The picture in the README is of a window with nothing to warn about. Every other one shows what a window warns of.
#[test]
fn the_healthy_sample_has_no_warning_and_no_broken_remote() {
    let folder = std::path::PathBuf::from(env!("CARGO_TARGET_TMPDIR"));
    let program = folder.join(format!("{}.healthy", std::process::id()));
    let _ = std::fs::remove_file(&program);
    helper_at(&program);
    let worry = |(service, _): (Service, async_channel::Receiver<Death>)| {
        let status = wait(service.call("AppStatus", Value::Null)).unwrap();
        let remote = wait(service.call("RemoteList", Value::Null)).unwrap();
        let mut worry = status["warning"].as_array().unwrap().clone();
        for remote in remote.as_array().unwrap() {
            match remote["state"].as_str() {
                Some("ready") => worry.extend(remote["warning"].as_array().unwrap().clone()),
                state => worry.push(json!(state)),
            }
        }
        (worry, status["keySource"].clone())
    };
    let bad = vec![
        json!("keychain-unavailable"),
        json!("plain-http"),
        json!("broken"),
    ];
    assert_eq!(worry(fake()), (bad, json!("data-file")));
    assert_eq!(worry(Service::start(program)), (vec![], json!("keychain")));
}

fn next(mut stream: Stream) -> (Option<Result<Vec<Value>, Failure>>, Stream) {
    wait(async move { (stream.next().await, stream) })
}

#[test]
fn replies_reach_their_own_request_when_they_arrive_out_of_order() {
    let (service, _) = fake();
    let slow = service.call("Hold", json!({"value":"slow"}));
    let fast = service.call("Echo", json!({"value":"fast"}));
    assert_eq!(wait(fast), Ok(json!({"value":"fast"})));
    // The helper answers Hold only now, after the later request was served.
    let release = service.call("Release", json!({}));
    assert_eq!(wait(slow), Ok(json!({"value":"slow"})));
    assert_eq!(wait(release), Ok(Value::Null));
}

#[test]
fn a_stream_moves_on_only_as_its_reader_does() {
    let (service, _) = fake();
    let stream = service.stream("Count", json!({"upto":3}));
    let sent = || wait(service.call("Sent", json!({})));
    let (one, stream) = next(stream);
    assert_eq!(one, Some(Ok(vec![json!(1)])));
    let (two, stream) = next(stream);
    assert_eq!(two, Some(Ok(vec![json!(2)])));
    // Two read and acknowledged: the third may be out, never more.
    assert_eq!(sent(), Ok(json!(3)));
    let (three, stream) = next(stream);
    assert_eq!(three, Some(Ok(vec![json!(3)])));
    let (end, stream) = next(stream);
    assert_eq!(end, None);
    assert_eq!(next(stream).0, None);
}

#[test]
fn an_unread_stream_holds_the_helper_after_one_chunk() {
    let (service, _) = fake();
    let _stream = service.stream("Count", json!({"upto":50}));
    assert_eq!(wait(service.call("Sent", json!({}))), Ok(json!(1)));
}

#[test]
fn dropping_a_stream_or_a_call_interrupts_it_in_the_helper() {
    let (service, _) = fake();
    drop(service.stream("Count", json!({"upto":50})));
    drop(service.call("Hold", json!({})));
    assert_eq!(wait(service.call("Interrupted", json!({}))), Ok(json!(2)));
}

/// The scripted helper ends when it is told to undo, so that its death shows that it was told.
#[test]
fn an_answer_nobody_reads_is_undone() {
    let undo = |value: &Value| value.get("made").map(|_| ("Crash", Value::Null));
    let (service, died) = fake();
    let call = |made: Value| service.call_or_undo("Echo", made, Some(undo));
    assert!(wait(call(json!({"made":1}))).is_ok(), "read, so it is kept");
    let unread = call(json!({"other":1}));
    assert!(wait(service.call("Echo", json!({}))).is_ok());
    drop(unread);
    assert!(
        wait(service.call("Echo", json!({}))).is_ok(),
        "nothing made"
    );

    let unread = call(json!({"made":1}));
    assert!(wait(service.call("Echo", json!({}))).is_ok());
    drop(unread);
    assert!(wait(async move { died.recv().await }).is_ok());
}

#[test]
fn a_finished_request_is_not_interrupted() {
    let (service, _) = fake();
    assert!(wait(service.call("Echo", json!({}))).is_ok());
    assert_eq!(wait(service.call("Interrupted", json!({}))), Ok(json!(0)));
}

#[test]
fn a_failure_keeps_its_tag_and_fields() {
    let (service, _) = fake();
    let error = json!({"_tag":"ListingExpired","id":"a"});
    assert_eq!(
        wait(service.call("Fail", error.clone())),
        Err(Failure::Typed(error))
    );
    let failed = wait(service.call("Die", json!({})));
    assert_eq!(failed.unwrap_err().tag(), "Defect");
}

#[test]
fn death_fails_open_and_later_requests_and_is_announced() {
    let (service, died) = fake();
    let open = service.call("Hold", json!({}));
    let stream = service.stream("Count", json!({"upto":50}));
    let crash = service.call("Crash", json!({}));
    assert_eq!(wait(crash), Err(Failure::Dead));
    assert_eq!(wait(open), Err(Failure::Dead));
    let (first, stream) = next(stream);
    assert_eq!(first, Some(Ok(vec![json!(1)])));
    assert_eq!(next(stream).0, Some(Err(Failure::Dead)));
    assert!(wait(async move { died.recv().await }).is_ok());
    assert_eq!(wait(service.call("Echo", json!({}))), Err(Failure::Dead));
}

#[test]
fn a_fresh_helper_serves_after_the_old_one_died() {
    let (first, died) = fake();
    let _ = wait(first.call("Crash", json!({})));
    let _ = wait(async move { died.recv().await });
    let (second, _) = fake();
    assert_eq!(wait(second.call("Echo", json!(1))), Ok(json!(1)));
}

#[test]
fn text_on_stdout_ends_the_helper_instead_of_losing_a_reply() {
    let (service, died) = fake();
    assert_eq!(wait(service.call("Garble", json!({}))), Err(Failure::Dead));
    let Death { reason, why } = wait(async move { died.recv().await }).unwrap();
    assert_eq!(why, Why::Other);
    assert!(reason.contains("unreadable frame"), "{reason}");
}

#[test]
fn a_missing_helper_is_dead_from_the_start() {
    let (service, died) = Service::start("/nonexistent/find3r-service".into());
    assert_eq!(wait(service.call("Echo", json!({}))), Err(Failure::Dead));
    let death = wait(async move { died.recv().await }).unwrap();
    assert_eq!(death.why, Why::Absent);
}

#[test]
fn a_helper_that_cannot_start_says_why() {
    let folder = std::path::PathBuf::from(env!("CARGO_TARGET_TMPDIR"));
    for (code, why) in [
        (71, Why::Locked),
        (72, Why::Key),
        (73, Why::Newer),
        (1, Why::Other),
    ] {
        let program = folder.join(format!("{code}.exit"));
        let _ = std::fs::remove_file(&program);
        helper_at(&program);
        let (_service, died) = Service::start(program);
        let death = wait(async move { died.recv().await }).unwrap();
        assert_eq!(death.why, why, "{}", death.reason);
    }
}

#[test]
fn dropping_the_service_ends_the_helper() {
    let (service, died) = fake();
    assert!(wait(service.call("Echo", json!({}))).is_ok());
    drop(service);
    assert!(wait(async move { died.recv().await }).is_ok());
}

#[test]
fn a_death_is_noticed_while_helpers_started_at_the_same_moment_live_on() {
    for _ in 0..10 {
        let start = std::sync::Arc::new(std::sync::Barrier::new(16));
        let thread: Vec<_> = (0..16)
            .map(|_| {
                let start = start.clone();
                std::thread::spawn(move || {
                    start.wait();
                    fake()
                })
            })
            .collect();
        let helper: Vec<_> = thread.into_iter().map(|one| one.join().unwrap()).collect();
        for (service, _) in &helper {
            assert_eq!(
                wait(service.call("Crash", json!({}))),
                Err(Failure::Dead),
                "the others are still running"
            );
        }
    }
}

#[test]
fn a_restart_excludes_new_work_and_waits_for_the_helpers_final_answer() {
    let (service, _) = fake();
    let _watch = service.stream("JobFeed", Value::Null);
    wait(service.call("Stall", json!("DeskSave"))).unwrap();
    let write = service.call("DeskSave", json!({"place":"before"}));
    assert_eq!(wait(service.call("Late", json!("DeskSave"))), Ok(json!(1)));
    assert!(service.reserve_restart().is_none());
    wait(service.call("Flush", Value::Null)).unwrap();
    wait(write).unwrap();
    let gate = service.reserve_restart().unwrap();
    assert!(service.reserve_restart().is_none());
    for tag in [
        "JobStart",
        "JobResume",
        "JobPlan",
        "PathPlan",
        "RemoteRemove",
        "DeskSave",
        "FolderCreate",
    ] {
        assert_eq!(
            wait(service.call(tag, Value::Null)),
            Err(Failure::Interrupted),
            "{tag}"
        );
    }
    assert!(wait(gate.idle()));
    assert_eq!(
        wait(service.call("DeskRecall", Value::Null)).unwrap()["place"],
        "before"
    );
    drop(gate);
    assert!(wait(service.call("DeskSave", json!({"place":"after"}))).is_ok());
    assert_eq!(
        wait(service.call("DeskRecall", Value::Null)).unwrap()["place"],
        "after"
    );
}

#[test]
fn a_protocol_error_releases_only_the_named_request_for_restart() {
    let (service, _) = fake();
    let write = service.call("Hold", json!("still writing"));
    assert!(matches!(
        wait(service.call("ProtocolError", Value::Null)),
        Err(Failure::Defect(_))
    ));
    assert!(service.reserve_restart().is_none());
    wait(service.call("Release", Value::Null)).unwrap();
    assert_eq!(wait(write), Ok(json!("still writing")));
    assert!(service.reserve_restart().is_some());
}

#[test]
fn an_unscoped_defect_does_not_prove_a_write_stopped() {
    let (service, _) = fake();
    wait(service.call("Stall", json!("DeskSave"))).unwrap();
    let write = service.call("DeskSave", json!({"place":"pending"}));
    wait(service.call("UnscopedDefect", Value::Null)).unwrap();
    assert!(matches!(wait(write), Err(Failure::Defect(_))));
    assert!(service.reserve_restart().is_none());
    wait(service.call("Flush", Value::Null)).unwrap();
    assert!(service.reserve_restart().is_some());
}

#[test]
fn dropping_a_call_is_not_proof_that_a_helper_stopped_writing() {
    let (service, _) = fake();
    wait(service.call("Stall", json!("DeskSave"))).unwrap();
    wait(service.call("WaitForFlush", json!(true))).unwrap();
    drop(service.call("DeskSave", json!({"place":"pending"})));
    assert_eq!(wait(service.call("Late", json!("DeskSave"))), Ok(json!(1)));
    assert!(service.reserve_restart().is_none());
    wait(service.call("Flush", Value::Null)).unwrap();
    assert!(service.reserve_restart().is_some());
}

#[test]
fn the_last_desk_write_completes_before_the_helper_exits_for_restart() {
    let (service, died) = fake();
    let gate = service.reserve_restart().unwrap();
    assert!(wait(gate.idle()));
    assert!(wait(gate.save(&find3r_gpui::contract::Desk::default())));
    let saved = wait(service.call("DeskRecall", Value::Null)).unwrap();
    assert!(saved["look"].is_object());
    gate.shutdown();
    assert!(wait(async move { died.recv().await }).is_ok());
    assert!(gate.closed());
    assert!(service.reserve_restart().is_none());
}
