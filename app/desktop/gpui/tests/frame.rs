//! Golden frames recorded from the TypeScript contract, `app/desktop/frame`.
mod common;
use common::{helper_at, wait};
use find3r_gpui::{
    client::Client,
    contract::*,
    fault,
    service::{Death, Service},
    state::place::Place,
    wire::{self, Failure, Reply},
};
use serde::de::DeserializeOwned;
use serde_json::Value;
use std::{collections::HashMap, fs, path::PathBuf};

const NAS: &str = "0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11";
const LISTING: &str = "00000001-0000-4000-8000-000000000001";
const JOB: &str = "3b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11";

fn folder() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../frame")
}

/// The scripted helper plays the case its own file name states.
fn replay(case: &str) -> (Client, async_channel::Receiver<Death>) {
    let folder =
        PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(format!("replay-{}", std::process::id()));
    fs::create_dir_all(&folder).unwrap();
    let link = folder.join(format!("{case}.replay"));
    let _ = fs::remove_file(&link);
    helper_at(&link);
    let (service, died) = Service::start(link);
    (Client::new(service), died)
}
/// Runs a call, and names the difference if the client's line was not the recorded one.
#[track_caller]
fn play<T: Send + 'static>(
    case: &str,
    run: impl FnOnce(&Client) -> find3r_gpui::client::Ask<T>,
) -> Result<T, Failure> {
    let (client, died) = replay(case);
    let reply = wait(run(&client));
    if let Err(Failure::Dead) = reply {
        panic!(
            "{case}: {}",
            wait(async move { died.recv().await }).unwrap().reason
        );
    }
    reply
}
fn folder_target() -> ListingTarget {
    let location = location();
    ListingTarget::Folder { location }
}
fn location() -> Location {
    Location {
        remote_id: NAS.into(),
        bucket: "photo".into(),
        prefix: String::new(),
    }
}
fn arrangement() -> Arrangement {
    Arrangement {
        field: SortField::Name,
        order: SortOrder::Ascending,
        filter: String::new(),
        group: GroupField::None,
    }
}
fn object(key: &str) -> ObjectRef {
    ObjectRef {
        remote_id: NAS.into(),
        bucket: "photo".into(),
        key: key.into(),
    }
}

#[test]
fn status_remotes_and_buckets() {
    let status = play("app-status", |client| client.status()).unwrap();
    assert_eq!(status.warning, [AppWarning::KeyBesideData]);
    let remote = play("remote-list", |client| client.remote_list()).unwrap();
    assert_eq!(remote[0].name(), "NAS");
    let bucket = play("bucket-list", |client| client.bucket_list(NAS)).unwrap();
    assert_eq!(bucket.bucket[0].name, "photo");
    let failed = play("bad-payload", |client| client.bucket_list("x"));
    assert_eq!(failed.unwrap_err().tag(), "Defect");
}

#[test]
fn a_saved_remote_sends_its_credential_once_and_reads_none_back() {
    let draft = RemoteDraft {
        setting: RemoteSetting {
            id: NAS.into(),
            name: "NAS".into(),
            provider: Provider::Minio,
            endpoint: "http://nas.local:9000".into(),
            region: "us-east-1".into(),
            addressing: Addressing::Path,
            bucket: vec!["photo".into()],
        },
        credential: Some(Credential {
            access_key_id: "sample-key".into(),
            secret_access_key: "sample-secret".into(),
            session_token: None,
        }),
    };
    let saved = play("remote-save", |client| client.remote_save(&draft)).unwrap();
    assert!(!format!("{saved:?}").contains("sample-"));
}

#[test]
fn a_listing_opens_and_serves_rows() {
    let (client, _) = replay("listing-window");
    let open = wait(client.listing_open(&folder_target(), &arrangement())).unwrap();
    assert_eq!((open.row_count, open.phase), (4, ListingPhase::Complete));
    let window = wait(client.listing_window(&open.listing_id, open.revision, 0, 500)).unwrap();
    assert_eq!(window.row.len(), 4);
    assert!(window.row[0].is_folder());
    assert_eq!(window.row[1].size(), 7_516_192_768);
    assert!(play("listing-close", |client| client.listing_close(LISTING)).is_ok());
}

#[test]
fn a_watch_is_acknowledged_and_interrupted() {
    let (client, died) = replay("listing-watch-interrupt");
    let open = wait(client.listing_open(&folder_target(), &arrangement())).unwrap();
    let mut feed = client.listing_watch(&open.listing_id);
    let first = wait(async move { feed.next().await }).unwrap().unwrap();
    assert_eq!(first.listing_id, open.listing_id);
    // The feed is gone, so Interrupt follows Ack. A wrong line would be the reason given here.
    drop(client);
    let Death { reason, .. } = wait(async move { died.recv().await }).unwrap();
    assert!(reason.starts_with("closed"), "{reason}");
}

