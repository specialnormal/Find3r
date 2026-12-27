//! A pretend `HelperRpc` over objects in memory. It follows the contract's shapes and its
//! rules about revisions, watching and manifests. It is not a second implementation of S3.
use crate::{
    shelf::{self, NOW},
    world::{self, World},
};
use find3r_gpui::state::place::{decode, encode};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    path::PathBuf,
};

pub const NAS: &str = "0b9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d11";
const CLOUD: &str = "1c9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d22";
const BROKEN: &str = "2d9f2c5e-6d0a-4c57-9a53-0f3c3c1a7d33";
/// Rows loaded per tick, and where loading pauses.
const STEP: usize = 5_000;
const PAUSE: usize = 100_000;

pub enum Answer {
    Now(Value),
    Fail(Value),
    /// Kept open. `advance` produces its values.
    Stream(Flow),
}
pub enum Flow {
    Watch(String),
    Jobs,
    Plan(Vec<Value>),
    /// A provider that never answers.
    Silence,
}

struct Listing {
    target: Value,
    /// What the parity check recorded for it, from the stage it is in on.
    stage: Vec<Value>,
    /// Everything at the provider, in its order. Only `loaded` of it has been read.
    source: Vec<Value>,
    loaded: usize,
    limit: usize,
    /// Positions in `source` after filter and sort.
    view: Vec<usize>,
    group: Vec<(String, usize)>,
    now: i64,
    revision: u64,
    arrangement: Value,
    sent: u64,
    change: u64,
    /// No room for more rows, until another listing closes.
    crowded: bool,
    /// The phase of rows that are a copy from an earlier look.
    copy: Option<String>,
}

struct Work {
    job: Value,
    request: Value,
    tick: u32,
    conflict: Vec<Value>,
}

pub struct Demo {
    /// Only for the parity check.
    world: Option<World>,
    desk: Value,
    /// What the window is told about its helper.
    status: Value,
    /// What is known about newer versions, and what github.com would say.
    update: Value,
    latest: Value,
    report: Value,
    /// What was told of panics.
    panic: Vec<Value>,
    /// The size of the cache, or null.
    kept: Value,
    /// What was asked for since the last look, by meaning.
    done: Vec<Value>,
    /// Remotes whose buckets were listed before.
    listed: BTreeSet<String>,
    now: i64,
    remote: Vec<Value>,
    object: BTreeMap<(String, String), (u64, i64)>,
    listing: HashMap<String, Listing>,
    manifest: HashMap<String, Vec<String>>,
    work: Vec<Work>,
    /// Every answer to a conflict, for tests.
    answer: Vec<Value>,
    /// Every folder opened, and those that cannot be, for tests.
    opened: Vec<Value>,
    refused: Vec<Value>,
    /// How often someone else changes an object between its description and its copy, and its size then, for tests.
    race: (u64, u64),
    /// How many of the next calls with this name fail, for tests.
    fault: (String, u64),
    /// The one bucket that every remote had when it was seen last, for tests.
    recall: Option<String>,
    emptied: bool,
    denied: bool,
    /// Folders opened from now on show a copy first, in this phase, for tests.
    copy: Option<String>,
    change: u64,
    next: u64,
}

fn moment(epoch: i64) -> Value {
    let day = epoch / 86_400_000;
    json!({"epoch":epoch,"label":format!("{} Dec 2026 at {:02}:{:02}", 1 + day % 28, epoch / 3_600_000 % 24, epoch / 60_000 % 60)})
}
fn text(value: &Value) -> String {
    value.as_str().unwrap_or_default().to_owned()
}
/// A folder or an object as a person reads it, from its bucket on.
fn path(bucket: &Value, key: &str) -> String {
    format!("{}/{}", text(bucket), decode(key))
}
fn act(act: &str, mut item: Vec<String>, target: Value) -> Value {
    item.sort();
    json!({"act":act,"item":item,"target":target})
}
fn label(name: &str) -> &'static str {
    match name.rsplit_once('.').map(|(_, extension)| extension) {
        Some("jpg") => "JPEG image",
        Some("gif") => "GIF image",
        Some("pdf") => "PDF document",
        Some("txt" | "log") => "Plain text",
        Some("mp4") => "MPEG-4 movie",
        Some("zip") => "ZIP archive",
        _ => "Document",
    }
}

impl Demo {
    pub fn new() -> Self {
        let setting = |id: &str, name: &str, endpoint: &str| json!({"id":id,"name":name,"provider":"minio","endpoint":endpoint,"region":"us-east-1","addressing":"path","bucket":[]});
        let mut demo = Self {
            world: None,
            desk: json!({"place":null,"look":{"view":"list","field":"name","order":"ascending","group":"none","iconSize":"medium","itemInfo":true,"detail":true}}),
            status: json!({"version":"0.0.0","host":"desktop","keySource":"data-file","warning":["keychain-unavailable"],"timeZone":"Asia/Bangkok"}),
            // The user has already said no, so that nothing asks in the pictures of everything else.
            update: json!({"enabled":true,"automatic":false,"state":null,"latest":null,"checked":null}),
            latest: json!({"state":"newest","latest":null}),
            report: json!({"state":"on","notice":false}),
            panic: Vec::new(),
            kept: json!(48_000_000),
            done: Vec::new(),
            listed: BTreeSet::new(),
            now: NOW,
            remote: vec![
                json!({"state":"ready","id":NAS,"setting":setting(NAS,"Home NAS","http://nas.local:9000"),"hasSecret":true,"warning":["plain-http"]}),
                json!({"state":"ready","id":CLOUD,"setting":setting(CLOUD,"คลังเอกสารสำนักงานใหญ่ประจำปีงบประมาณ","https://s3.example.com"),"hasSecret":true,"warning":[]}),
                json!({"state":"broken","id":BROKEN,"detail":"The stored document could not be unsealed."}),
            ],
            object: BTreeMap::new(),
            listing: HashMap::new(),
            manifest: HashMap::new(),
            work: Vec::new(),
            answer: Vec::new(),
            opened: Vec::new(),
            refused: Vec::new(),
            race: (0, 0),
            fault: (String::new(), 0),
            recall: None,
            emptied: false,
            denied: false,
            copy: None,
            change: 1,
            next: 0,
        };
        let name = [
            "2026/may/IMG_0001.jpg",
            "2026/may/IMG_0002.jpg",
            "2026/june/beach.jpg",
            "รายงานสรุปผลการดำเนินงานประจำไตรมาสที่สี่ของสำนักงานใหญ่กรุงเทพมหานคร ฉบับแก้ไขครั้งสุดท้าย.pdf",
            "a-very-long-latin-file-name-that-goes-on-and-on-until-it-cannot-possibly-fit-in-any-column-final-v2.pdf",
            "โฟลเดอร์รูปภาพที่มีชื่อยาวมากจนล้นช่องแสดงผล/ภาพ.jpg",
            "sunset.jpg",
            "notes.txt",
            "movie.mp4",
            "backup.zip",
            "empty",
            "10 ten.txt",
            "9 nine.txt",
            "install.command",
        ];
        for (at, name) in name.iter().enumerate() {
            let size = [0, 812, 48_300, 5_242_880, 2_147_483_648][at % 5];
            demo.object.insert(
                ("photo".into(), encode(name)),
                (size, 1_790_000_000_000 + at as i64 * 7_300_000),
            );
        }
        for at in 0..120_000_u64 {
            demo.object.insert(
                ("huge".into(), format!("log-{at:06}.log")),
                (at * 37 % 90_000, 1_780_000_000_000 + at as i64 * 60_000),
            );
        }
        for at in 0..3 {
            demo.object.insert(
                ("backup".into(), format!("disk-{at}.zip")),
                (900, 1_785_000_000_000),
            );
        }
        demo
    }

