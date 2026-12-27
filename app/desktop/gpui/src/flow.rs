//! Questions, jobs, previews and the remote form: everything that takes more than one reply.
use crate::{
    client::{self, Feed},
    contract::*,
    finder::{Finder, Report},
    host::Host,
    motion, picture,
    state::{job, layout::Step, offer::Offer, text},
    view::{
        film::Player,
        form::{Form, Outcome, Way},
        look::{self, Look, Scene},
        paper::Reader,
        sheet::{Plan, Sheet},
    },
    wire::Failure,
};
use gpui::{prelude::*, *};
use std::{path::PathBuf, sync::Arc, time::Duration};
use uuid::Uuid;

/// The most paths one upload job takes.
const PATH_LIMIT: usize = 1_000;
/// How long the selection stays on a large kind of file before Quick Look asks for it.
const REST: Duration = Duration::from_millis(250);

/// A job that only adds things needs no question unless something is in its way.
fn must_ask(plan: &JobPlan) -> bool {
    matches!(plan.kind, JobKind::Move | JobKind::Delete)
        || plan.conflict_count > 0
        || !plan.notice.is_empty()
        || (plan.kind == JobKind::Rename && plan.count > 1)
}

impl Finder {
    // Jobs

    pub fn plan(&mut self, request: JobRequest, cx: &mut Context<Self>) {
        let id = Uuid::new_v4().to_string();
        let kind = match request {
            JobRequest::Copy { .. } => JobKind::Copy,
            JobRequest::Move { .. } => JobKind::Move,
            JobRequest::Rename { .. } => JobKind::Rename,
            JobRequest::Delete { .. } => JobKind::Delete,
        };
        let feed = self.client.job_plan(&id, &request);
        self.prepare(id, kind, feed, cx);
    }
    pub fn plan_path(&mut self, request: PathRequest, cx: &mut Context<Self>) {
        let id = Uuid::new_v4().to_string();
        let kind = match request {
            PathRequest::UploadPath { .. } => JobKind::UploadPath,
            PathRequest::DownloadPath { .. } => JobKind::DownloadPath,
        };
        let feed = self.client.path_plan(&id, &request);
        self.prepare(id, kind, feed, cx);
    }
    /// The same choice with its rows as they are listed here. The question names the first ones.
    pub(crate) fn listed(&self, mut source: JobSource) -> JobSource {
        if let Picked::Pick { key } = &mut source.selection {
            let listing = &self.pane().listing;
            key.sort_by_cached_key(|key| listing.find(key).unwrap_or(usize::MAX));
        }
        source
    }

    /// Counts, then asks or starts. Dropping the sheet drops the task, which drops the plan.
    fn prepare(
        &mut self,
        id: String,
        kind: JobKind,
        mut feed: Feed<PlanEvent>,
        cx: &mut Context<Self>,
    ) {
        let own = id.clone();
        let task = cx.spawn(async move |this, cx| {
            while let Some(next) = feed.next().await {
                let going = this.update(cx, |this, cx| {
                    let Some(Sheet::Plan(sheet)) = &mut this.sheet else {
                        return false;
                    };
                    if sheet.id != own {
                        return false;
                    }
                    match next {
                        Ok(PlanEvent::Counting { count, size }) => {
                            (sheet.count, sheet.size) = (count, size);
                        }
                        Ok(PlanEvent::Ready { plan }) => {
                            let ask = must_ask(&plan);
                            sheet.ready = Some(plan);
                            if !ask {
                                this.confirm(cx);
                            }
                        }
                        Err(failure) => {
                            this.sheet = None;
                            this.report(&failure);
                        }
                    }
                    cx.notify();
                    true
                });
                if !going.unwrap_or(false) {
                    return;
                }
            }
        });
        self.sheet = Some(Sheet::Plan(Plan {
            id,
            kind,
            count: 0,
            size: 0,
            ready: None,
            policy: ConflictPolicy::Ask,
            starting: false,
            _task: task,
        }));
        cx.notify();
    }

