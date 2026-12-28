use super::*;
use ring::{
    rand::SystemRandom,
    signature::{Ed25519KeyPair, KeyPair},
};
use serde_json::{Value, json};

fn key() -> Ed25519KeyPair {
    let document = Ed25519KeyPair::generate_pkcs8(&SystemRandom::new()).unwrap();
    Ed25519KeyPair::from_pkcs8(document.as_ref()).unwrap()
}

fn signed(key: &Ed25519KeyPair, manifest: &Value) -> Vec<u8> {
    let payload = manifest.to_string();
    let signature = hex(key.sign(payload.as_bytes()).as_ref());
    serde_json::to_vec(&json!({"payload":payload,"signature":signature})).unwrap()
}

fn installed(channel: Channel, target: Target) -> Build {
    Build {
        channel,
        target,
        version: if channel == Channel::Edge {
            "1.2.3-edge.1"
        } else {
            "1.2.2"
        }
        .into(),
        sequence: 40,
        commit: "b".repeat(64),
    }
}

fn manifest(edge: bool) -> Value {
    let names = if edge {
        vec![
            "Find3r-Edge-1.2.3-edge.1-macos-arm64.zip",
            "Find3r-Edge-1.2.3-edge.1-windows-x64.zip",
            "find3r-edge-1.2.3-edge.1-linux-x64.tar.gz",
        ]
    } else {
        vec![
            "Find3r-1.2.3-macos-arm64.zip",
            "Find3r-1.2.3-windows-x64.zip",
        ]
    };
    let files: Vec<_> = names
        .into_iter()
        .map(|name| json!({"name":name, "size":7, "sha256":"aa".repeat(32)}))
        .collect();
    json!({"format":1, "channel":if edge {"edge"} else {"main"}, "version":if edge {"1.2.3-edge.1"} else {"1.2.3"},
        "tag":if edge {"edge-20261227-aaaaaaa"} else {"v1.2.3"}, "commit":"a".repeat(64),"sequence":42,"files":files})
}

#[test]
fn discovers_only_the_installed_package_even_when_edge_reuses_a_version() {
    let signer = key();
    for (channel, target, file) in [
        (Channel::Main, Target::Mac, "Find3r-1.2.3-macos-arm64.zip"),
        (
            Channel::Main,
            Target::Windows,
            "Find3r-1.2.3-windows-x64.zip",
        ),
        (
            Channel::Edge,
            Target::Mac,
            "Find3r-Edge-1.2.3-edge.1-macos-arm64.zip",
        ),
        (
            Channel::Edge,
            Target::Windows,
            "Find3r-Edge-1.2.3-edge.1-windows-x64.zip",
        ),
        (
            Channel::Edge,
            Target::Linux,
            "find3r-edge-1.2.3-edge.1-linux-x64.tar.gz",
        ),
    ] {
        let input = manifest(channel == Channel::Edge);
        let body = signed(&signer, &input);
        let current = installed(channel, target);
        let candidate = current
            .discover(&body, signer.public_key().as_ref())
            .unwrap()
            .unwrap();
        assert_eq!(candidate.file.name, file);
        let tag = input["tag"].as_str().unwrap();
        assert_eq!(
            candidate.url(),
            format!("https://github.com/specialnormal/Find3r/releases/download/{tag}/{file}")
        );
        assert_eq!(
            candidate.notes(),
            format!("https://github.com/specialnormal/Find3r/releases/tag/{tag}")
        );
        assert!(
            candidate
                .build
                .discover(&body, signer.public_key().as_ref())
                .unwrap()
                .is_none()
        );
    }
}

#[test]
fn refuses_bad_signatures_mislabelled_releases_and_replays() {
    let signer = key();
    let public = signer.public_key().as_ref();
    let main = installed(Channel::Main, Target::Mac);
    let doc = manifest(false);
    let body = signed(&signer, &doc);
    let mut altered: Value = serde_json::from_slice(&body).unwrap();
    altered["payload"] = json!(format!("{} ", doc));
    assert_eq!(
        main.discover(&serde_json::to_vec(&altered).unwrap(), public),
        Err(Issue::Invalid)
    );
    assert_eq!(
        main.discover(&body, key().public_key().as_ref()),
        Err(Issue::Invalid)
    );
    assert!(
        main.discover(&vec![b' '; MAX_DOCUMENT + 1], public)
            .is_err()
    );
    assert!(
        main.discover(&signed(&signer, &manifest(true)), public)
            .is_err()
    );
    for (field, wrong) in [
        ("sequence", json!(0)),
        ("format", json!(2)),
        ("commit", json!("../main")),
        ("version", json!("1.2.3/../file")),
        ("tag", json!("../main")),
        ("url", json!("https://invalid.invalid")),
        ("files", json!([])),
        ("files", json!([doc["files"][0], doc["files"][0]])),
    ] {
        let mut bad = doc.clone();
        bad[field] = wrong;
        assert_eq!(
            main.discover(&signed(&signer, &bad), public),
            Err(Issue::Invalid),
            "{field}"
        );
    }
    for (field, wrong) in [
        ("size", json!(0)),
        ("size", json!(536870913)),
        ("name", json!("Find3r-1.2.3-macos-x64.zip")),
        ("sha256", json!("+0".repeat(32))),
        ("sha256", json!("0".repeat(63))),
    ] {
        let mut bad = doc.clone();
        bad["files"][0][field] = wrong;
        assert_eq!(
            main.discover(&signed(&signer, &bad), public),
            Err(Issue::Invalid),
            "{field}"
        );
    }
    for (version, seq) in [("1.2.4", 40), ("1.2.3", 40), ("0.1.0", 43)] {
        let newer = Build {
            version: version.to_owned(),
            sequence: seq,
            ..main.clone()
        };
        assert_eq!(newer.discover(&body, public), Ok(None));
    }
    let mut mac = doc;
    mac["files"].as_array_mut().unwrap().pop();
    let windows = installed(Channel::Main, Target::Windows);
    assert_eq!(windows.discover(&signed(&signer, &mac), public), Ok(None));
    let edge = installed(Channel::Edge, Target::Linux);
    let mut bad = manifest(true);
    bad["commit"] = json!("c".repeat(64));
    assert!(edge.discover(&signed(&signer, &bad), public).is_err());
    bad["tag"] = json!("edge-20261227-ccccccc");
    let next = Build {
        version: "1.2.3-edge.2".into(),
        ..edge
    };
    assert_eq!(next.discover(&signed(&signer, &bad), public), Ok(None));
}

