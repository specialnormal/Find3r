//! Questions, jobs, previews and the remote form: everything that takes more than one reply.
use crate::{
    client::{self, Feed},
    contract::*,
    finder::{Finder, Report},
    picture,
    state::{job, place, text},
    view::{
        form::{Form, Outcome},
        look::{self, Look, Scene},
        sheet::{Chosen, Plan, Sheet},
    },
    wire::Failure,
};
use gpui::{prelude::*, *};
use std::{path::PathBuf, sync::Arc};
use uuid::Uuid;

/// The most paths one upload job takes.
const PATH_LIMIT: usize = 1_000;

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
        let chosen = match &request {
            JobRequest::Copy { source, .. }
            | JobRequest::Move { source, .. }
            | JobRequest::Delete { source } => self.chosen(source),
            JobRequest::Rename { source, .. } => Chosen {
                name: vec![place::name(&source.key)],
                count: 1,
            },
        };
        let feed = self.client.job_plan(&id, &request);
        self.prepare(id, kind, chosen, feed, cx);
    }
    pub fn plan_path(&mut self, request: PathRequest, cx: &mut Context<Self>) {
        let id = Uuid::new_v4().to_string();
        let kind = match request {
            PathRequest::UploadPath { .. } => JobKind::UploadPath,
            PathRequest::DownloadPath { .. } => JobKind::DownloadPath,
        };
        let chosen = match &request {
            PathRequest::UploadPath { path, .. } => Chosen {
                name: (path.iter().take(Chosen::FIRST))
                    .map(|path| path.rsplit('/').next().unwrap_or(path).to_owned())
                    .collect(),
                count: path.len() as u64,
            },
            PathRequest::DownloadPath { source, .. } => self.chosen(source),
        };
        let feed = self.client.path_plan(&id, &request);
        self.prepare(id, kind, chosen, feed, cx);
    }
    /// The names behind a source. A manifest has none of its own, so they are those of the rows it was made from.
    fn chosen(&self, source: &JobSource) -> Chosen {
        match &source.selection {
            Picked::Pick { key } => Chosen {
                name: (key.iter().take(Chosen::FIRST))
                    .map(|key| place::name(key))
                    .collect(),
                count: key.len() as u64,
            },
            Picked::Manifest { .. } if self.source().as_ref() == Some(source) => {
                self.selection_chosen()
            }
            Picked::Manifest { .. } => match &self.clip {
                Some(clip) if clip.source == *source => clip.chosen.clone(),
                _ => Chosen::default(),
            },
        }
    }
    /// The selection in words.
    pub(crate) fn selection_chosen(&self) -> Chosen {
        Chosen {
            name: (self
                .selection
                .first(&self.pane().listing, Chosen::FIRST)
                .iter())
            .map(|row| row.name().to_owned())
            .collect(),
            count: self.selection.count(),
        }
    }

    /// Counts, then asks or starts. Dropping the sheet drops the task, which drops the plan.
    fn prepare(
        &mut self,
        id: String,
        kind: JobKind,
        chosen: Chosen,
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
            chosen,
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

    // Files on this Mac

    pub fn choose_upload(&mut self, cx: &mut Context<Self>) {
        // Another folder may be open by the time the files are chosen.
        let Some(target) = self.location() else {
            return;
        };
        let option = PathPromptOptions {
            files: true,
            directories: true,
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
        let Some(source) = self.source() else { return };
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
    /// Follows the selection while Quick Look is open.
    pub fn relook(&mut self, cx: &mut Context<Self>) {
        if self.look.is_none() {
            return;
        }
        self.look_task = None;
        let Some((place, row)) = self.place().cloned().zip(self.selection.only().cloned()) else {
            return self.put_look(None, cx);
        };
        let object = client::object(&place, crate::state::listing::Row::key(&row));
        let Some(object) = object.filter(|_| row.addressable() && !row.is_folder()) else {
            let scene = Scene::Plain;
            let row = Some(row);
            return self.put_look(Some(Look { row, scene }), cx);
        };
        let scene = Scene::Loading;
        let row = Some(row);
        self.put_look(Some(Look { row, scene }), cx);
        let client = self.client.clone();
        self.look_task = Some(cx.spawn(async move |this, cx| {
            let scene = async {
                let known = |preview: &Preview| {
                    matches!(preview.kind, PreviewKind::Image | PreviewKind::Text)
                };
                let (preview, path) = client.show(&object, PreviewBound::Look, known).await?;
                let Some(path) = path else {
                    return Ok(Scene::Plain);
                };
                let read = cx.background_executor();
                if preview.kind == PreviewKind::Image {
                    let image = read.spawn(async move { picture::read(&path) }).await;
                    return Ok(match image {
                        Ok(image) => Scene::Image(Arc::new(image)),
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
            let _ = this.update(cx, |this, cx| {
                if let Some(Look { row, .. }) = this.look.take() {
                    this.put_look(Some(Look { row, scene }), cx);
                }
            });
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
                (this.outside.open)(file.path.as_ref(), cx);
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

    pub fn submit(&mut self, save: bool, window: &mut Window, cx: &mut Context<Self>) {
        let Some(form) = &mut self.form else { return };
        if form.outcome == Outcome::Waiting {
            return;
        }
        let draft = match form.draft(cx).check(form.saved.as_ref()) {
            Ok(draft) => draft,
            Err(why) => {
                form.outcome = Outcome::Refused(why.into());
                cx.notify();
                return;
            }
        };
        form.outcome = Outcome::Waiting;
        let own = form.id.clone();
        if save {
            // Sent once. The fields that held it are replaced, along with their undo history.
            let ask = self.client.remote_save(&draft);
            drop(draft);
            form.forget_secret(window, cx);
            self.ask(ask, cx, move |this, reply, cx| match reply {
                Ok(remote) => {
                    this.form = None;
                    this.catalog.remove(remote.id());
                    this.expanded.insert(remote.id().into());
                    this.load_remote(cx);
                }
                Err(failure) => this.refuse(&own, &failure),
            });
        } else {
            let ask = self.client.remote_test(&draft);
            self.ask(ask, cx, move |this, reply, _| match reply {
                Ok(check) => {
                    if let Some(form) = this.form.as_mut().filter(|form| form.id == own) {
                        form.outcome = Outcome::Passed(check);
                    }
                }
                Err(failure) => this.refuse(&own, &failure),
            });
        }
        cx.notify();
    }
    fn refuse(&mut self, id: &str, failure: &Failure) {
        match self.form.as_mut().filter(|form| form.id == id) {
            Some(form) => form.outcome = Outcome::Refused(text::failure(failure)),
            None => self.report(failure),
        }
    }

    /// Closing the window ends the helper, which interrupts its jobs.
    pub fn may_quit(&mut self, cx: &mut Context<Self>) -> bool {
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
            "conflictCount":conflict,"conflict":[],"notice":notice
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