    /// The same objects with nothing to warn about.
    pub fn healthy() -> Self {
        let mut demo = Self::new();
        demo.status["keySource"] = json!("keychain");
        demo.status["warning"] = json!([]);
        demo.remote.retain(|remote| remote["state"] == "ready");
        for remote in &mut demo.remote {
            remote["warning"] = json!([]);
        }
        demo.remote[0]["setting"]["endpoint"] = json!("https://nas.local:9000");
        demo
    }

    /// The parity check's server. Its rows and their order were recorded, and its jobs stand still.
    pub fn of(world: World) -> Self {
        let mut demo = Self::new();
        demo.object = world
            .row()
            .map(|(bucket, row)| {
                let size = row["size"].as_u64().unwrap_or(0);
                let epoch = row["modified"]["epoch"].as_i64().unwrap_or(0);
                ((text(bucket), text(&row["key"])), (size, epoch))
            })
            .collect();
        demo.remote = world.remote();
        demo.desk = world.desk.clone();
        demo.work = world
            .job
            .iter()
            .map(|job| Work {
                job: job.clone(),
                request: Value::Null,
                tick: 0,
                conflict: Vec::new(),
            })
            .collect();
        demo.world = Some(world);
        demo
    }

    /// The last acts. The window reads again after every change by itself, so reads beside a change are not told.
    fn told(&mut self) -> Value {
        let mut done = std::mem::take(&mut self.done);
        let read = |one: &Value| matches!(one["act"].as_str(), Some("reload" | "reload-bucket"));
        if done.iter().any(|one| !read(one)) {
            done.retain(|one| !read(one));
        }
        json!(done)
    }
    fn remote_name(&self, id: &Value) -> Vec<String> {
        let own = self.remote.iter().find(|remote| remote["id"] == *id);
        own.map(|remote| text(&remote["setting"]["name"]))
            .into_iter()
            .collect()
    }
    fn job_name(&self, id: &str) -> Vec<String> {
        let own = self.work.iter().find(|work| work.job["jobId"] == id);
        own.map(|work| text(&work.job["label"]))
            .into_iter()
            .collect()
    }
    /// What a started job is about.
    fn started(&self, id: &str) -> Option<Value> {
        let request = &self
            .work
            .iter()
            .find(|work| work.job["jobId"] == id)?
            .request;
        let list = |value: &Value| -> Vec<String> {
            value.as_array().into_iter().flatten().map(text).collect()
        };
        let place = |place: &Value| json!(path(&place["bucket"], &text(&place["prefix"])));
        let source = &request["source"];
        let item = || {
            let key = self.chosen(&source["selection"]);
            key.iter().map(|key| path(&source["bucket"], key)).collect()
        };
        Some(match request["_tag"].as_str()? {
            "Copy" => act("copy", item(), place(&request["target"])),
            "Move" => act("move", item(), place(&request["target"])),
            "Delete" => act("delete", item(), Value::Null),
            "DownloadPath" => act("download", item(), Value::Null),
            "Rename" => {
                let old = path(&source["bucket"], &text(&source["key"]));
                act("rename", vec![old], request["name"].clone())
            }
            _ => {
                let name = |path: String| {
                    let name = called(&path).to_owned();
                    let slash = if PathBuf::from(&path).is_dir() {
                        "/"
                    } else {
                        ""
                    };
                    name + slash
                };
                let name = list(&request["path"]).into_iter().map(name).collect();
                act("upload", name, place(&request["target"]))
            }
        })
    }

    fn id(&mut self) -> String {
        self.next += 1;
        format!("00000000-0000-4000-8000-{:012}", self.next)
    }

    /// The rows of a folder, or of everything that begins with the start of a search.
    fn source(&self, target: &Value) -> Vec<Value> {
        let bucket = text(&target["location"]["bucket"]);
        if target["_tag"] != "Search" {
            return self.read(&bucket, &text(&target["location"]["prefix"]));
        }
        let start = text(&target["start"]);
        self.object
            .range((bucket.clone(), start.clone())..)
            .take_while(|((at, key), _)| *at == bucket && key.starts_with(&start))
            .map(|((_, key), (size, epoch))| {
                let name = decode(key.rsplit('/').next().unwrap_or_default());
                json!({"kind":"object","key":key,"label":label(&name),"name":name,"addressable":true,"size":size,"modified":moment(*epoch)})
            })
            .collect()
    }
    fn read(&self, bucket: &str, prefix: &str) -> Vec<Value> {
        let mut row: Vec<Value> = Vec::new();
        for ((_, key), (size, epoch)) in self
            .object
            .range((bucket.to_owned(), prefix.to_owned())..)
            .take_while(|((at, key), _)| at == bucket && key.starts_with(prefix))
        {
            let rest = &key[prefix.len()..];
            if rest.is_empty() {
                continue;
            }
            if let Some((folder, _)) = rest.split_once('/') {
                let key = format!("{prefix}{folder}/");
                if row.last().is_none_or(|last| last["key"] != key.as_str()) {
                    row.push(
                        json!({"kind":"folder","key":key,"name":decode(folder),"addressable":true}),
                    );
                }
            } else {
                let name = decode(rest);
                row.push(json!({"kind":"object","key":key,"label":label(&name),"name":name,"addressable":true,"size":size,"modified":moment(*epoch)}));
            }
        }
        row
    }