#[test]
fn settings_ask_as_recorded() {
    assert!(play("update-recall", |client| client.update_recall()).is_ok());
    assert!(play("update-check", |client| client.update_check(false)).is_ok());
    let chosen = play("update-choose", |client| client.update_choose(true)).unwrap();
    assert_eq!(chosen.automatic, Some(true));
    assert!(play("report-recall", |client| client.report_recall()).is_ok());
    assert!(play("report-show", |client| client.report_show()).is_ok());
    let silent = play("report-choose", |client| client.report_choose(false)).unwrap();
    assert_eq!(silent.state, ReportState::Off);
    assert!(
        play("report-panic", |client| {
            let place = fault::word("src/finder.rs", 12, 5);
            Box::pin(client.service().call("ReportPanic", place))
        })
        .is_ok()
    );
    let kept = play("cache-stat", |client| client.cache_stat()).unwrap();
    assert!(kept.size.is_some_and(|size| size > 0));
    let cleared = play("cache-clear", |client| client.cache_clear()).unwrap();
    assert_eq!(cleared.size, Some(0));
}

#[test]
fn an_expired_listing_and_a_missing_object_are_typed() {
    let (client, _) = replay("listing-expired");
    let mut feed = client.listing_watch(LISTING);
    let failure = wait(async move { feed.next().await }).unwrap().unwrap_err();
    assert_eq!(failure.tag(), "ListingExpired");
    let failure = play("object-not-found", |client| client.stat(&object("none")));
    assert_eq!(failure.unwrap_err().tag(), "ObjectNotFound");
}

#[test]
fn info_and_preview() {
    let detail = play("object-stat", |client| client.stat(&object("a.txt"))).unwrap();
    assert!(matches!(
        detail,
        ObjectDetail::Object {
            race: true,
            size: 12,
            ..
        }
    ));
    let file = play("preview-fetch", |client| client.fetch(&object("a.txt")));
    assert_eq!(file.unwrap().preview.kind, PreviewKind::Text);
    let preview = play("preview-describe", |client| {
        client.describe(&object("a.txt"))
    });
    let mut preview = preview.unwrap();
    assert!(preview.automatic);
    let file = play("preview-fetch-gallery", |client| {
        client.fetch_shown(&object("a.txt"), &preview, PreviewBound::Gallery)
    });
    assert!(file.unwrap().preview.automatic);
    preview.version = "old".into();
    let changed = play("preview-fetch-changed", |client| {
        client.fetch_shown(&object("a.txt"), &preview, PreviewBound::Look)
    });
    assert_eq!(changed.unwrap_err().tag(), "ObjectChanged");
}

#[test]
fn groups_arrive_with_the_arrangement_that_asks_for_them() {
    let (client, _) = replay("listing-group");
    let open = wait(client.listing_open(&folder_target(), &arrangement())).unwrap();
    assert_eq!(open.group, []);
    let kind = Arrangement {
        group: GroupField::Kind,
        ..arrangement()
    };
    let next = wait(client.listing_arrange(&open.listing_id, &kind)).unwrap();
    let group: Vec<_> = next
        .group
        .iter()
        .map(|group| (group.label.as_str(), group.count))
        .collect();
    assert_eq!(
        group,
        [
            ("Folders", 1),
            ("PDF Documents", 1),
            ("Documents", 1),
            ("Archives", 1)
        ]
    );
}

#[test]
fn the_desk_is_saved_and_recalled() {
    let desk = play("desk-recall", |client| client.desk_recall()).unwrap();
    assert_eq!(desk, Desk::default());
    let (client, _) = replay("desk-save");
    let trip = Place::bucket(NAS, "photo").folder("trip/");
    let look = DeskLook {
        view: ViewMode::Gallery,
        group: GroupField::Modified,
        ..DeskLook::default()
    };
    let first = Desk {
        place: Some(DeskPlace::of(&trip)),
        look,
    };
    let second = Desk {
        place: Some(DeskPlace::of(&Place::remote(NAS))),
        look: DeskLook::default(),
    };
    for desk in [&first, &second] {
        wait(client.desk_save(desk)).unwrap();
    }
    assert_eq!(wait(client.desk_recall()).unwrap(), second);
    assert_eq!(first.place.unwrap().place(), trip);
}