use std::{cell::RefCell, fs, path::Path};

struct Mirror {
    requests: RefCell<Vec<String>>,
    document: Vec<u8>,
    archive: Vec<u8>,
}
impl Source for Mirror {
    fn get(
        &self,
        url: &str,
        _limit: u64,
        _stopped: &dyn Fn() -> bool,
        write: &mut dyn FnMut(&[u8]) -> Result<()>,
    ) -> Result<()> {
        self.requests.borrow_mut().push(url.to_owned());
        let body = if url.ends_with(".json") {
            &self.document
        } else {
            &self.archive
        };
        if body.is_empty() {
            return Err(Issue::Unreachable);
        }
        for bytes in body.chunks(500) {
            write(bytes)?
        }
        Ok(())
    }
}
fn mirror(edge: bool, key: &Ed25519KeyPair) -> Mirror {
    let mut doc = manifest(edge);
    let archive = b"example".to_vec();
    for file in doc["files"].as_array_mut().unwrap() {
        file["sha256"] = json!(hex(
            ring::digest::digest(&ring::digest::SHA256, &archive).as_ref()
        ));
    }
    Mirror {
        requests: RefCell::default(),
        document: signed(key, &doc),
        archive,
    }
}

fn updater(data: &Path, signer: &Ed25519KeyPair, enabled: bool) -> Engine {
    Engine::open(
        data.into(),
        installed(Channel::Main, Target::Mac),
        signer.public_key().as_ref().try_into().unwrap(),
        enabled,
    )
}

fn send(app: &mut Engine, event: Action, server: &Mirror, now: u64) -> Snapshot {
    let mut reply = None;
    app.run(event, now, server, &|| false, &mut |state| {
        reply = Some(state)
    });
    reply.unwrap()
}

#[test]
fn daily_consent_is_not_download_consent_and_the_operator_can_override_both() {
    let dir = tempfile::tempdir().unwrap();
    let key = key();
    let server = mirror(false, &key);
    let mut app = updater(dir.path(), &key, true);
    let now = 1_000_000_000;
    assert_eq!(send(&mut app, Action::Daily, &server, now).automatic, None);
    assert_eq!(
        send(&mut app, Action::Choose(false), &server, now).automatic,
        Some(false)
    );
    assert!(server.requests.borrow().is_empty());
    let mut app = updater(dir.path(), &key, true);
    assert_eq!(
        send(&mut app, Action::Daily, &server, now).automatic,
        Some(false)
    );
    assert!(server.requests.borrow().is_empty());
    let checked = send(&mut app, Action::Choose(true), &server, now);
    assert!(!checked.downloads);
    assert_eq!(checked.phase, Phase::Available);
    assert_eq!(checked.offer.unwrap().label, "1.2.3");
    assert_eq!(
        &*server.requests.borrow(),
        &["https://raw.githubusercontent.com/specialnormal/Find3r/desktop-updates/main.json"]
    );
    let mut app = updater(dir.path(), &key, true);
    assert_eq!(
        send(&mut app, Action::Daily, &server, now + 10).phase,
        Phase::Available
    );
    assert_eq!(server.requests.borrow().len(), 1);
    let mut app = updater(dir.path(), &key, false);
    for event in [
        Action::Daily,
        Action::Check,
        Action::Choose(true),
        Action::Downloads(true),
        Action::Download("a".repeat(64)),
    ] {
        assert!(!send(&mut app, event, &server, now + 2 * DAY).enabled);
    }
    assert_eq!(server.requests.borrow().len(), 1);
    let mut broken = mirror(false, &key);
    broken.document.clear();
    let mut app = updater(dir.path(), &key, true);
    send(&mut app, Action::Daily, &broken, now + DAY);
    let mut app = updater(dir.path(), &key, true);
    send(&mut app, Action::Daily, &broken, now + DAY + 1);
    assert_eq!(broken.requests.borrow().len(), 1);
    assert_eq!(
        send(&mut app, Action::Check, &broken, now + DAY + 2).issue,
        Some(Issue::Unreachable)
    );
    assert_eq!(broken.requests.borrow().len(), 2);
}