    /// The user agreed to the plan's count.
    pub fn confirm(&mut self, cx: &mut Context<Self>) {
        let Some(Sheet::Plan(sheet)) = &mut self.sheet else {
            return;
        };
        let Some(count) = sheet.ready.as_ref().map(|plan| plan.count) else {
            return;
        };
        if std::mem::replace(&mut sheet.starting, true) {
            return;
        }
        let ask = self.client.job_start(&sheet.id, count, sheet.policy);
        self.ask(ask, cx, |this, reply, _| {
            this.sheet = None;
            match reply {
                Ok(job) => {
                    // A quick rename needs no panel. Anything that moves bytes shows one.
                    this.panel |= !job::ended(job.state) && job.kind != JobKind::Rename;
                }
                Err(failure) => this.report(&failure),
            }
        });
        cx.notify();
    }

    pub fn cancel_sheet(&mut self, cx: &mut Context<Self>) {
        match self.sheet.take() {
            // Once started, it is a job: the panel cancels it.
            Some(Sheet::Plan(plan)) if plan.starting => self.sheet = Some(Sheet::Plan(plan)),
            Some(Sheet::Plan(plan)) if plan.ready.is_some() => {
                self.ask(self.client.job_dismiss(&plan.id), cx, |_, _, _| {});
            }
            _ => {}
        }
        cx.notify();
    }

    pub fn jobs(&mut self, job: Vec<Job>, cx: &mut Context<Self>) {
        let before = self.board.asked();
        let count = |job: &Job| job.failed_count + job.skipped_count + job.kept_count;
        let old: Vec<_> = self
            .board
            .job()
            .iter()
            .map(|job| (job.job_id.clone(), count(job)))
            .collect();
        let done = self.board.replace(job);
        self.report
            .retain(|id, _| self.board.job().iter().any(|job| job.job_id == *id));
        // Open details follow a job that goes on.
        for job in self.board.job() {
            let same = |(id, before): &(String, u64)| *id == job.job_id && *before == count(job);
            if self.report.contains_key(&job.job_id) && !old.iter().any(same) {
                self.ask_report(job.job_id.clone(), cx);
            }
        }
        if self
            .board
            .asked()
            .iter()
            .any(|asked| !before.contains(asked))
        {
            self.panel = true;
        }
        if done.iter().any(|job| job.state == JobState::Failed) {
            self.panel = true;
        }
        let changed = done.iter().any(|job| job.kind != JobKind::DownloadPath);
        let removed = done
            .iter()
            .any(|job| matches!(job.kind, JobKind::Delete | JobKind::Move | JobKind::Rename));
        if removed {
            self.intend();
            self.select(cx, |selection, _| selection.clear());
        }
        if changed && self.location().is_some() {
            self.reload(cx);
        }
        cx.notify();
    }

    /// Shows or hides what a job could not do, item by item.
    pub fn toggle_report(&mut self, id: &str, cx: &mut Context<Self>) {
        if self.report.remove(id).is_none() {
            self.report.insert(id.to_owned(), Report::Loading);
            self.ask_report(id.to_owned(), cx);
        }
        cx.notify();
    }
    fn ask_report(&self, id: String, cx: &mut Context<Self>) {
        self.ask(self.client.job_report(&id), cx, move |this, reply, _| {
            // Hidden again, or the job is gone.
            if let Some(report) = this.report.get_mut(&id) {
                *report = reply.map_or(Report::Failed, Report::Ready);
            }
        });
    }

