//! `HelperRpc` as typed calls.
use crate::{
    contract::*,
    service::{Service, Stream},
    state::{place::Place, setting::noticed},
    wire::Failure,
};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use std::{collections::VecDeque, marker::PhantomData, path::PathBuf, pin::Pin};

pub type Ask<T> = Pin<Box<dyn Future<Output = Result<T, Failure>> + Send>>;

fn read<T: DeserializeOwned>(value: Value) -> Result<T, Failure> {
    serde_json::from_value(value).map_err(|error| Failure::Mismatch(error.to_string()))
}

/// Values of a stream one by one.
pub struct Feed<T> {
    stream: Stream,
    queue: VecDeque<Value>,
    kind: PhantomData<fn() -> T>,
}
impl<T: DeserializeOwned> Feed<T> {
    pub async fn next(&mut self) -> Option<Result<T, Failure>> {
        loop {
            if let Some(value) = self.queue.pop_front() {
                return Some(read(value));
            }
            match self.stream.next().await? {
                Ok(values) => self.queue.extend(values),
                Err(failure) => return Some(Err(failure)),
            }
        }
    }
}

#[derive(Clone)]
pub struct Client(Service);

impl Client {
    pub fn new(service: Service) -> Self {
        Self(service)
    }
    /// The connection itself, for tests that steer a scripted helper.
    pub fn service(&self) -> &Service {
        &self.0
    }
    fn ask<T: DeserializeOwned + Send + 'static>(&self, tag: &str, payload: Value) -> Ask<T> {
        let reply = self.0.call(tag, payload);
        Box::pin(async move { read(reply.await?) })
    }
    fn feed<T>(&self, tag: &str, payload: Value) -> Feed<T> {
        Feed {
            stream: self.0.stream(tag, payload),
            queue: VecDeque::new(),
            kind: PhantomData,
        }
    }

    pub fn status(&self) -> Ask<AppStatus> {
        self.ask("AppStatus", Value::Null)
    }

    /// What is known about newer versions. Nobody is asked for it.
    pub fn update_recall(&self) -> Ask<Update> {
        self.ask("UpdateRecall", Value::Null)
    }
    /// Asks github.com. A `due` one does so only if the user agreed to a daily look and a day has passed.
    pub fn update_check(&self, due: bool) -> Ask<Update> {
        self.ask("UpdateCheck", json!({"due":due}))
    }
    pub fn update_choose(&self, automatic: bool) -> Ask<Update> {
        self.ask("UpdateChoose", json!({"automatic":automatic}))
    }
    pub fn report_recall(&self) -> Ask<Report> {
        self.ask("ReportRecall", json!({"notice":noticed()}))
    }
    /// Says that the notice about reports is on the screen. Before that nothing is even noted.
    pub fn report_show(&self) -> Ask<Report> {
        self.ask("ReportShow", json!({"notice":noticed()}))
    }
    pub fn report_choose(&self, enabled: bool) -> Ask<Report> {
        self.ask(
            "ReportChoose",
            json!({"enabled":enabled,"notice":noticed()}),
        )
    }
    pub fn cache_stat(&self) -> Ask<CacheStat> {
        self.ask("CacheStat", Value::Null)
    }
    pub fn cache_clear(&self) -> Ask<CacheStat> {
        self.ask("CacheClear", Value::Null)
    }

    pub fn desk_recall(&self) -> Ask<Desk> {
        self.ask("DeskRecall", Value::Null)
    }
    pub fn desk_save(&self, desk: &Desk) -> Ask<Done> {
        self.ask("DeskSave", json!(desk))
    }

    pub fn remote_list(&self) -> Ask<Vec<Remote>> {
        self.ask("RemoteList", Value::Null)
    }
    pub fn remote_save(&self, draft: &RemoteDraft) -> Ask<Remote> {
        self.ask("RemoteSave", json!(draft))
    }
    /// Asks the provider first, and saves only what it accepts.
    pub fn remote_connect(&self, draft: &RemoteDraft) -> Ask<Remote> {
        self.ask("RemoteConnect", json!(draft))
    }
    pub fn remote_remove(&self, id: &str) -> Ask<Done> {
        self.ask("RemoteRemove", json!({"remoteId":id}))
    }
    /// The list as it was seen last, which nobody asks the provider for. `None` when there is none.
    pub fn bucket_recall(&self, id: &str) -> Ask<Option<BucketCatalog>> {
        self.ask("BucketRecall", json!({"remoteId":id}))
    }
    pub fn bucket_list(&self, id: &str) -> Ask<BucketCatalog> {
        self.ask("BucketList", json!({"remoteId":id}))
    }

    pub fn listing_open(&self, target: &ListingTarget, arrangement: &Arrangement) -> Ask<Listing> {
        self.ask(
            "ListingOpen",
            json!({"target":target,"arrangement":arrangement}),
        )
    }
    pub fn listing_watch(&self, id: &str) -> Feed<Listing> {
        self.feed("ListingWatch", json!({"listingId":id}))
    }
    pub fn listing_window(
        &self,
        id: &str,
        revision: u64,
        offset: usize,
        limit: usize,
    ) -> Ask<ListingWindow> {
        self.ask(
            "ListingWindow",
            json!({"listingId":id,"revision":revision,"offset":offset,"limit":limit}),
        )
    }
    pub fn listing_arrange(&self, id: &str, arrangement: &Arrangement) -> Ask<Listing> {
        self.ask(
            "ListingArrange",
            json!({"listingId":id,"arrangement":arrangement}),
        )
    }
    pub fn locate_key(&self, id: &str, revision: u64, key: &str) -> Ask<ListingPosition> {
        self.ask(
            "ListingLocate",
            json!({"listingId":id,"revision":revision,"seek":{"_tag":"Key","key":key}}),
        )
    }
    pub fn locate_name(&self, id: &str, revision: u64, name: &str) -> Ask<ListingPosition> {
        self.ask(
            "ListingLocate",
            json!({"listingId":id,"revision":revision,"seek":{"_tag":"Name","name":name}}),
        )
    }
    /// At most a thousand keys in one call.
    pub fn listing_check(&self, id: &str, revision: u64, key: &[String]) -> Ask<ListingCheck> {
        self.ask(
            "ListingCheck",
            json!({"listingId":id,"revision":revision,"key":key}),
        )
    }
    pub fn listing_more(&self, id: &str) -> Ask<Listing> {
        self.ask("ListingMore", json!({"listingId":id}))
    }
    pub fn listing_refresh(&self, id: &str) -> Ask<Listing> {
        self.ask("ListingRefresh", json!({"listingId":id}))
    }
    pub fn listing_close(&self, id: &str) -> Ask<Done> {
        self.ask("ListingClose", json!({"listingId":id}))
    }
    /// `end` is exclusive. The reply says where the frozen rows really end.
    /// Dropping it releases the manifest, even if that was already on its way.
    pub fn freeze(&self, id: &str, revision: u64, range: &std::ops::Range<usize>) -> Ask<Manifest> {
        let range = json!({"start":range.start,"end":range.end});
        let reply = self.0.call_or_undo(
            "SelectionFreeze",
            json!({"listingId":id,"revision":revision,"range":range}),
            Some(|value| {
                let manifest = value.get("manifestId")?;
                Some(("SelectionRelease", json!({"manifestId":manifest})))
            }),
        );
        Box::pin(async move { read(reply.await?) })
    }
    pub fn release(&self, manifest: &str) -> Ask<Done> {
        self.ask("SelectionRelease", json!({"manifestId":manifest}))
    }

    pub fn stat(&self, object: &ObjectRef) -> Ask<ObjectDetail> {
        self.ask("ObjectStat", json!(object))
    }
    pub fn describe(&self, object: &ObjectRef) -> Ask<Preview> {
        self.ask("PreviewDescribe", json!(object))
    }
    /// Copies the whole object to a private file.
    pub fn fetch(&self, object: &ObjectRef) -> Ask<PreviewFile> {
        self.ask("PreviewFetch", json!(object))
    }
    /// Describes an object and copies as much of it as `bound` allows, if the description is `wanted`. One that
    /// changes in between is described again, once: what is read is always what was described.
    pub async fn show(
        &self,
        object: &ObjectRef,
        bound: PreviewBound,
        wanted: impl Fn(&Preview) -> bool,
    ) -> Result<(Preview, Option<PathBuf>), Failure> {
        let mut again = true;
        loop {
            let preview = self.describe(object).await?;
            if !wanted(&preview) {
                return Ok((preview, None));
            }
            match self.fetch_shown(object, &preview, bound).await {
                Ok(file) => return Ok((preview, Some(file.path.into()))),
                Err(failure) if again && failure.tag() == "ObjectChanged" => again = false,
                Err(failure) => return Err(failure),
            }
        }
    }
    /// Copies as much of the object as `bound` allows. Fails with `ObjectChanged` when it is no longer the one that
    /// `preview` describes: describe it again.
    pub fn fetch_shown(
        &self,
        object: &ObjectRef,
        preview: &Preview,
        bound: PreviewBound,
    ) -> Ask<PreviewFile> {
        let mut payload = json!(object);
        payload["bound"] = json!(bound);
        payload["version"] = json!(preview.version);
        self.ask("PreviewFetch", payload)
    }
    pub fn folder_create(&self, location: &Location, name: &str) -> Ask<Created> {
        self.ask("FolderCreate", json!({"location":location,"name":name}))
    }

    pub fn job_plan(&self, id: &str, request: &JobRequest) -> Feed<PlanEvent> {
        self.feed("JobPlan", json!({"jobId":id,"request":request}))
    }
    pub fn path_plan(&self, id: &str, request: &PathRequest) -> Feed<PlanEvent> {
        self.feed("PathPlan", json!({"jobId":id,"request":request}))
    }
    pub fn job_start(&self, id: &str, count: u64, conflict: ConflictPolicy) -> Ask<Job> {
        self.ask(
            "JobStart",
            json!({"jobId":id,"count":count,"conflict":conflict}),
        )
    }
    pub fn job_feed(&self) -> Feed<Vec<Job>> {
        self.feed("JobFeed", Value::Null)
    }
    pub fn job_resolve(&self, id: &str, resolution: &Resolution) -> Ask<Job> {
        self.ask("JobResolve", json!({"jobId":id,"resolution":resolution}))
    }
    pub fn job_cancel(&self, id: &str) -> Ask<Job> {
        self.ask("JobCancel", json!({"jobId":id}))
    }
    pub fn job_resume(&self, id: &str) -> Ask<Job> {
        self.ask("JobResume", json!({"jobId":id}))
    }
    pub fn job_report(&self, id: &str) -> Ask<JobReport> {
        self.ask("JobReport", json!({"jobId":id,"offset":0}))
    }
    pub fn job_dismiss(&self, id: &str) -> Ask<Done> {
        self.ask("JobDismiss", json!({"jobId":id}))
    }
}

/// An object in the bucket on screen.
pub fn object(place: &Place, key: &str) -> Option<ObjectRef> {
    Some(ObjectRef {
        remote_id: place.remote.clone(),
        bucket: place.bucket.clone()?,
        key: key.into(),
    })
}