#[test]
fn a_plan_is_counted_confirmed_and_started() {
    let (client, _) = replay("job-plan-start");
    let request = JobRequest::Copy {
        source: JobSource {
            remote_id: NAS.into(),
            bucket: "photo".into(),
            selection: Picked::Pick {
                key: vec!["a.txt".into()],
            },
        },
        target: location(),
    };
    let mut feed = client.job_plan(JOB, &request);
    let event = wait(async move {
        let mut event = Vec::new();
        while let Some(next) = feed.next().await {
            event.push(next.unwrap());
        }
        event
    });
    let [
        PlanEvent::Counting { count: 1, .. },
        PlanEvent::Ready { plan },
    ] = event.as_slice()
    else {
        panic!("{event:?}")
    };
    let job = wait(client.job_start(JOB, plan.count, ConflictPolicy::Ask)).unwrap();
    assert_eq!(job.state, JobState::Running);

    let (client, _) = replay("path-plan");
    let request = PathRequest::UploadPath {
        path: vec!["/Users/me/a.txt".into()],
        target: location(),
    };
    let mut feed = client.path_plan(JOB, &request);
    let event = wait(async move { feed.next().await }).unwrap().unwrap();
    let PlanEvent::Ready { plan } = event else {
        panic!("{event:?}")
    };
    assert_eq!(
        (plan.conflict_count, plan.notice),
        (1, vec![JobNotice::Race])
    );
}

#[test]
fn answers_the_question_that_a_job_asks_and_no_other() {
    let (client, _) = replay("job-resolve");
    let id = "3b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d22";
    let answer = |question: &str, choice, every_item| {
        let question_id = question.to_owned();
        let resolution = Resolution {
            question_id,
            choice,
            every_item,
        };
        wait(client.job_resolve(id, &resolution))
    };
    let open = "00000005-0000-4000-8000-000000000001";
    let wrong = "00000005-0000-4000-8000-000000000009";
    let Err(Failure::Typed(error)) = answer(wrong, ConflictChoice::Replace, true) else {
        panic!("an answer to another question")
    };
    assert_eq!(error["reason"], "wrong-state");
    let job = answer(open, ConflictChoice::KeepBoth, false).unwrap();
    assert_eq!((job.state, job.conflict), (JobState::Running, None));
}

/// Also covers cases recorded after this test was written.
#[test]
fn every_recorded_reply_can_be_read() {
    fn read<T: DeserializeOwned>(value: Value) -> Result<(), String> {
        serde_json::from_value::<T>(value)
            .map(drop)
            .map_err(|error| error.to_string())
    }
    let mut seen = 0;
    for file in fs::read_dir(folder()).unwrap().flatten() {
        let name = file.file_name().into_string().unwrap();
        let Some(case) = name.strip_suffix(".in.ndjson") else {
            continue;
        };
        let line = |kind: &str| {
            fs::read_to_string(folder().join(format!("{case}.{kind}.ndjson"))).unwrap()
        };
        let mut tag = HashMap::new();
        for line in line("in").lines() {
            let frame: Value = serde_json::from_str(line).unwrap();
            if frame["_tag"] == "Request" {
                tag.insert(
                    frame["id"].as_str().unwrap().to_owned(),
                    frame["tag"].as_str().unwrap().to_owned(),
                );
            }
        }
        for line in line("out").lines() {
            let (id, value) = match wire::decode(line).unwrap() {
                Reply::Chunk(id, value) => (id, value),
                Reply::Exit(id, Ok(value)) if !value.is_null() => (id, vec![value]),
                Reply::Exit(..) => continue,
                other => panic!("{case}: {other:?}"),
            };
            for value in value {
                let read = match tag[&id].as_str() {
                    "AppStatus" => read::<AppStatus>(value),
                    "DeskRecall" => read::<Desk>(value),
                    "UpdateRecall" | "UpdateCheck" | "UpdateChoose" => read::<Update>(value),
                    "ReportRecall" | "ReportShow" | "ReportChoose" => read::<Report>(value),
                    "CacheStat" | "CacheClear" => read::<CacheStat>(value),
                    "JobReport" => read::<JobReport>(value),
                    "RemoteList" => read::<Vec<Remote>>(value),
                    "RemoteSave" => read::<Remote>(value),
                    "BucketList" => read::<BucketCatalog>(value),
                    "ListingOpen" | "ListingWatch" | "ListingArrange" | "ListingMore"
                    | "ListingRefresh" => read::<Listing>(value),
                    "ListingWindow" => read::<ListingWindow>(value),
                    "ListingLocate" => read::<ListingPosition>(value),
                    "ListingCheck" => read::<ListingCheck>(value),
                    "SelectionFreeze" => read::<Manifest>(value),
                    "ObjectStat" => read::<ObjectDetail>(value),
                    "PreviewDescribe" => read::<Preview>(value),
                    "PreviewFetch" => read::<PreviewFile>(value),
                    "FolderCreate" => read::<Created>(value),
                    "JobPlan" | "PathPlan" => read::<PlanEvent>(value),
                    "JobFeed" | "JobList" => read::<Vec<Job>>(value),
                    "JobStart" | "JobWatch" | "JobResolve" | "JobCancel" | "JobResume" => {
                        read::<Job>(value)
                    }
                    // A call this window does not make.
                    _ => continue,
                };
                assert_eq!(read, Ok(()), "{case}");
                seen += 1;
            }
        }
    }
    assert!(seen > 10, "the recordings were found");
}