    pub fn act(&mut self, id: &str, action: JobAction, cx: &mut Context<Self>) {
        let report = |this: &mut Self, failure: Option<Failure>| {
            if let Some(failure) = failure {
                this.report(&failure)
            }
        };
        match action {
            JobAction::Cancel => self.ask(self.client.job_cancel(id), cx, move |this, reply, _| {
                report(this, reply.err())
            }),
            JobAction::Resume => self.ask(self.client.job_resume(id), cx, move |this, reply, _| {
                report(this, reply.err())
            }),
            JobAction::Dismiss => {
                self.ask(self.client.job_dismiss(id), cx, move |this, reply, _| {
                    report(this, reply.err())
                })
            }
            // Resolving needs a choice; see `resolve`.
            JobAction::Resolve => {}
            // Never offered: this window has no browser uploads.
            JobAction::Reselect => {}
        }
    }
    pub fn resolve(
        &mut self,
        id: &str,
        question: &str,
        choice: ConflictChoice,
        cx: &mut Context<Self>,
    ) {
        let Some(every_item) = self.board.answer(id, question) else {
            return;
        };
        let resolution = Resolution {
            question_id: question.to_owned(),
            choice,
            every_item,
        };
        let ask = self.client.job_resolve(id, &resolution);
        let (id, question) = (id.to_owned(), question.to_owned());
        self.ask(ask, cx, move |this, reply, _| {
            this.board.replied(&id, &question);
            match reply {
                // Answered twice, or from another window.
                Err(Failure::Typed(error)) if error["reason"] == "wrong-state" => {}
                Err(failure) => this.report(&failure),
                Ok(_) => {}
            }
        });
        cx.notify();
    }

    pub fn delete(&mut self, cx: &mut Context<Self>) {
        if !self.ready(cx) {
            return;
        }
        if let Some(source) = self.source() {
            let source = self.listed(source);
            self.plan(JobRequest::Delete { source }, cx);
        }
    }
    pub fn paste(&mut self, moving: bool, cx: &mut Context<Self>) {
        let Some(clip) = self.clip.clone() else {
            return;
        };
        let Some(target) = self.location() else {
            self.note = Some("Open a bucket to paste into.".into());
            cx.notify();
            return;
        };
        let source = clip.source;
        self.plan(
            if moving {
                JobRequest::Move { source, target }
            } else {
                JobRequest::Copy { source, target }
            },
            cx,
        );
    }

    // Files on this computer

    /// Asks for files or for a folder, and on a Mac for both at once.
    pub fn choose_upload(&mut self, folder: bool, cx: &mut Context<Self>) {
        // Another folder may be open by the time the files are chosen.
        let Some(target) = self.location() else {
            return;
        };
        let option = PathPromptOptions {
            files: !folder,
            directories: folder || self.outside.host == Host::Mac,
            multiple: true,
            prompt: Some("Upload".into()),
        };
        let path = (self.outside.choose)(option, cx);
        cx.spawn(async move |this, cx| {
            if let Some(path) = path.await {
                let _ = this.update(cx, |this, cx| this.upload_into(Some(target), path, cx));
            }
        })
        .detach();
    }
    pub fn upload(&mut self, path: Vec<PathBuf>, cx: &mut Context<Self>) {
        self.upload_into(self.location(), path, cx)
    }
    /// Uploads into the folder that files were chosen for or dropped on.
    pub fn upload_into(
        &mut self,
        target: Option<Location>,
        path: Vec<PathBuf>,
        cx: &mut Context<Self>,
    ) {
        cx.notify();
        let Some(target) = target else {
            self.note = Some("Open a bucket to upload into.".into());
            return;
        };
        if path.len() > PATH_LIMIT {
            self.note = Some("Upload at most 1,000 items at once, or put them in a folder.".into());
            return;
        }
        let text: Option<Vec<String>> = path
            .iter()
            .map(|path| path.to_str().map(str::to_owned))
            .collect();
        match text {
            Some(path) if path.is_empty() => {}
            Some(path) => self.plan_path(PathRequest::UploadPath { path, target }, cx),
            None => self.note = Some("One of the file names is not valid Unicode.".into()),
        }
    }
    pub fn choose_download(&mut self, cx: &mut Context<Self>) {
        if !self.ready(cx) {
            return;
        }
        let Some(source) = self.source().map(|source| self.listed(source)) else {
            return;
        };
        let option = PathPromptOptions {
            files: false,
            directories: true,
            multiple: false,
            prompt: Some("Download Here".into()),
        };
        let path = (self.outside.choose)(option, cx);
        cx.spawn(async move |this, cx| {
            let Some(path) = path.await else {
                return;
            };
            let Some(directory) = path.first().and_then(|path| path.to_str()) else {
                return;
            };
            let request = PathRequest::DownloadPath {
                source,
                directory: directory.into(),
            };
            let _ = this.update(cx, |this, cx| this.plan_path(request, cx));
        })
        .detach();
    }