    fn open(&mut self, target: Value, arrangement: Value) -> Value {
        let stage = self.world.as_ref().map(|world| world.stage(&target));
        let source = match &stage {
            Some(_) => Vec::new(),
            None => self.source(&target),
        };
        let id = self.id();
        let mut listing = Listing {
            target,
            stage: stage.unwrap_or_default(),
            loaded: source.len().min(1_000),
            source,
            limit: PAUSE,
            view: Vec::new(),
            group: Vec::new(),
            now: self.now,
            revision: 0,
            arrangement,
            sent: 0,
            change: 1,
            crowded: false,
            copy: self.copy.clone(),
        };
        listing.arrange();
        let value = listing.value(&id);
        self.listing.insert(id, listing);
        value
    }

    /// The keys that a person selected, folders as such.
    fn chosen(&self, selection: &Value) -> Vec<String> {
        let list = |value: &Value| -> Vec<String> {
            value.as_array().into_iter().flatten().map(text).collect()
        };
        if selection["_tag"] != "Manifest" {
            return list(&selection["key"]);
        }
        let except = list(&selection["except"]);
        let all = self.manifest.get(&text(&selection["manifestId"]));
        all.into_iter()
            .flatten()
            .filter(|key| !except.contains(key))
            .cloned()
            .collect()
    }
    fn picked(&self, source: &Value) -> Vec<String> {
        let bucket = text(&source["bucket"]);
        self.chosen(&source["selection"])
            .iter()
            .flat_map(|key| {
                self.object
                    .range((bucket.clone(), key.clone())..)
                    .take_while(|((at, found), _)| {
                        *at == bucket
                            && if key.ends_with('/') {
                                found.starts_with(key)
                            } else {
                                found == key
                            }
                    })
                    .map(|((_, key), _)| key.clone())
                    .collect::<Vec<_>>()
            })
            .collect()
    }

    /// Source and target keys of a request.
    fn pair(&self, request: &Value) -> Vec<(String, String)> {
        let source = &request["source"];
        if request["_tag"] == "Rename" {
            let key = text(&source["key"]);
            let body = key.trim_end_matches('/');
            let parent = &body[..body.rfind('/').map_or(0, |at| at + 1)];
            let slash = if key.ends_with('/') { "/" } else { "" };
            let target = format!("{parent}{}{slash}", encode(&text(&request["name"])));
            let bucket = text(&source["bucket"]);
            return self
                .object
                .keys()
                .filter(|(at, found)| {
                    *at == bucket
                        && (*found == key || (!slash.is_empty() && found.starts_with(&key)))
                })
                .map(|(_, found)| (found.clone(), found.replacen(&key, &target, 1)))
                .collect();
        }
        let prefix = text(&request["target"]["prefix"]);
        self.picked(source)
            .into_iter()
            .map(|key| {
                let name = key.rsplit('/').next().unwrap_or_default().to_owned();
                (key, format!("{prefix}{name}"))
            })
            .collect()
    }

    fn plan(&mut self, id: String, request: Value) -> Answer {
        let tag = text(&request["_tag"]);
        let kind = match tag.as_str() {
            "UploadPath" => "upload-path".into(),
            "DownloadPath" => "download-path".into(),
            other => other.to_lowercase(),
        };
        let (count, size, root, conflict) = if tag == "UploadPath" {
            let path = request["path"].as_array().cloned().unwrap_or_default();
            let name = |path: &Value| called(&text(path)).to_owned();
            let root: Vec<_> = path.iter().map(name).collect();
            (path.len(), 1_000_000, root, Vec::new())
        } else {
            let bucket = text(&request["source"]["bucket"]);
            let pair = self.pair(&request);
            let size = |key: &String| {
                self.object
                    .get(&(bucket.clone(), key.clone()))
                    .map_or(0, |found| found.0)
            };
            let total: u64 = pair.iter().map(|(key, _)| size(key)).sum();
            let target = match request["target"]["bucket"].as_str() {
                Some(bucket) => bucket.to_owned(),
                None => bucket.clone(),
            };
            let copying = matches!(tag.as_str(), "Copy" | "Move" | "Rename");
            let conflict: Vec<Value> = pair
                .iter()
                .enumerate()
                .filter(|_| copying)
                .filter_map(|(at, (key, to))| {
                    let found = self.object.get(&(target.clone(), to.clone()))?;
                    Some(json!({"item":at,"name":decode(to),"sourceSize":size(key),"targetSize":found.0,"targetModified":moment(found.1)}))
                })
                .collect();
            // What was chosen and is still there, where a folder is one item.
            let root = match tag.as_str() {
                "Rename" => vec![text(&request["source"]["key"])],
                _ => self.chosen(&request["source"]["selection"]),
            };
            // All matches for a prefix are adjacent. Scanning every pair for every root
            // makes the 30,000-row selection outlast the window's wait for the helper.
            let sources: BTreeSet<_> = pair.iter().map(|(key, _)| key.as_str()).collect();
            let name = root
                .iter()
                .filter(|key| {
                    sources
                        .range(key.as_str()..)
                        .next()
                        .is_some_and(|found| found.starts_with(*key))
                })
                .map(|key| {
                    let key = key.trim_end_matches('/');
                    decode(key.rsplit('/').next().unwrap_or_default())
                })
                .collect();
            (pair.len(), total, name, conflict)
        };
        let label = match root.as_slice() {
            [name] => name.clone(),
            many => format!("{} items", many.len()),
        };
        if count == 0 {
            return Answer::Fail(json!({"_tag":"JobRejected","reason":"empty","detail":""}));
        }
        let notice: &[&str] = match tag.as_str() {
            "Move" => &["race"],
            "Delete" => &["version-kept"],
            _ => &[],
        };
        let plan = json!({"jobId":id,"kind":kind,"count":count,"size":size,"label":label,"rootCount":root.len(),
            "root":root.iter().take(3).collect::<Vec<_>>(),"conflictCount":conflict.len(),
            "conflict":conflict.iter().take(100).collect::<Vec<_>>(),"notice":notice,"expires":moment(1_800_000_000_000)});
        let target = match tag.as_str() {
            "Delete" => Value::Null,
            "DownloadPath" => request["directory"].clone(),
            "Rename" => request["name"].clone(),
            _ => json!(format!(
                "{}/{}",
                text(&request["target"]["bucket"]),
                decode(&text(&request["target"]["prefix"]))
            )),
        };
        let created = 1_795_000_000_000 + self.next as i64;
        self.next += 1;
        let job = json!({"jobId":id,"kind":kind,"state":"planned","phase":"transfer","label":label,"target":target,
            "count":count,"doneCount":0,"skippedCount":0,"failedCount":0,"keptCount":0,"size":size,"doneSize":0,
            "current":null,"conflict":null,"action":[],"detail":null,"created":moment(created),"updated":moment(created)});
        self.work.push(Work {
            job,
            request,
            tick: 0,
            conflict,
        });
        Answer::Stream(Flow::Plan(vec![
            json!({"_tag":"Ready","plan":plan}),
            json!({"_tag":"Counting","count":count,"size":size}),
        ]))
    }