#[test]
fn one_time_download_survives_later_but_a_local_edit_never_survives_verification() {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path();
    let key = key();
    let server = mirror(false, &key);
    fs::write(
        data.join("update.json"),
        r#"{"automatic":false,"asked":null,"found":null}"#,
    )
    .unwrap();
    let mut app = updater(data, &key, true);
    assert_eq!(
        send(&mut app, Action::Check, &server, 10).phase,
        Phase::Available
    );
    let ready = send(&mut app, Action::Download("a".repeat(64)), &server, 11);
    assert_eq!(ready.phase, Phase::Ready);
    assert!(!ready.downloads);
    let mut app = updater(data, &key, true);
    assert_eq!(
        send(&mut app, Action::Daily, &server, 12).phase,
        Phase::Ready
    );
    assert_eq!(server.requests.borrow().len(), 2);
    fs::write(data.join("update-main/package"), "altered").unwrap();
    let mut app = updater(data, &key, true);
    assert_eq!(
        send(&mut app, Action::Daily, &server, 13).phase,
        Phase::Available
    );
    let mut wrong = mirror(false, &key);
    wrong.archive = b"example!".to_vec();
    assert_eq!(
        send(&mut app, Action::Download("a".repeat(64)), &wrong, 14).issue,
        Some(Issue::Invalid)
    );
    wrong.archive = b"short".to_vec();
    assert_eq!(
        send(&mut app, Action::Download("a".repeat(64)), &wrong, 15).issue,
        Some(Issue::Invalid)
    );
    wrong.archive = b"changed".to_vec();
    assert_eq!(
        send(&mut app, Action::Download("a".repeat(64)), &wrong, 16).issue,
        Some(Issue::Invalid)
    );
    assert_eq!(
        send(&mut app, Action::Download("a".repeat(64)), &server, 17).phase,
        Phase::Ready
    );
    assert_eq!(
        send(&mut app, Action::Download("a".repeat(64)), &server, 18).phase,
        Phase::Ready
    );
    assert_eq!(server.requests.borrow().len(), 3);
    assert!(
        send(&mut app, Action::Skip("a".repeat(64)), &server, 19)
            .offer
            .is_none()
    );
    let mut app = updater(data, &key, true);
    assert!(send(&mut app, Action::Check, &server, 20).offer.is_none());
    assert!(!data.join("update-main/package").exists());
}

#[test]
fn a_download_may_be_revoked_and_skipping_an_edge_build_allows_the_next_commit() {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path();
    let key = key();
    let mut server = mirror(true, &key);
    let open = || {
        Engine::open(
            data.into(),
            installed(Channel::Edge, Target::Linux),
            key.public_key().as_ref().try_into().unwrap(),
            true,
        )
    };
    let mut app = open();
    send(&mut app, Action::Choose(true), &server, 10);
    let canceled = std::cell::Cell::new(false);
    app.run(
        Action::Downloads(true),
        11,
        &server,
        &|| canceled.get(),
        &mut |state| {
            if matches!(state.phase, Phase::Downloading(_)) {
                canceled.set(true)
            }
        },
    );
    assert!(canceled.get());
    assert!(!data.join("update-edge/package").exists());
    send(&mut app, Action::Downloads(false), &server, 12);
    let mut app = open();
    assert_eq!(
        send(&mut app, Action::Daily, &server, 13).phase,
        Phase::Available
    );
    let ready = send(&mut app, Action::Downloads(true), &server, 14);
    assert_eq!(ready.phase, Phase::Ready);
    assert_eq!(ready.offer.unwrap().label, "1.2.3-edge.1 · aaaaaaa");
    assert_eq!(
        server.requests.borrow()[0],
        "https://raw.githubusercontent.com/specialnormal/Find3r/desktop-updates/edge.json"
    );
    send(&mut app, Action::Skip("a".repeat(64)), &server, 15);
    let mut app = open();
    let skipped = send(&mut app, Action::Daily, &server, DAY + 15);
    assert!(skipped.offer.is_none());
    let mut next = manifest(true);
    next["commit"] = json!("c".repeat(64));
    next["tag"] = json!("edge-20261228-ccccccc");
    next["sequence"] = json!(43);
    for file in next["files"].as_array_mut().unwrap() {
        file["sha256"] = json!(hex(ring::digest::digest(
            &ring::digest::SHA256,
            &server.archive
        )
        .as_ref()));
    }
    server.document = signed(&key, &next);
    assert_eq!(
        send(&mut app, Action::Daily, &server, 2 * DAY + 15).phase,
        Phase::Ready
    );
    let snapshot = send(&mut app, Action::Check, &mirror(true, &key), 2 * DAY + 16);
    assert_eq!(snapshot.issue, Some(Issue::Invalid));
    assert_eq!(snapshot.offer.unwrap().label, "1.2.3-edge.1 · ccccccc");
    assert!(!send(&mut app, Action::Choose(false), &server, 2 * DAY + 17).downloads);
}

