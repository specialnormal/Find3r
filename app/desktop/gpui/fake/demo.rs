//! A pretend `HelperRpc` over objects in memory. It follows the contract's shapes and its
//! rules about revisions, watching and manifests. It is not a second implementation of S3.
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap},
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
}

struct Listing {
    bucket: String,
    prefix: String,
    /// Everything at the provider, in its order. Only `loaded` of it has been read.
    source: Vec<Value>,
    loaded: usize,
    limit: usize,
    /// Positions in `source` after filter and sort.
    view: Vec<usize>,
    sorted: bool,
    revision: u64,
    arrangement: Value,
    sent: u64,
    change: u64,
    /// No room for more rows, until another listing closes.
    crowded: bool,
}

struct Work {
    job: Value,
    request: Value,
    tick: u32,
    conflict: Vec<Value>,
}

pub struct Demo {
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
    change: u64,
    next: u64,
}

fn encode(text: &str) -> String {
    text.bytes()
        .map(|byte| match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' | b'/' => {
                char::from(byte).to_string()
            }
            _ => format!("%{byte:02X}"),
        })
        .collect()
}
fn moment(epoch: i64) -> Value {
    let day = epoch / 86_400_000;
    json!({"epoch":epoch,"label":format!("{} Dec 2026 at {:02}:{:02}", 1 + day % 28, epoch / 3_600_000 % 24, epoch / 60_000 % 60)})
}
fn text(value: &Value) -> String {
    value.as_str().unwrap_or_default().to_owned()
}
fn decode(wire: &str) -> String {
    find3r_gpui::state::place::decode(wire)
}
fn label(name: &str) -> &'static str {
    match name.rsplit_once('.').map(|(_, extension)| extension) {
        Some("jpg") => "JPEG image",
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

    fn id(&mut self) -> String {
        self.next += 1;
        format!("00000000-0000-4000-8000-{:012}", self.next)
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

    fn open(&mut self, location: &Value, arrangement: Value) -> Value {
        let (bucket, prefix) = (text(&location["bucket"]), text(&location["prefix"]));
        let source = self.read(&bucket, &prefix);
        let id = self.id();
        let mut listing = Listing {
            bucket,
            prefix,
            loaded: source.len().min(1_000),
            source,
            limit: PAUSE,
            view: Vec::new(),
            sorted: false,
            revision: 0,
            arrangement,
            sent: 0,
            change: 1,
            crowded: false,
        };
        listing.arrange();
        let value = listing.value(&id);
        self.listing.insert(id, listing);
        value
    }

    fn picked(&self, source: &Value) -> Vec<String> {
        let selection = &source["selection"];
        let list = |value: &Value| -> Vec<String> {
            value.as_array().into_iter().flatten().map(text).collect()
        };
        let key = if selection["_tag"] == "Manifest" {
            let except = list(&selection["except"]);
            let all = self.manifest.get(&text(&selection["manifestId"]));
            all.into_iter()
                .flatten()
                .filter(|key| !except.contains(key))
                .cloned()
                .collect()
        } else {
            list(&selection["key"])
        };
        let bucket = text(&source["bucket"]);
        key.iter()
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
        let (count, size, label, conflict) = if tag == "UploadPath" {
            let path = request["path"].as_array().cloned().unwrap_or_default();
            let first = path.first().map(text).unwrap_or_default();
            let name = first.rsplit('/').next().unwrap_or_default().to_owned();
            (path.len(), 1_000_000, name, Vec::new())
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
            let label = match pair.as_slice() {
                [(key, _)] => decode(key.rsplit('/').next().unwrap_or_default()),
                many => format!("{} items", many.len()),
            };
            (pair.len(), total, label, conflict)
        };
        if count == 0 {
            return Answer::Fail(json!({"_tag":"JobRejected","reason":"empty","detail":""}));
        }
        let notice: &[&str] = match tag.as_str() {
            "Move" => &["race"],
            "Delete" => &["version-kept"],
            _ => &[],
        };
        let plan = json!({"jobId":id,"kind":kind,"count":count,"size":size,"label":label,"conflictCount":conflict.len(),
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
                    let name = path.rsplit('/').next().unwrap_or_default();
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
            let Some((bucket, prefix)) = self
                .listing
                .get(&id)
                .map(|listing| (listing.bucket.clone(), listing.prefix.clone()))
            else {
                continue;
            };
            let source = self.read(&bucket, &prefix);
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
        let (name, size, _) = self.info(payload)?;
        let (kind, content) = match label(&name) {
            "JPEG image" => ("image", "image/jpeg"),
            "Plain text" => ("text", "text/plain"),
            _ => ("none", "application/octet-stream"),
        };
        Some(
            json!({"ref":payload,"name":name,"kind":kind,"contentType":content,"size":size.max(900),"previewSize":size.clamp(900, 512 * 1024)}),
        )
    }

    pub fn call(&mut self, tag: &str, payload: Value) -> Option<Answer> {
        let id = text(&payload["listingId"]);
        let job = text(&payload["jobId"]);
        let expired = || Answer::Fail(json!({"_tag":"ListingExpired","listingId":id}));
        let now = |value: Value| Some(Answer::Now(value));
        let missing = || Answer::Fail(json!({"_tag":"ObjectNotFound","key":payload["key"]}));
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
            "AppStatus" => now(
                json!({"version":"0.0.0","host":"desktop","keySource":"data-file","warning":["keychain-unavailable"],"timeZone":"Asia/Bangkok"}),
            ),
            "RemoteList" => now(json!(self.remote)),
            "RemoteSave" => {
                let setting = payload["setting"].clone();
                let remote = json!({"state":"ready","id":setting["id"],"setting":setting,"hasSecret":true,"warning":[]});
                self.remote.retain(|old| old["id"] != remote["id"]);
                self.remote.push(remote.clone());
                now(remote)
            }
            "RemoteTest" => {
                if payload["setting"]["name"] == "refuse" {
                    return Some(Answer::Fail(
                        json!({"_tag":"ProviderError","reason":"invalid-credential","detail":"","status":403}),
                    ));
                }
                now(json!({"bucketCount":3,"region":null,"warning":[]}))
            }
            "RemoteRemove" => {
                self.remote.retain(|old| old["id"] != payload["remoteId"]);
                now(Value::Null)
            }
            "BucketList" => {
                if payload["remoteId"] == CLOUD {
                    return Some(Answer::Fail(
                        json!({"_tag":"ProviderError","reason":"unreachable","detail":"","status":null}),
                    ));
                }
                let bucket: Vec<_> = ["backup", "huge", "photo"]
                    .map(|name| json!({"name":name,"created":null}))
                    .into();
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
                let value = self.open(
                    &payload["target"]["location"],
                    payload["arrangement"].clone(),
                );
                now(value)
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
                listing.arrangement = payload["arrangement"].clone();
                listing.arrange();
                now(listing.value(&id))
            }
            "ListingMore" => {
                let listing = self.listing.get_mut(&id)?;
                listing.limit = 250_000;
                now(listing.value(&id))
            }
            "ListingRefresh" => {
                let (bucket, prefix) = {
                    let listing = self.listing.get(&id)?;
                    (listing.bucket.clone(), listing.prefix.clone())
                };
                let source = self.read(&bucket, &prefix);
                let listing = self.listing.get_mut(&id)?;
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
            "PreviewFetch" => {
                let Some(preview) = self.preview(&payload) else {
                    return Some(missing());
                };
                let path = sample(preview["kind"] == "image");
                now(json!({"path":path,"preview":preview}))
            }
            "FolderCreate" => {
                let name = text(&payload["name"]);
                if name == "crash" {
                    std::process::exit(3);
                }
                let key = format!("{}{}/", text(&payload["location"]["prefix"]), encode(&name));
                let place = (text(&payload["location"]["bucket"]), key.clone());
                if self.object.contains_key(&place) {
                    return Some(Answer::Fail(json!({"_tag":"ObjectConflict","key":key})));
                }
                self.object.insert(place, (0, 1_795_000_000_000));
                now(json!({"key":key,"name":name}))
            }
            "JobPlan" | "PathPlan" => Some(self.plan(job, payload["request"].clone())),
            "JobFeed" => Some(Answer::Stream(Flow::Jobs)),
            "JobStart" => {
                let policy = payload["conflict"].clone();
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
            "Refuse" => {
                self.refused = payload.as_array().cloned().unwrap_or_default();
                now(Value::Null)
            }
            "Expire" => {
                self.listing.remove(&text(&payload));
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
            "JobCancel" => Some(self.set(&job, |work| {
                work.job["state"] = json!("canceled");
                work.job["conflict"] = Value::Null;
                work.job["action"] = json!(["resume", "dismiss"]);
            })),
            "JobResume" => Some(self.set(&job, |work| {
                work.job["state"] = json!("running");
                work.job["action"] = json!(["cancel"]);
            })),
            "JobDismiss" => {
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
        self.loaded == self.source.len()
    }
    fn load(&mut self) {
        if self.complete() || self.crowded || self.loaded >= self.limit {
            return;
        }
        self.loaded = (self.loaded + STEP).min(self.source.len()).min(self.limit);
        self.change += 1;
        if self.complete() {
            self.arrange();
        } else {
            let from = self.view.last().map_or(0, |at| at + 1);
            let filter = text(&self.arrangement["filter"]).to_lowercase();
            self.view.extend((from..self.loaded).filter(|at| {
                text(&self.source[*at]["name"])
                    .to_lowercase()
                    .contains(&filter)
            }));
        }
    }
    fn arrange(&mut self) {
        let filter = text(&self.arrangement["filter"]).to_lowercase();
        self.view = (0..self.loaded)
            .filter(|at| {
                filter.is_empty()
                    || text(&self.source[*at]["name"])
                        .to_lowercase()
                        .contains(&filter)
            })
            .collect();
        self.sorted = self.complete();
        if self.sorted {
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
        }
        self.revision += 1;
        self.change += 1;
    }
    fn value(&self, id: &str) -> Value {
        let phase = if self.crowded {
            "crowded"
        } else if self.complete() {
            "complete"
        } else if self.loaded >= self.limit {
            "paused"
        } else {
            "loading"
        };
        json!({"listingId":id,"revision":self.revision,
            "target":{"_tag":"Folder","location":{"remoteId":NAS,"bucket":self.bucket,"prefix":self.prefix}},
            "arrangement":self.arrangement,"phase":phase,"rowCount":self.view.len(),"loadedCount":self.loaded,
            "complete":self.complete(),"sorted":self.sorted,"failure":null})
    }
}

/// Writes a picture or a text to show in Quick Look.
fn sample(image: bool) -> PathBuf {
    let folder = std::env::temp_dir().join(format!("find3r-fake-{}", std::process::id()));
    let _ = std::fs::create_dir_all(&folder);
    let (name, byte) = if image {
        ("sample.jpg", bitmap(480, 320))
    } else {
        let line = "The quick brown fox. สวัสดีชาวโลก ทดสอบการแสดงข้อความภาษาไทย\n";
        ("sample.txt", line.repeat(200).into_bytes())
    };
    let path = folder.join(name);
    let _ = std::fs::write(&path, byte);
    path
}
/// An uncompressed BMP with a gradient.
fn bitmap(width: u32, height: u32) -> Vec<u8> {
    let size = 54 + width * height * 3;
    let mut byte = b"BM".to_vec();
    for value in [size, 0, 54, 40, width, height] {
        byte.extend(value.to_le_bytes());
    }
    byte.extend([1, 0, 24, 0]);
    byte.extend([0; 24]);
    for y in 0..height {
        for x in 0..width {
            byte.extend([(y * 255 / height) as u8, 120, (x * 255 / width) as u8]);
        }
    }
    byte
}