    fn set(&mut self, id: &str, change: impl FnOnce(&mut Work)) -> Answer {
        self.change += 1;
        match self.work.iter_mut().find(|work| work.job["jobId"] == id) {
            Some(work) => {
                change(work);
                Answer::Now(work.job.clone())
            }
            None => Answer::Fail(json!({"_tag":"JobNotFound","jobId":id})),
        }
    }

    fn finish(&mut self, at: usize) {
        let request = self.work[at].request.clone();
        let tag = text(&request["_tag"]);
        match tag.as_str() {
            "UploadPath" => {
                for path in request["path"].as_array().into_iter().flatten().map(text) {
                    let name = called(&path);
                    let key = format!("{}{}", text(&request["target"]["prefix"]), encode(name));
                    self.object.insert(
                        (text(&request["target"]["bucket"]), key),
                        (1_000, 1_795_000_000_000),
                    );
                }
            }
            "DownloadPath" => {}
            _ => {
                let from = text(&request["source"]["bucket"]);
                let to = request["target"]["bucket"]
                    .as_str()
                    .unwrap_or(&from)
                    .to_owned();
                for (key, target) in self.pair(&request) {
                    let old = (from.clone(), key);
                    let Some(object) = self.object.get(&old).copied() else {
                        continue;
                    };
                    if tag != "Copy" {
                        self.object.remove(&old);
                    }
                    if tag != "Delete" {
                        self.object.insert((to.clone(), target), object);
                    }
                }
            }
        }
        self.reload();
        let job = &mut self.work[at].job;
        job["state"] = json!("succeeded");
        job["doneCount"] = job["count"].clone();
        job["doneSize"] = job["size"].clone();
        job["current"] = Value::Null;
        job["action"] = json!(["dismiss"]);
    }

    /// After a change of its own, the helper reads every folder on screen again.
    fn reload(&mut self) {
        let id: Vec<_> = self.listing.keys().cloned().collect();
        for id in id {
            let Some(target) = self.listing.get(&id).map(|one| one.target.clone()) else {
                continue;
            };
            let source = self.source(&target);
            if let Some(listing) = self.listing.get_mut(&id)
                && listing.complete()
                && listing.source != source
            {
                listing.loaded = source.len();
                listing.source = source;
                listing.arrange();
            }
        }
    }

    /// Work that happens by itself.
    pub fn tick(&mut self, watched: &[String]) {
        if self.world.is_some() {
            return;
        }
        for id in watched {
            if let Some(listing) = self.listing.get_mut(id) {
                listing.load();
            }
        }
        for at in 0..self.work.len() {
            if self.work[at].job["state"] != "running" {
                continue;
            }
            self.change += 1;
            let work = &mut self.work[at];
            if let Some(mut conflict) = work.conflict.pop() {
                if conflict["questionId"].is_null() {
                    conflict["questionId"] =
                        json!(format!("00000005-0000-4000-8000-{:012}", self.change));
                }
                work.job["state"] = json!("waiting");
                work.job["conflict"] = conflict;
                work.job["action"] = json!(["resolve", "cancel"]);
                continue;
            }
            work.tick += 1;
            // Downloads linger, so that a test or a person can cancel one.
            let long = if work.job["kind"] == "download-path" {
                60
            } else {
                4
            };
            let (count, size) = (work.job["count"].as_u64(), work.job["size"].as_u64());
            let part = |all: Option<u64>| all.unwrap_or(0) * u64::from(work.tick) / long;
            work.job["doneCount"] = json!(part(count));
            work.job["doneSize"] = json!(part(size));
            work.job["current"] = json!("ภาพถ่ายที่กำลังคัดลอกอยู่ในขณะนี้และมีชื่อยาวมาก.jpg");
            if u64::from(work.tick) >= long {
                self.finish(at);
            }
        }
    }

    /// The next value of a stream, or `None` when there is no news.
    pub fn advance(&mut self, flow: &mut Flow, seen: &mut u64) -> Option<Result<Value, bool>> {
        match flow {
            Flow::Plan(rest) => Some(rest.pop().ok_or(true)),
            Flow::Silence => None,
            Flow::Jobs => {
                if *seen == self.change {
                    return None;
                }
                *seen = self.change;
                Some(Ok(self.work.iter().map(|work| work.job.clone()).collect()))
            }
            Flow::Watch(id) => {
                let Some(listing) = self.listing.get_mut(id) else {
                    return Some(Err(false));
                };
                if listing.sent == listing.change {
                    return None;
                }
                listing.sent = listing.change;
                Some(Ok(listing.value(id)))
            }
        }
    }