#[test]
fn an_untrusted_address_never_reaches_the_transport() {
    for address in [
        "http://raw.githubusercontent.com/specialnormal/Find3r/desktop-updates/main.json",
        "https://user@github.com/specialnormal/Find3r/releases/download/v1/a",
        "https://github.com:444/specialnormal/Find3r/releases/download/v1/a",
        "https://raw.githubusercontent.com/specialnormal/Find3r/main/file",
        "https://github.com.example.com/specialnormal/Find3r/releases/download/v1/a",
        "https://github.com/elsewhere/Find3r/releases/download/v1/a",
        "https://release-assets.githubusercontent.com/content",
        "https://github.com/specialnormal/Find3r/releases/download/v1/a?trace=1",
    ] {
        assert_eq!(
            network::Github.get(address, 1, &|| false, &mut |_| panic!()),
            Err(Issue::Invalid)
        );
    }
}

#[test]
#[ignore = "live verification of the immutable signed Mac download, requested explicitly"]
fn reads_the_public_package_through_the_production_client() {
    let mut digest = ring::digest::Context::new(&ring::digest::SHA256);
    let mut size = 0;
    network::Github.get("https://github.com/specialnormal/Find3r/releases/download/v0.8.1/Find3r-0.8.1-macos-arm64.zip",
        40_149_901, &|| false, &mut |chunk|{digest.update(chunk);size+=chunk.len();Ok(())}).unwrap();
    assert_eq!(size, 40_149_901);
    assert_eq!(
        hex(digest.finish().as_ref()),
        "f05474cbc4d705813a3a03e2020e33754608b93467c56e9c89979cd10eb44048"
    );
}

fn fixture(build: &Build, path: &Path, content: &str) {
    let (name, files) = match (build.channel, build.target) {
        (Channel::Main, Target::Windows) => (
            "Find3r",
            vec![
                "Find3r.exe",
                "find3r-service.exe",
                "LICENSE",
                "THIRD-PARTY-NOTICES.txt",
            ],
        ),
        (Channel::Edge, Target::Windows) => (
            "Find3r-Edge",
            vec![
                "Find3r-Edge.exe",
                "find3r-service.exe",
                "LICENSE",
                "THIRD-PARTY-NOTICES.txt",
            ],
        ),
        (Channel::Edge, Target::Linux) => (
            "find3r-edge",
            vec![
                "find3r-edge",
                "find3r-service",
                "install.sh",
                "find3r-edge.png",
                "LICENSE",
                "THIRD-PARTY-NOTICES.txt",
            ],
        ),
        (channel, Target::Mac) => (
            if channel == Channel::Main {
                "Find3r.app"
            } else {
                "Find3r-Edge.app"
            },
            vec![
                "Contents/CodeResources",
                "Contents/Info.plist",
                "Contents/_CodeSignature/CodeResources",
                "Contents/MacOS/Find3r",
                "Contents/MacOS/find3r-service",
                "Contents/Resources/Find3r.icns",
                "Contents/Resources/LICENSE",
                "Contents/Resources/THIRD-PARTY-NOTICES.txt",
            ],
        ),
        _ => unreachable!(),
    };
    for name in files.iter().map(|file| path.join(name).join(file)) {
        fs::create_dir_all(name.parent().unwrap()).unwrap();
        fs::write(name, content).unwrap();
    }
}

fn each_install() -> [Build; 5] {
    [
        installed(Channel::Main, Target::Mac),
        installed(Channel::Main, Target::Windows),
        installed(Channel::Edge, Target::Mac),
        installed(Channel::Edge, Target::Windows),
        installed(Channel::Edge, Target::Linux),
    ]
}

#[test]
fn replacement_is_limited_to_the_five_complete_owned_directories() {
    for build in each_install() {
        let test = tempfile::tempdir().unwrap();
        let folder = test.path();
        fixture(&build, folder, "before");
        let layout = Layout::of(&build);
        let root = folder.join(layout.name);
        let app = root.join(layout.window);
        let data = folder.join("data");
        fs::create_dir(&data).unwrap();
        assert_eq!(layout.locate(&app, &data).unwrap(), root);
        assert!(layout.locate(&app, &root.join("profile")).is_err());
        let user = root.join("IMPORTANT.txt");
        fs::write(&user, "mine").unwrap();
        assert_eq!(layout.locate(&app, &data), Err(Issue::Manual));
        assert_eq!(fs::read_to_string(&user).unwrap(), "mine");
        fs::remove_file(&user).unwrap();
        fs::remove_file(root.join(layout.helper)).unwrap();
        assert!(layout.locate(&app, &data).is_err());
    }
}