    pub fn create_folder(&mut self, name: String, cx: &mut Context<Self>) {
        let Some(location) = self.location() else {
            return;
        };
        let ask = self.client.folder_create(&location, &name);
        self.ask(ask, cx, move |this, reply, cx| match reply {
            Ok(created) => {
                this.sheet = None;
                if this.location().as_ref() == Some(&location) {
                    this.created(created.key, cx);
                }
            }
            Err(failure) => {
                if let Some(Sheet::Folder { fault, .. }) = &mut this.sheet {
                    *fault = Some(text::failure(&failure));
                } else {
                    this.report(&failure);
                }
            }
        });
    }

    // Quick Look

    pub fn toggle_look(&mut self, cx: &mut Context<Self>) {
        if self.look.is_some() {
            self.put_look(None, cx);
        } else if self.selection.only().is_some() && self.location().is_some() {
            self.look = Some(Look::default());
            self.relook(cx);
        }
        cx.notify();
    }

    /// The only way Quick Look changes, so that no image outlives its turn. Closing it ends what was on its way.
    pub(crate) fn put_look(&mut self, next: Option<Look>, cx: &mut Context<Self>) {
        if next.is_none() {
            self.look_task = None;
        }
        let old = std::mem::replace(&mut self.look, next);
        if let Some(Scene::Image(image)) = old.map(|look| look.scene) {
            picture::release(image, cx);
        }
        cx.notify();
    }
    /// Shows the same file in another way.
    fn look_at(&mut self, scene: Scene, cx: &mut Context<Self>) {
        if let Some(look) = &self.look {
            let row = look.row.clone();
            self.put_look(Some(Look { row, scene }), cx);
        }
    }
    /// Starts or stops what Quick Look plays. False when it plays nothing.
    pub fn play(&mut self, cx: &mut Context<Self>) -> bool {
        let Some(Scene::Film(player)) = self.look.as_ref().map(|look| &look.scene) else {
            return false;
        };
        player.update(cx, |player, cx| player.toggle(cx));
        true
    }
    /// A page key moves through an open document, or else through the files.
    pub fn page(&mut self, down: bool, cx: &mut Context<Self>) {
        if let Some(Scene::Paper(reader)) = self.look.as_ref().map(|look| &look.scene) {
            return reader.update(cx, |reader, cx| reader.turn(down, cx));
        }
        // Pressed too early, it must not leave the document that is on its way.
        if matches!(&self.look, Some(look) if matches!(look.scene, Scene::Fetching(_))) {
            return;
        }
        let step = if down { Step::PageDown } else { Step::PageUp };
        self.step(step, false, cx)
    }
    /// Follows the selection while Quick Look is open.
    pub fn relook(&mut self, cx: &mut Context<Self>) {
        if self.look.is_none() {
            return;
        }
        self.look_task = None;
        // Opened on this file, or moved to it with an arrow that may move on.
        let moved = self.look.as_ref().is_some_and(|look| look.row.is_some());
        let Some((place, row)) = self.place().cloned().zip(self.selection.only().cloned()) else {
            return self.put_look(None, cx);
        };
        let object = client::object(&place, crate::state::listing::Row::key(&row));
        let Some(object) = object.filter(|_| row.addressable() && !row.is_folder()) else {
            let scene = Scene::Plain;
            let row = Some(row);
            return self.put_look(Some(Look { row, scene }), cx);
        };
        let rest = moved && matches!(look::art(&row), "pdf" | "audio" | "video");
        let scene = Scene::Loading;
        let row = Some(row);
        self.put_look(Some(Look { row, scene }), cx);
        let client = self.client.clone();
        let (viewer, host) = (self.outside.viewer.clone(), self.outside.host);
        self.look_task = Some(cx.spawn(async move |this, cx| {
            if rest {
                cx.background_executor().timer(REST).await;
            }
            let mut moving = None;
            let scene = async {
                let known = |preview: &Preview| match Offer::of(preview, viewer.is_some()) {
                    Offer::Image | Offer::Text => true,
                    Offer::Paper | Offer::Film => {
                        let _ = this.update(&mut cx.clone(), |this, cx| {
                            this.look_at(Scene::Fetching(preview.size), cx)
                        });
                        true
                    }
                    Offer::Large(_) | Offer::Plain => false,
                };
                let (preview, path) = client.show(&object, PreviewBound::Look, known).await?;
                let offer = Offer::of(&preview, viewer.is_some());
                let Some(path) = path else {
                    return Ok(match offer {
                        Offer::Large(size) => Scene::Failed(look::large(size)),
                        _ => Scene::Plain,
                    });
                };
                match (offer, viewer) {
                    (Offer::Paper, Some(viewer)) => {
                        let reader = Reader::open(&viewer, &path, host, cx).await;
                        return Ok(reader.map_or_else(Scene::Failed, Scene::Paper));
                    }
                    (Offer::Film, Some(viewer)) => {
                        let video = preview.kind == PreviewKind::Video;
                        let player = Player::open(&viewer, &path, video, cx).await;
                        return Ok(player.map_or_else(Scene::Failed, Scene::Film));
                    }
                    _ => {}
                }
                let read = cx.background_executor();
                if preview.kind == PreviewKind::Image {
                    let (image, play) = read
                        .spawn(async move {
                            let image = picture::read(&path);
                            let play = image.is_ok().then(|| motion::play(&path)).flatten();
                            (image, play)
                        })
                        .await;
                    return Ok(match image {
                        Ok(image) => {
                            moving = play;
                            Scene::Image(Arc::new(image))
                        }
                        Err(refusal) => Scene::Failed(refusal.text()),
                    });
                }
                let limit = preview.preview_size;
                let cut = preview.preview_size < preview.size;
                let line = read
                    .spawn(async move { look::read_text(&path, limit) })
                    .await;
                Ok(match line {
                    Ok(line) => Scene::Text { line, cut },
                    Err(_) => Scene::Failed("The preview file could not be read.".into()),
                })
            }
            .await
            .unwrap_or_else(|failure: Failure| Scene::Failed(text::failure(&failure)));
            let put =
                |scene, cx: &mut AsyncApp| this.update(cx, |this, cx| this.look_at(scene, cx));
            if put(scene, cx).is_err() {
                return;
            }
            // Whatever replaces this task ends the animation with it.
            let Some(moving) = moving else { return };
            while let Ok(motion::Step { image, rest }) = moving.recv().await {
                if put(Scene::Image(Arc::new(image)), cx).is_err() {
                    return;
                }
                cx.background_executor().timer(rest).await;
            }
        }));
    }