    fn info(&self, payload: &Value) -> Option<(String, u64, i64)> {
        let key = text(&payload["key"]);
        let (size, epoch) = self.object.get(&(text(&payload["bucket"]), key.clone()))?;
        Some((decode(key.rsplit('/').next()?), *size, *epoch))
    }
    fn preview(&self, payload: &Value) -> Option<Value> {
        if let Some(world) = &self.world {
            return Some(world.object(&payload["key"])?["preview"].clone());
        }
        let (name, size, epoch) = self.info(payload)?;
        let (kind, content) = match label(&name) {
            "JPEG image" => ("image", "image/jpeg"),
            "GIF image" => ("image", "image/gif"),
            "Plain text" => ("text", "text/plain"),
            "PDF document" => ("pdf", "application/pdf"),
            "MPEG-4 movie" => ("video", "video/mp4"),
            _ => ("none", "application/octet-stream"),
        };
        let automatic = kind == "text" || (kind == "image" && size <= 8 * 1024 * 1024);
        let reference =
            json!({"remoteId":payload["remoteId"],"bucket":payload["bucket"],"key":payload["key"]});
        Some(
            json!({"ref":reference,"name":name,"kind":kind,"contentType":content,"size":size.max(900),"previewSize":size.clamp(900, 512 * 1024),"automatic":automatic,"version":format!("{size} {epoch}")}),
        )
    }
    /// The copy that a preview or another app reads, if the bound allows one.
    fn fetch(&mut self, payload: &Value) -> Option<Answer> {
        let bound = payload["bound"].as_str().unwrap_or("none");
        if bound != "none" && self.race.0 > 0 {
            self.race.0 -= 1;
            let place = (text(&payload["bucket"]), text(&payload["key"]));
            let object = self.object.get_mut(&place)?;
            *object = (self.race.1, object.1 + 1);
        }
        let preview = self.preview(payload)?;
        if bound == "none" {
            let item = path(&payload["bucket"], &text(&payload["key"]));
            self.done.push(act("open-app", vec![item], Value::Null));
        }
        if bound != "none" && payload["version"] != preview["version"] {
            return Some(Answer::Fail(
                json!({"_tag":"ObjectChanged","key":payload["key"]}),
            ));
        }
        let fits = match bound {
            "look" => preview["kind"] != "none",
            "gallery" => preview["automatic"] == true,
            _ => true,
        };
        if !fits {
            return Some(Answer::Fail(
                json!({"_tag":"ProviderError","reason":"too-large","detail":"","status":null}),
            ));
        }
        let recorded = self
            .world
            .as_ref()
            .and_then(|world| world.object(&payload["key"]));
        let side = |side| recorded?["pixel"][side].as_u64();
        let (name, byte) = if preview["contentType"] == "image/gif" {
            ("sample.gif", animation())
        } else if preview["kind"] == "pdf" {
            ("sample.pdf", include_bytes!("../fixture/book.pdf").to_vec())
        } else if preview["kind"] == "audio" {
            ("sample.mp3", include_bytes!("../fixture/tone.mp3").to_vec())
        } else if preview["kind"] == "video" {
            ("sample.mp4", include_bytes!("../fixture/film.mp4").to_vec())
        } else if preview["kind"] == "image" {
            let width = side("width").unwrap_or(480) as u32;
            let height = side("height").unwrap_or(320) as u32;
            ("sample.jpg", bitmap(width, height))
        } else if let Some(text) = recorded.and_then(|one| one["text"].as_str()) {
            ("sample.txt", text.as_bytes().to_vec())
        } else {
            let line = "The quick brown fox. สวัสดีชาวโลก ทดสอบการแสดงข้อความภาษาไทย\n";
            let mut byte = line.repeat(200).into_bytes();
            // A copy that was cut may end inside a character.
            byte.pop();
            byte.pop();
            ("sample.txt", byte)
        };
        Some(Answer::Now(
            json!({"path":sample(name, byte),"preview":preview}),
        ))
    }