#[cfg(unix)]
#[test]
fn link_to_an_unrelated_file_is_never_part_of_a_replacement() {
    let build = installed(Channel::Edge, Target::Linux);
    let dir = tempfile::tempdir().unwrap();
    fixture(&build, dir.path(), "before");
    let root = dir.path().join("find3r-edge");
    fs::remove_file(root.join("LICENSE")).unwrap();
    std::os::unix::fs::symlink(root.join("install.sh"), root.join("LICENSE")).unwrap();
    assert_eq!(Layout::of(&build).check(&root), Err(Issue::Manual));
}

#[test]
fn a_failed_relaunch_rolls_back_the_pair_and_a_healthy_start_commits_it_without_touching_data() {
    for build in each_install() {
        let dir = tempfile::tempdir().unwrap();
        let parent = dir.path();
        let layout = Layout::of(&build);
        let root = parent.join(layout.name);
        let data = parent.join("data");
        fs::create_dir(&data).unwrap();
        let db = data.join("find3r.db");
        fs::write(&db, "my remotes").unwrap();
        fixture(&build, parent, "old");
        let transaction = Transaction::open(layout, &root).unwrap();
        assert!(Transaction::open(layout, &root).is_err());
        for success in [false, true] {
            let stage = tempfile::tempdir_in(transaction.folder()).unwrap();
            fixture(&build, stage.path(), "new");
            let result = transaction.replace(&stage.path().join(layout.name), |app| {
                assert_eq!(fs::read_to_string(app).unwrap(), "new");
                assert_eq!(fs::read_to_string(root.join(layout.helper)).unwrap(), "new");
                assert_eq!(
                    fs::read_to_string(transaction.folder().join("previous").join(layout.window))
                        .unwrap(),
                    "old"
                );
                success
            });
            assert_eq!(result, if success { Ok(()) } else { Err(Issue::Start) });
            let expected = if success { "new" } else { "old" };
            assert_eq!(
                fs::read_to_string(root.join(layout.window)).unwrap(),
                expected
            );
            assert_eq!(
                fs::read_to_string(root.join(layout.helper)).unwrap(),
                expected
            );
            assert_eq!(fs::read_to_string(&db).unwrap(), "my remotes");
            assert!(!transaction.folder().join("previous").exists());
        }
    }
}

#[test]
fn a_backup_that_could_not_be_removed_holds_up_no_later_update() {
    for build in each_install() {
        let dir = tempfile::tempdir().unwrap();
        let layout = Layout::of(&build);
        let root = dir.path().join(layout.name);
        fixture(&build, dir.path(), "new");
        let folder = transaction::workspace(layout, &root).unwrap();
        let (previous, journal) = (folder.join("previous"), folder.join("pending"));
        let open = || Transaction::open(layout, &root).map(drop);

        // Until the new app has opened, the old one is all there is.
        fixture(&build, &folder, "old");
        fs::rename(folder.join(layout.name), &previous).unwrap();
        fs::write(
            &journal,
            "Installing. Keep previous until the new app opens.\n",
        )
        .unwrap();
        assert_eq!(open(), Err(Issue::Manual));
        assert!(previous.join(layout.window).exists());

        // A window of the old app was still open, and only a part of it could go.
        fs::write(&journal, "Started. The backup can now be removed.\n").unwrap();
        fs::remove_file(previous.join(layout.helper)).unwrap();
        fs::write(previous.join("trip.jpg"), "mine").unwrap();
        assert!(open().is_err());
        assert_eq!(
            fs::read_to_string(previous.join("trip.jpg")).unwrap(),
            "mine"
        );
        fs::remove_file(previous.join("trip.jpg")).unwrap();

        // An empty folder where one of our files was is not ours either.
        fs::create_dir(previous.join(layout.helper)).unwrap();
        assert!(open().is_err());
        assert!(previous.join(layout.helper).is_dir() && previous.join(layout.window).exists());
        fs::remove_dir(previous.join(layout.helper)).unwrap();
        assert_eq!(open(), Ok(()));
        assert!(!previous.exists() && !journal.exists());
        assert_eq!(fs::read_to_string(root.join(layout.window)).unwrap(), "new");
    }
}

#[test]
fn an_incomplete_backup_or_a_late_user_file_never_gets_overwritten() {
    let dir = tempfile::tempdir().unwrap();
    let build = installed(Channel::Edge, Target::Linux);
    fixture(&build, dir.path(), "old");
    let layout = Layout::of(&build);
    let root = dir.path().join(layout.name);
    let transaction = Transaction::open(layout, &root).unwrap();
    let stage = tempfile::tempdir_in(transaction.folder()).unwrap();
    fixture(&build, stage.path(), "new");
    let replace = || transaction.replace(&stage.path().join(layout.name), |_| panic!("not safe"));
    let addition = root.join("trip.jpg");
    fs::write(&addition, "mine").unwrap();
    assert!(replace().is_err());
    assert_eq!(fs::read_to_string(&addition).unwrap(), "mine");
    fs::remove_file(addition).unwrap();
    let previous = transaction.folder().join("previous");
    fs::create_dir(&previous).unwrap();
    fs::write(previous.join("document"), "only copy").unwrap();
    assert!(replace().is_err());
    assert_eq!(
        fs::read_to_string(previous.join("document")).unwrap(),
        "only copy"
    );
    assert_eq!(fs::read_to_string(root.join(layout.window)).unwrap(), "old");
}