    /// Downloads a private copy and opens it in its own app.
    pub fn open_outside(&mut self, row: Row, cx: &mut Context<Self>) {
        if !look::safe_to_open(row.name()) {
            self.note = Some(format!(
                "“{}” is not a type Find3r opens directly. Download it instead.",
                row.name()
            ));
            cx.notify();
            return;
        }
        let object = self
            .place()
            .and_then(|place| client::object(place, crate::state::listing::Row::key(&row)));
        let Some(object) = object else { return };
        let scene = Scene::Opening;
        let row = Some(row);
        self.put_look(Some(Look { row, scene }), cx);
        let ask = self.client.fetch(&object);
        self.look_task = Some(self.task(ask, cx, |this, reply, cx| match reply {
            // The helper chose this path, so its name is checked again before anything runs.
            Ok(file) if look::safe_to_open(&file.path) => {
                this.put_look(None, cx);
                let path = this.outside.host.path(&file.path);
                (this.outside.open)(&path, cx);
            }
            Ok(_) => this.put_look(None, cx),
            Err(failure) => {
                this.put_look(None, cx);
                this.report(&failure);
            }
        }));
        cx.notify();
    }

    // Remote form

    pub fn new_remote(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.sheet = None;
        self.form = Some(Form::new(None, window, cx));
        cx.notify();
    }
    pub fn edit_remote(&mut self, id: &str, window: &mut Window, cx: &mut Context<Self>) {
        match self.remote_of(id) {
            Some(Remote::Ready { setting, .. }) => {
                let setting = setting.clone();
                self.form = Some(Form::new(Some(setting), window, cx));
            }
            Some(Remote::Broken { .. }) => self.ask_remove(id, cx),
            None => {}
        }
        cx.notify();
    }
    pub fn ask_remove(&mut self, id: &str, cx: &mut Context<Self>) {
        if let Some(remote) = self.remote_of(id) {
            self.sheet = Some(Sheet::Remove {
                id: id.into(),
                name: remote.name().into(),
            });
            cx.notify();
        }
    }
    pub fn remove_remote(&mut self, id: String, cx: &mut Context<Self>) {
        self.sheet = None;
        self.ask(self.client.remote_remove(&id), cx, |this, reply, cx| {
            if let Err(failure) = reply {
                this.report(&failure);
            }
            this.load_remote(cx);
        });
        cx.notify();
    }