    pub fn call(&mut self, tag: &str, payload: Value) -> Option<Answer> {
        let id = text(&payload["listingId"]);
        let job = text(&payload["jobId"]);
        let expired = || Answer::Fail(json!({"_tag":"ListingExpired","listingId":id}));
        let now = |value: Value| Some(Answer::Now(value));
        let missing = || Answer::Fail(json!({"_tag":"ObjectNotFound","key":payload["key"]}));
        if self.fault.0 == tag && self.fault.1 > 0 {
            self.fault.1 -= 1;
            return Some(Answer::Fail(
                json!({"_tag":"ProviderError","reason":"unreachable","detail":"","status":null}),
            ));
        }
        // Calls that name a revision refuse any other one.
        if tag.starts_with("Listing") && !matches!(tag, "ListingOpen" | "ListingClose")
            || tag == "SelectionFreeze"
        {
            let Some(listing) = self.listing.get(&id) else {
                return Some(expired());
            };
            if payload
                .get("revision")
                .is_some_and(|asked| *asked != listing.revision)
            {
                return Some(Answer::Fail(
                    json!({"_tag":"RevisionStale","listingId":id,"current":listing.revision}),
                ));
            }
        }
        match tag {
            "AppStatus" => now(self.status.clone()),
            "UpdateRecall" => now(self.update.clone()),
            "UpdateCheck" => {
                // The daily look is nobody's wish of the moment.
                if payload["due"] == false {
                    self.done.push(act("update-check", vec![], Value::Null));
                }
                self.update["state"] = self.latest["state"].clone();
                self.update["latest"] = self.latest["latest"].clone();
                now(self.update.clone())
            }
            "UpdateChoose" => {
                let target = if payload["automatic"] == true {
                    "on"
                } else {
                    "off"
                };
                self.done.push(act("update-choose", vec![], json!(target)));
                self.update["automatic"] = payload["automatic"].clone();
                now(self.update.clone())
            }
            "ReportPanic" => {
                self.panic.push(payload);
                now(Value::Null)
            }
            "Panicked" => now(json!(self.panic)),
            "ReportRecall" | "ReportShow" => now(self.report.clone()),
            "ReportChoose" => {
                let target = if payload["enabled"] == true {
                    "on"
                } else {
                    "off"
                };
                self.done.push(act("report-choose", vec![], json!(target)));
                self.report = json!({"state":target,"notice":false});
                now(self.report.clone())
            }
            "CacheStat" => now(json!({"size":self.kept})),
            "CacheClear" => {
                self.done.push(act("cache-clear", vec![], Value::Null));
                if !self.kept.is_null() {
                    self.kept = json!(0);
                }
                now(json!({"size":self.kept}))
            }
            // What is known, what github.com will say, the reports and the cache, for tests.
            "Publish" => {
                for (own, name) in [
                    (&mut self.update, "update"),
                    (&mut self.latest, "latest"),
                    (&mut self.report, "report"),
                    (&mut self.kept, "kept"),
                ] {
                    if let Some(value) = payload.get(name) {
                        *own = value.clone();
                    }
                }
                now(Value::Null)
            }
            "DeskRecall" => now(self.desk.clone()),
            "DeskSave" => {
                self.desk = payload;
                if let Some(world) = &mut self.world {
                    world.desk = self.desk.clone();
                    world.save();
                }
                now(Value::Null)
            }
            "RemoteList" => now(json!(self.remote)),
            "RemoteSave" | "RemoteConnect" => {
                if tag == "RemoteConnect" && payload["setting"]["name"] == "wait" {
                    return Some(Answer::Stream(Flow::Silence));
                }
                if tag == "RemoteConnect" && payload["setting"]["name"] == "refuse" {
                    return Some(Answer::Fail(
                        json!({"_tag":"ProviderError","reason":"invalid-credential","detail":"","status":403}),
                    ));
                }
                let setting = payload["setting"].clone();
                self.done.push(act(
                    "remote-save",
                    vec![text(&setting["name"])],
                    Value::Null,
                ));
                let remote = json!({"state":"ready","id":setting["id"],"setting":setting,"hasSecret":true,"warning":[]});
                self.remote.retain(|old| old["id"] != remote["id"]);
                self.remote.push(remote.clone());
                now(remote)
            }
            "RemoteRemove" => {
                let name = self.remote_name(&payload["remoteId"]);
                self.done.push(act("remote-remove", name, Value::Null));
                self.remote.retain(|old| old["id"] != payload["remoteId"]);
                now(Value::Null)
            }
            // The cloud was reached once, and cannot be by now, if a test says so.
            "BucketRecall" => now(match &self.recall {
                Some(name) => json!({"bucket":[{"name":name,"created":null}],"pinned":false}),
                None => Value::Null,
            }),
            // The key turns out to be for certain buckets only.
            "Deny" => {
                self.denied = true;
                now(Value::Null)
            }
            // Somebody else removed every bucket but one.
            "Empty" => {
                self.emptied = true;
                now(Value::Null)
            }
            "Recall" => {
                self.recall = payload.as_str().map(str::to_owned);
                now(Value::Null)
            }
            "BucketList" => {
                if !self.listed.insert(text(&payload["remoteId"])) {
                    let name = self.remote_name(&payload["remoteId"]);
                    self.done.push(act("reload-bucket", name, Value::Null));
                }
                if let Some(world) = &self.world {
                    return now(
                        json!({"bucket":world.bucket(&payload["remoteId"]),"pinned":false}),
                    );
                }
                if self.denied {
                    return Some(Answer::Fail(
                        json!({"_tag":"ProviderError","reason":"access-denied","detail":"","status":403}),
                    ));
                }
                if payload["remoteId"] == CLOUD {
                    return Some(Answer::Fail(
                        json!({"_tag":"ProviderError","reason":"unreachable","detail":"","status":null}),
                    ));
                }
                let mut bucket: Vec<_> = ["backup", "huge", "photo"]
                    .map(|name| json!({"name":name,"created":null}))
                    .into();
                bucket.retain(|bucket| !self.emptied || bucket["name"] == "photo");
                now(json!({"bucket":bucket,"pinned":false}))
            }
            "ListingOpen" => {
                let prefix = payload["target"]["location"]["prefix"].clone();
                self.opened.push(prefix.clone());
                if self.refused.contains(&prefix) {
                    return Some(Answer::Fail(
                        json!({"_tag":"ProviderError","reason":"unreachable","detail":"","status":null}),
                    ));
                }
                now(self.open(payload["target"].clone(), payload["arrangement"].clone()))
            }
            "ListingClose" => {
                self.listing.remove(&id);
                for listing in self.listing.values_mut().filter(|listing| listing.crowded) {
                    listing.crowded = false;
                    listing.change += 1;
                }
                now(Value::Null)
            }
            "ListingWatch" => {
                self.listing.get_mut(&id)?.sent = 0;
                Some(Answer::Stream(Flow::Watch(id)))
            }
            "ListingArrange" => {
                let listing = self.listing.get_mut(&id)?;
                // An equal one changes nothing, as on the real helper.
                if listing.arrangement != payload["arrangement"] {
                    listing.arrangement = payload["arrangement"].clone();
                    listing.arrange();
                }
                now(listing.value(&id))
            }
            "ListingMore" => {
                let listing = self.listing.get_mut(&id)?;
                let place = &listing.target["location"];
                let item = path(&place["bucket"], &text(&place["prefix"]));
                self.done.push(act("load-more", vec![item], Value::Null));
                if self.world.is_some() {
                    listing.next();
                } else {
                    // Rows that still arrive have no order of their own, and no groups.
                    listing.limit = 250_000;
                    listing.arrange();
                }
                now(listing.value(&id))
            }
            "ListingRefresh" => {
                let target = self.listing.get(&id)?.target.clone();
                let place = &target["location"];
                let item = path(&place["bucket"], &text(&place["prefix"]));
                self.done.push(act("reload", vec![item], Value::Null));
                let source = match &self.world {
                    Some(_) => Vec::new(),
                    None => self.source(&target),
                };
                let listing = self.listing.get_mut(&id)?;
                // A recorded one that begins with its first page once more.
                if listing.complete() && listing.stage.len() > 1 {
                    listing.next();
                    return now(listing.value(&id));
                }
                listing.loaded = source.len().min(1_000);
                listing.source = source;
                listing.arrange();
                now(listing.value(&id))
            }
            "ListingWindow" => {
                let listing = self.listing.get(&id)?;
                let from = payload["offset"].as_u64()? as usize;
                let row: Vec<_> = listing
                    .view
                    .iter()
                    .skip(from)
                    .take(payload["limit"].as_u64()? as usize)
                    .map(|at| &listing.source[*at])
                    .collect();
                now(json!({"listingId":id,"revision":listing.revision,"offset":from,"row":row}))
            }
            "ListingLocate" => {
                let listing = self.listing.get(&id)?;
                let seek = &payload["seek"];
                let name = text(&seek["name"]).to_lowercase();
                let offset = listing.view.iter().position(|at| {
                    let row = &listing.source[*at];
                    if seek["_tag"] == "Key" {
                        row["key"] == seek["key"]
                    } else {
                        text(&row["name"]).to_lowercase().starts_with(&name)
                    }
                });
                now(json!({"listingId":id,"revision":listing.revision,"offset":offset}))
            }
            "ListingCheck" => {
                let listing = self.listing.get(&id)?;
                let offset: Vec<_> = (payload["key"].as_array()?.iter())
                    .map(|key| {
                        if listing.copy.is_some() {
                            return None;
                        }
                        (listing.view.iter()).position(|at| listing.source[*at]["key"] == *key)
                    })
                    .collect();
                let finished = matches!(listing.phase(), "complete" | "paused" | "full");
                now(
                    json!({"listingId":id,"revision":listing.revision,"offset":offset,"finished":finished}),
                )
            }
            "SelectionFreeze" => {
                let listing = self.listing.get(&id)?;
                let from = payload["range"]["start"].as_u64().unwrap_or(0) as usize;
                let to = payload["range"]["end"]
                    .as_u64()
                    .map_or(listing.view.len(), |end| end as usize);
                let row: Vec<&Value> = listing.view[from..to.min(listing.view.len())]
                    .iter()
                    .map(|at| &listing.source[*at])
                    .collect();
                let size: u64 = row.iter().filter_map(|row| row["size"].as_u64()).sum();
                let folder = row.iter().filter(|row| row["kind"] == "folder").count();
                let key: Vec<_> = row.iter().map(|row| text(&row["key"])).collect();
                let more = listing.loaded < listing.source.len();
                let revision = listing.revision;
                let manifest = self.id();
                let count = key.len();
                self.manifest.insert(manifest.clone(), key);
                now(
                    json!({"manifestId":manifest,"listingId":id,"revision":revision,"start":from,"end":from + count,"count":count,"folderCount":folder,"size":size,"moreExist":more}),
                )
            }
            "SelectionRelease" => {
                self.manifest.remove(&text(&payload["manifestId"]));
                now(Value::Null)
            }
            "ObjectStat" => {
                let key = text(&payload["key"]);
                if key.ends_with('/') {
                    return now(
                        json!({"_tag":"Folder","ref":payload,"name":decode(&key),"marker":false}),
                    );
                }
                let Some((name, size, epoch)) = self.info(&payload) else {
                    return Some(missing());
                };
                now(
                    json!({"_tag":"Object","ref":payload,"name":name,"size":size,"modified":moment(epoch),"etag":"\"9b2cf5\"",
                    "contentType":"image/jpeg","storageClass":"STANDARD","metadata":{"camera":"X100"},"race":true}),
                )
            }
            "PreviewDescribe" => Some(self.preview(&payload).map_or_else(missing, Answer::Now)),
            "PreviewFetch" => Some(self.fetch(&payload).unwrap_or_else(missing)),
            "FolderCreate" => {
                let name = text(&payload["name"]);
                if name == "crash" {
                    std::process::exit(3);
                }
                let key = format!("{}{}/", text(&payload["location"]["prefix"]), encode(&name));
                let item = path(&payload["location"]["bucket"], &key);
                self.done.push(act("new-folder", vec![item], Value::Null));
                let place = (text(&payload["location"]["bucket"]), key.clone());
                if self.object.contains_key(&place) {
                    return Some(Answer::Fail(json!({"_tag":"ObjectConflict","key":key})));
                }
                self.object.insert(place, (0, 1_795_000_000_000));
                now(json!({"key":key,"name":name}))
            }
            "JobPlan" | "PathPlan" => Some(self.plan(job, payload["request"].clone())),
            "JobList" => now(self.work.iter().map(|work| work.job.clone()).collect()),
            "JobFeed" => Some(Answer::Stream(Flow::Jobs)),
            "JobStart" => {
                let policy = payload["conflict"].clone();
                self.done.extend(self.started(&job));
                Some(self.set(&job, |work| {
                    work.job["state"] = json!("running");
                    work.job["action"] = json!(["cancel"]);
                    if policy != "ask" {
                        work.conflict.clear();
                    }
                }))
            }
            // Controls for tests: someone else changes the bucket, or a job asks again.
            "Put" => {
                let key = match payload.as_array() {
                    Some(key) => key.iter().map(text).collect(),
                    None => vec![text(&payload)],
                };
                for key in key {
                    self.object
                        .insert(("photo".into(), key), (5, 1_795_000_000_000));
                }
                now(Value::Null)
            }
            // Answers how many changes nobody met.
            "Race" => {
                let next = payload["count"].as_u64().unwrap_or(0);
                let size = payload["size"].as_u64().unwrap_or(900);
                now(json!(std::mem::replace(&mut self.race, (next, size)).0))
            }
            "Refuse" => {
                self.refused = payload.as_array().cloned().unwrap_or_default();
                now(Value::Null)
            }
            "Fault" => {
                self.fault = (text(&payload["tag"]), payload["count"].as_u64()?);
                now(Value::Null)
            }
            // One more page, also while the rest stands still.
            "Page" => {
                self.listing.values_mut().for_each(Listing::load);
                now(Value::Null)
            }
            "Expire" => {
                self.listing.remove(&text(&payload));
                now(Value::Null)
            }
            // The phase of a copy, or null once the provider was asked again and has the same rows.
            "Copy" => {
                self.copy = payload.as_str().map(str::to_owned);
                for listing in self.listing.values_mut().filter(|one| one.copy.is_some()) {
                    listing.copy.clone_from(&self.copy);
                    listing.change += 1;
                }
                now(Value::Null)
            }
            "Crowd" => {
                let listing = self.listing.get_mut(&text(&payload))?;
                listing.crowded = true;
                listing.change += 1;
                now(Value::Null)
            }
            "Opened" => now(json!(std::mem::take(&mut self.opened))),
            "Live" => now(json!(self.listing.len())),
            // The provider answers with the rest.
            "Arrive" => {
                for listing in self.listing.values_mut() {
                    if listing.phase() == "loading" {
                        listing.next();
                    }
                }
                now(Value::Null)
            }
            "Done" => now(self.told()),
            "Desk" => now(self.desk.clone()),
            // The next day begins. Labels follow, and rows only where their group did.
            "Midnight" => {
                self.now += 86_400_000;
                for listing in self.listing.values_mut() {
                    listing.now = self.now;
                    let (view, revision) = (listing.view.clone(), listing.revision);
                    listing.arrange();
                    if listing.view == view {
                        listing.revision = revision;
                    }
                }
                now(Value::Null)
            }
            "JobReport" => {
                let work = self.work.iter().find(|work| work.job["jobId"] == job)?;
                let name = match &self.world {
                    Some(world) => world.report(&work.job["label"]),
                    None => vec![
                        "2026/may/IMG_0001.jpg".into(),
                        "รายงานสรุปผลการดำเนินงานประจำไตรมาสที่สี่ของสำนักงานใหญ่.pdf".into(),
                    ],
                };
                let count = name.len();
                let item: Vec<_> = name
                    .iter()
                    .enumerate()
                    .map(|(at, name)| json!({"item":at,"name":name,"outcome":"failed","detail":"The provider refused this item: access denied."}))
                    .collect();
                let more = if self.world.is_some() { 0 } else { 1_200 };
                now(json!({"item":item,"total":count + more}))
            }
            "Drop" => {
                self.object.remove(&("photo".into(), text(&payload)));
                now(Value::Null)
            }
            "Manifests" => now(json!(self.manifest.len())),
            "Answers" => now(json!(self.answer)),
            "Question" => {
                Some(self.set(&job, |work| work.conflict.push(payload["conflict"].clone())))
            }
            "JobResolve" => {
                self.answer.push(payload.clone());
                let choice = payload["resolution"]["choice"].clone();
                self.done.push(act("resolve", self.job_name(&job), choice));
                let open = self.work.iter().any(|work| {
                    work.job["jobId"] == job.as_str()
                        && work.job["conflict"]["questionId"] == payload["resolution"]["questionId"]
                        && work.job["state"] == "waiting"
                });
                if !open {
                    return Some(Answer::Fail(
                        json!({"_tag":"JobRejected","reason":"wrong-state","detail":"This question is no longer open."}),
                    ));
                }
                let every = payload["resolution"]["everyItem"] == true;
                Some(self.set(&job, |work| {
                    work.job["state"] = json!("running");
                    work.job["conflict"] = Value::Null;
                    work.job["action"] = json!(["cancel"]);
                    if every {
                        work.conflict.clear();
                    }
                }))
            }
            "JobCancel" => {
                self.done
                    .push(act("cancel", self.job_name(&job), Value::Null));
                Some(self.set(&job, |work| {
                    work.job["state"] = json!("canceled");
                    work.job["conflict"] = Value::Null;
                    work.job["action"] = json!(["resume", "dismiss"]);
                }))
            }
            "JobResume" => {
                self.done
                    .push(act("resume", self.job_name(&job), Value::Null));
                Some(self.set(&job, |work| {
                    work.job["state"] = json!("running");
                    work.job["action"] = json!(["cancel"]);
                }))
            }
            "JobDismiss" => {
                // Leaving a plan is no act of its own.
                if self
                    .work
                    .iter()
                    .any(|work| work.job["jobId"] == job.as_str() && work.job["state"] != "planned")
                {
                    self.done
                        .push(act("dismiss", self.job_name(&job), Value::Null));
                }
                self.work.retain(|work| work.job["jobId"] != job.as_str());
                self.change += 1;
                now(Value::Null)
            }
            _ => None,
        }
    }
}