#[cfg(target_os = "macos")]
#[test]
fn a_mac_installer_locks_its_own_app_and_cleans_up_on_cancellation() {
    use std::os::unix::fs::PermissionsExt;
    for channel in [Channel::Main, Channel::Edge] {
        let build = installed(channel, Target::Mac);
        let layout = Layout::of(&build);
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().join("data");
        let root = dir.path().join(layout.name);
        fixture(&build, dir.path(), "installed");
        let workspace = transaction::workspace(layout, &root).unwrap();
        let other = workspace.join("apply-0123456789abcdefghijklmn");
        storage::create_dir(&other).unwrap();
        fs::write(other.join("mine"), "keep").unwrap();
        let copy = workspace.join("apply-9876543210abcdefghijklmn");
        storage::create_dir(&copy).unwrap();
        fixture(&build, &copy, "installed");
        let exe = copy.join(layout.name).join(layout.window);
        let open = |path: &Path| install::Installer::open(layout, path, &data);
        assert!(open(&root.join(layout.window)).is_err());
        assert!(open(&copy).is_err());
        fs::set_permissions(&copy, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(open(&exe).is_err());
        fs::set_permissions(&copy, fs::Permissions::from_mode(0o700)).unwrap();
        let extra = copy.join("notes");
        fs::write(&extra, "keep").unwrap();
        assert!(open(&exe).is_err());
        assert_eq!(fs::read_to_string(&extra).unwrap(), "keep");
        fs::remove_file(extra).unwrap();
        fs::write(&exe, "different").unwrap();
        assert!(open(&exe).is_err());
        assert_eq!(fs::read_to_string(&exe).unwrap(), "different");
        fs::write(&exe, "installed").unwrap();
        let installer = open(&exe).unwrap();
        assert!(Transaction::open(layout, &root).is_err());
        assert!(exe.exists());
        drop(installer);
        assert!(!copy.exists());
        assert_eq!(fs::read_to_string(other.join("mine")).unwrap(), "keep");
        assert_eq!(
            fs::read_to_string(root.join(layout.window)).unwrap(),
            "installed"
        );
        assert!(Transaction::open(layout, &root).is_ok());
    }
}

#[cfg(target_os = "macos")]
#[test]
fn a_mac_installer_refuses_a_link_and_leaves_a_changed_copy_alone() {
    let build = installed(Channel::Main, Target::Mac);
    let layout = Layout::of(&build);
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().join("data");
    fixture(&build, dir.path(), "installed");
    let workspace = transaction::workspace(layout, &dir.path().join(layout.name)).unwrap();
    let copy = workspace.join("apply-9876543210abcdefghijklmn");
    let alias = workspace.join("apply-0123456789abcdefghijklmn");
    storage::create_dir(&copy).unwrap();
    fixture(&build, &copy, "installed");
    std::os::unix::fs::symlink(&copy, &alias).unwrap();
    let window = |dir: &Path| dir.join(layout.name).join(layout.window);
    assert!(install::Installer::open(layout, &window(&alias), &data).is_err());
    let installer = install::Installer::open(layout, &window(&copy), &data).unwrap();
    let late = copy.join(layout.name).join("notes");
    fs::write(&late, "mine").unwrap();
    drop(installer);
    assert_eq!(fs::read_to_string(late).unwrap(), "mine");
    assert!(window(&copy).exists());
}

#[cfg(target_os = "linux")]
#[test]
fn the_real_unpacker_refuses_links_and_extras_before_installing() {
    let dir = tempfile::tempdir().unwrap();
    let build = installed(Channel::Edge, Target::Linux);
    let layout = Layout::of(&build);
    let base = dir.path();
    fixture(&build, base, "content");
    for run in 0..3 {
        let work = tempfile::tempdir_in(base).unwrap();
        match run {
            1 => fs::write(base.join("extra"), "private").unwrap(),
            2 => {
                fs::remove_file(base.join("extra")).unwrap();
                fs::remove_file(base.join("find3r-edge/install.sh")).unwrap();
                std::os::unix::fs::symlink("../not-a-script", base.join("find3r-edge/install.sh"))
                    .unwrap();
            }
            _ => {}
        }
        let mut command = std::process::Command::new("/usr/bin/tar");
        command
            .current_dir(base)
            .arg("-czf")
            .arg(work.path().join("package"))
            .arg("find3r-edge");
        if run == 1 {
            command.arg("extra");
        }
        assert!(command.status().unwrap().success());
        let result = package::unpack(layout, work.path());
        if run == 0 {
            let folder = result.unwrap();
            assert_eq!(
                fs::read_to_string(folder.join("find3r-service")).unwrap(),
                "content"
            );
        } else {
            assert!(result.is_err());
            assert!(!work.path().join("unpacked").exists());
        }
    }
}

#[test]
fn the_signed_feed_must_match_the_windows_build_identity_and_each_public_key_is_distinct() {
    let main = installed(Channel::Main, Target::Windows);
    let edge = installed(Channel::Edge, Target::Windows);
    assert_ne!(main.pin().unwrap(), edge.pin().unwrap());
    assert_eq!(main.helper_version(), "1.2.2");
    assert_eq!(edge.helper_version(), "1.2.3");
    assert_eq!(edge.label(), "1.2.3-edge.1 · bbbbbbb");
    assert_eq!(main.label(), "1.2.2");
    assert!(Build::from_env("main", "1.2.3-edge.1", "1", &main.commit, Target::Windows).is_none());
    assert!(Build::from_env("main", "1.2.3", "1", &main.commit, Target::Linux).is_none());
    assert!(Build::from_env("edge", "1.2.3-edge.1", "0", &main.commit, Target::Linux).is_none());
    assert!(Build::from_env("edge", "1.2.3-edge.1", "1", "wrong", Target::Linux).is_none());
    assert_eq!(
        Build::from_env("main", "1.2.2", "40", &main.commit, Target::Windows).unwrap(),
        main
    );
}

#[test]
#[ignore = "run against a packaged download on the corresponding operating system"]
fn unpacked_release_proves_its_helper_version_and_native_policy() {
    let archive = std::env::var_os("FIND3R_TEST_ARCHIVE").unwrap();
    let archive = Path::new(&archive);
    let edge = archive
        .file_name()
        .unwrap()
        .to_string_lossy()
        .to_lowercase()
        .contains("edge");
    let target = if cfg!(target_os = "macos") {
        Target::Mac
    } else if cfg!(windows) {
        Target::Windows
    } else {
        Target::Linux
    };
    let mut build = installed(if edge { Channel::Edge } else { Channel::Main }, target);
    build.version = std::env::var("FIND3R_TEST_VERSION").unwrap();
    let layout = Layout::of(&build);
    let dir = tempfile::tempdir().unwrap();
    fs::copy(archive, dir.path().join("package")).unwrap();
    let staged = package::unpack(layout, dir.path()).unwrap();
    if std::env::var_os("FIND3R_TEST_BUILD").is_some() {
        let mut expected =
            Build::compiled().expect("a release window must have its channel and commit");
        assert_eq!(
            (&expected.version, expected.channel, expected.target),
            (&build.version, build.channel, target)
        );
        package::verify(&staged, &expected).unwrap();
        expected.sequence = expected.sequence.saturating_sub(1);
        assert!(package::verify(&staged, &expected).is_err());
    } else {
        package::probe(&staged, &build).unwrap();
    }
    #[cfg(target_os = "macos")]
    {
        let exe = staged.join(layout.window);
        let data = dir.path().join("unused");
        let mut release = package::describe(&exe).unwrap();
        assert_eq!(
            (&release.version, release.channel, release.target),
            (&build.version, build.channel, target)
        );
        install::check_runner(&release, &exe, &data).unwrap();
        release.sequence = release.sequence.saturating_sub(1);
        assert!(install::check_runner(&release, &exe, &data).is_err());
        assert!(!data.exists());
        let workspace = staged.with_file_name(format!(".{}.update", layout.name));
        let files = fs::read_dir(workspace)
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect::<Vec<_>>();
        assert_eq!(files, ["lock"]);
        package::probe(&staged, &build).unwrap();
    }
    build.version = "9.9.9".to_owned();
    assert!(package::probe(&staged, &build).is_err());
}

#[cfg(unix)]
#[test]
fn restart_requires_a_child_handshake_and_closed_parent_input() {
    use std::process::{Command, Stdio};
    use std::time::Duration;
    for (script, success) in [
        ("echo stale", false),
        ("exit 1", false),
        ("echo ready", true),
        ("sleep 0.2", false),
    ] {
        let mut process = Command::new("/bin/sh")
            .args(["-c", script])
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        assert_eq!(
            install::signal(&mut process, Duration::from_millis(130)).is_ok(),
            success
        );
        process.wait().unwrap();
    }
    for (text, go) in [
        ("restart", true),
        ("", false),
        ("restart again", false),
        ("restart\n", false),
    ] {
        assert_eq!(install::approved(text.as_bytes()), go);
    }
}

#[test]
fn stale_permissions_never_start_a_check_or_download_and_failed_consent_is_not_remembered() {
    let dir = tempfile::tempdir().unwrap();
    let signer = key();
    let server = mirror(false, &signer);
    let mut app = updater(dir.path(), &signer, true);
    for (event, now) in [
        (Action::Choose(true), 1),
        (Action::Downloads(true), 2),
        (Action::Check, 3),
    ] {
        app.run(event, now, &server, &|| true, &mut |_| {});
    }
    assert!(server.requests.borrow().is_empty());
    let state = send(&mut app, Action::Choose(false), &server, 4);
    assert!(!state.downloads && state.offer.is_none());

    // Simulate an unwritable preference. A failed grant cannot silently get used on a later check.
    let blocked = dir.path().join("not-a-folder");
    std::fs::write(&blocked, b"test").unwrap();
    let mut app = updater(&blocked, &signer, true);
    let state = send(&mut app, Action::Choose(true), &server, 5);
    assert_eq!(state.issue, Some(Issue::Disk));
    assert_ne!(state.automatic, Some(true));
    std::fs::remove_file(&blocked).unwrap();
    std::fs::create_dir(&blocked).unwrap();
    send(&mut app, Action::Daily, &server, 6);
    assert!(server.requests.borrow().is_empty());
}

#[test]
fn a_disappearing_runner_still_identifies_the_original_window_for_rollback() {
    let dir = tempfile::tempdir().unwrap();
    let runner = dir
        .path()
        .join("apply-1234567890abcdefghijklmn".to_string() + std::env::consts::EXE_SUFFIX);
    let installed = dir.path().join("installed");
    fs::write(&runner, b"original").unwrap();
    fs::copy(&runner, &installed).unwrap();
    let original = install::fingerprint(&runner).unwrap();
    fs::remove_file(&runner).unwrap();
    assert!(install::restored(&installed, &original));
    fs::write(&installed, b"unexpected").unwrap();
    assert!(!install::restored(&installed, &original));
    assert!(install::runner_name(runner.file_name().unwrap()));
    for file in [
        "apply-",
        "apply-../previous",
        "../apply-1234567890abcdefghijklmn",
        "other",
        "apply-1234567890abcdefghijklmn.any",
        "apply-1234567890abcdefghijklmn/..",
    ] {
        assert!(!install::runner_name(file.as_ref()), "{file}");
    }
}

#[test]
fn commands_select_only_the_displayed_release_and_its_cache_is_retired_after_installation() {
    let dir = tempfile::tempdir().unwrap();
    let key = key();
    let server = mirror(false, &key);
    let mut engine = updater(dir.path(), &key, true);
    let offered = send(&mut engine, Action::Check, &server, 1).offer.unwrap();
    let stale = "c".repeat(64);
    assert_eq!(
        send(&mut engine, Action::Download(stale.clone()), &server, 2).phase,
        Phase::Available
    );
    assert!(
        send(&mut engine, Action::Skip(stale), &server, 3)
            .offer
            .is_some()
    );
    assert_eq!(server.requests.borrow().len(), 1);
    let package = dir.path().join("update-main/package");
    let ready = send(&mut engine, Action::Download(offered.commit), &server, 4);
    assert_eq!(ready.phase, Phase::Ready);
    assert!(package.exists());
    let pin: [u8; 32] = key.public_key().as_ref().try_into().unwrap();
    let installed = installed(Channel::Main, Target::Mac)
        .discover(&server.document, &pin)
        .unwrap()
        .unwrap()
        .build;
    let mut newer = Engine::open(dir.path().into(), installed, pin, true);
    assert!(send(&mut newer, Action::Daily, &server, 5).offer.is_none());
    assert!(!package.exists());
    assert_eq!(server.requests.borrow().len(), 2);
}

#[test]
fn revoking_consent_then_quitting_during_a_stalled_request_keeps_the_choice() {
    use std::time::Duration;
    struct Stalled(mpsc::Sender<()>);
    impl Source for Stalled {
        fn get(
            &self,
            _: &str,
            _: u64,
            stopped: &dyn Fn() -> bool,
            _: &mut dyn FnMut(&[u8]) -> Result<()>,
        ) -> Result<()> {
            network::transfer(stopped, async {
                self.0.send(()).unwrap();
                tokio::time::sleep(Duration::from_secs(10)).await;
                Err(Issue::Unreachable)
            })
        }
    }

    for (action, checks) in [
        (Action::Choose(false), false),
        (Action::Downloads(false), true),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let signer = key();
        let mut app = updater(dir.path(), &signer, true);
        let source = mirror(false, &signer);
        send(&mut app, Action::Choose(true), &source, 1);
        assert!(send(&mut app, Action::Downloads(true), &source, 2).downloads);
        let (began, ready) = mpsc::channel();
        let (worker, _states) = Worker::launch(move || app, Stalled(began)).unwrap();
        worker.send(Action::Check);
        ready.recv_timeout(Duration::from_secs(5)).unwrap();
        worker.send(action);
        drop(worker);
        let saved = storage::Preference::recall(dir.path());
        assert_eq!(saved.automatic, Some(checks));
        assert!(!saved.downloads);
    }
}

#[test]
fn restart_reclaims_only_an_abandoned_partial_download() {
    let dir = tempfile::tempdir().unwrap();
    let key = key();
    let server = mirror(false, &key);
    let mut app = updater(dir.path(), &key, true);
    send(&mut app, Action::Check, &server, 1);
    let folder = storage::folder(dir.path(), Channel::Main).unwrap();
    let part = folder.join("download.part");
    let other = folder.join("other.part");
    fs::write(&part, "partial").unwrap();
    fs::write(&other, "keep").unwrap();
    let active = fs::File::open(&part).unwrap();
    active.try_lock().unwrap();
    updater(dir.path(), &key, true);
    assert!(part.exists());
    // A concurrent process launch on macOS can briefly keep the lock alive after close.
    active.unlock().unwrap();
    drop(active);
    updater(dir.path(), &key, true);
    assert!(!part.exists());
    assert_eq!(fs::read_to_string(other).unwrap(), "keep");
}