    /// The secret stays in its field until it is saved, so that a refusal does not cost it.
    pub fn submit(&mut self, way: Way, window: &mut Window, cx: &mut Context<Self>) {
        let Some(form) = &mut self.form else { return };
        if matches!(form.outcome, Outcome::Waiting(_)) {
            return;
        }
        if way == Way::Anyway && !form.may_save_anyway(cx) {
            return;
        }
        let draft = form.tidy(window, cx);
        let (provider, endpoint) = (draft.provider, draft.endpoint.clone());
        let draft = match draft.check(form.saved.as_ref()) {
            Ok(draft) => draft,
            Err(why) => {
                form.outcome = Outcome::Refused { why, anyway: None };
                cx.notify();
                return;
            }
        };
        let ask = match way {
            Way::Connect => self.client.remote_connect(&draft),
            Way::Anyway => self.client.remote_save(&draft),
        };
        let task = self.task(ask, cx, move |this, reply, cx| match reply {
            Ok(remote) => {
                this.form = None;
                this.renew(remote.id(), cx);
                this.expanded.insert(remote.id().into());
                this.load_remote(cx);
            }
            Err(failure) => {
                if let Some(form) = &mut this.form {
                    // The fields were closed meanwhile, so this is what the provider was asked about.
                    let asked =
                        (failure.tag() == "ProviderError").then(|| Box::new(form.draft(cx)));
                    form.outcome = Outcome::Refused {
                        why: text::connect(&failure, provider, &endpoint),
                        anyway: asked,
                    };
                }
            }
        });
        if let Some(form) = &mut self.form {
            form.outcome = Outcome::Waiting(task);
        }
        cx.notify();
    }

    /// Closing the window ends the helper, which interrupts its jobs.
    pub fn may_quit(&mut self, cx: &mut Context<Self>) -> bool {
        if self.desktop.closing {
            return false;
        }
        let active = self.board.active();
        if active == 0 || self.dead {
            return true;
        }
        self.sheet = Some(Sheet::Quit { active });
        cx.notify();
        false
    }
}

#[cfg(test)]
mod test {
    use super::must_ask;
    use crate::contract::JobPlan;
    use serde_json::json;

    fn plan(kind: &str, count: u64, conflict: u64, notice: &[&str]) -> JobPlan {
        serde_json::from_value(json!({
            "jobId":"j","kind":kind,"count":count,"size":0,"label":"a",
            "rootCount":count,"root":[],"conflictCount":conflict,"conflict":[],"notice":notice
        }))
        .unwrap()
    }

    #[test]
    fn asks_before_anything_that_removes_replaces_or_carries_a_warning() {
        assert!(must_ask(&plan("delete", 1, 0, &[])));
        assert!(must_ask(&plan("move", 1, 0, &[])));
        assert!(must_ask(&plan("copy", 1, 1, &[])));
        assert!(must_ask(&plan("copy", 1, 0, &["metadata-loss"])));
        assert!(must_ask(&plan("rename", 40, 0, &[])));
        assert!(!must_ask(&plan("rename", 1, 0, &[])));
        assert!(!must_ask(&plan("upload-path", 40, 0, &[])));
    }
}