impl Listing {
    fn complete(&self) -> bool {
        if self.copy.is_some() {
            return false;
        }
        match self.stage.first() {
            Some(stage) => stage["phase"] == "complete",
            None => self.loaded == self.source.len(),
        }
    }
    fn phase(&self) -> &str {
        if let Some(phase) = &self.copy {
            return phase;
        }
        if let Some(stage) = self.stage.first() {
            return stage["phase"].as_str().unwrap_or_default();
        }
        if self.crowded {
            "crowded"
        } else if self.complete() {
            "complete"
        } else if self.loaded >= self.limit {
            "paused"
        } else {
            "loading"
        }
    }
    /// The next recorded stage, if there is one.
    fn next(&mut self) {
        if self.stage.len() > 1 {
            self.stage.remove(0);
            self.arrange();
        }
    }
    fn load(&mut self) {
        if self.complete() || self.crowded || self.copy.is_some() || self.loaded >= self.limit {
            return;
        }
        let from = self.loaded;
        self.loaded = (self.loaded + STEP).min(self.source.len()).min(self.limit);
        self.change += 1;
        if self.phase() != "loading" {
            return self.arrange();
        }
        let more = self.filtered(from);
        self.view.extend(more);
    }
    fn filtered(&self, from: usize) -> Vec<usize> {
        let filter = text(&self.arrangement["filter"]).to_lowercase();
        (from..self.loaded)
            .filter(|at| {
                let name = &self.source[*at]["name"];
                filter.is_empty() || text(name).to_lowercase().contains(&filter)
            })
            .collect()
    }
    /// Sorts and groups whenever no page is on its way.
    fn arrange(&mut self) {
        self.revision += 1;
        self.change += 1;
        if let Some(stage) = self.stage.first() {
            (self.view, self.group) = world::arrange(stage, &self.arrangement);
            self.source = stage["row"].as_array().cloned().unwrap_or_default();
            self.loaded = self.source.len();
            return;
        }
        self.view = self.filtered(0);
        self.group.clear();
        if self.phase() == "loading" {
            return;
        }
        let field = text(&self.arrangement["field"]);
        let down = self.arrangement["order"] == "descending";
        let source = &self.source;
        self.view.sort_by_cached_key(|at| {
            let row = &source[*at];
            let name = text(&row["name"]).to_lowercase();
            // Natural order for a leading number, which is all this data needs.
            let digit: String = name.chars().take_while(char::is_ascii_digit).collect();
            let lead = digit.parse::<i64>().unwrap_or(i64::MAX);
            let number = match field.as_str() {
                "size" => row["size"].as_i64().unwrap_or(-1),
                "modified" => row["modified"]["epoch"].as_i64().unwrap_or(-1),
                _ => lead,
            };
            let kind = if field == "kind" {
                text(&row["label"])
            } else {
                String::new()
            };
            (kind, number, name)
        });
        if down {
            self.view.reverse();
        }
        self.view.sort_by_key(|at| source[*at]["kind"] != "folder");
        self.group = shelf::put(&mut self.view, source, &self.arrangement, self.now);
    }
    fn value(&self, id: &str) -> Value {
        let phase = self.phase();
        let group: Vec<_> = self
            .group
            .iter()
            .map(|(label, count)| json!({"label":label,"count":count}))
            .collect();
        let mut value = json!({"listingId":id,"revision":self.revision,"target":self.target,
            "arrangement":self.arrangement,"phase":phase,"rowCount":self.view.len(),"loadedCount":self.loaded,
            "complete":self.complete(),"sorted":self.copy.is_some() || phase != "loading","group":group,"failure":null});
        if self.copy.is_some() {
            value["seen"] = moment(1_795_000_000_000);
        }
        value
    }
}

/// The name of a file or folder on this disk. Knows the paths of both systems, so a test can play either.
fn called(path: &str) -> &str {
    path.rsplit(['/', '\\']).next().unwrap_or_default()
}
/// Writes a picture or a text to show as a preview. The path has `/` on Windows too, where no app is opened by that, so
/// a window that passes it on unchanged is found out.
fn sample(name: &str, byte: Vec<u8>) -> String {
    let folder = std::env::temp_dir().join(format!("find3r-fake-{}", std::process::id()));
    let _ = std::fs::create_dir_all(&folder);
    let path = folder.join(name);
    let _ = std::fs::write(&path, byte);
    let path = path.to_string_lossy();
    if cfg!(windows) {
        path.replace('\\', "/")
    } else {
        path.into_owned()
    }
}
/// Three pictures, of which each stays for a moment.
fn animation() -> Vec<u8> {
    use image::{Delay, Frame, Rgba, RgbaImage, codecs::gif::GifEncoder};
    let mut byte = Vec::new();
    let mut gif = GifEncoder::new(&mut byte);
    for color in [[214, 69, 65, 255], [65, 131, 215, 255], [38, 166, 91, 255]] {
        let image = RgbaImage::from_pixel(240, 160, Rgba(color));
        let frame = Frame::from_parts(image, 0, 0, Delay::from_numer_denom_ms(40, 1));
        let _ = gif.encode_frame(frame);
    }
    drop(gif);
    byte
}
/// An uncompressed BMP with a gradient. One that claims more pixels than anybody should decode has only its header.
fn bitmap(width: u32, height: u32) -> Vec<u8> {
    let row = (width * 3).next_multiple_of(4);
    let huge = u64::from(width) * u64::from(height) > 10_000_000;
    let size = if huge { 54 } else { 54 + row * height };
    let mut byte = b"BM".to_vec();
    for value in [size, 0, 54, 40, width, height] {
        byte.extend(value.to_le_bytes());
    }
    byte.extend([1, 0, 24, 0]);
    byte.extend([0; 24]);
    if huge {
        return byte;
    }
    for y in 0..height {
        for x in 0..width {
            byte.extend([(y * 255 / height) as u8, 120, (x * 255 / width) as u8]);
        }
        byte.resize((54 + row * (y + 1)) as usize, 0);
    }
    byte
}
