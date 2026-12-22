//! The job panel's contents.
use crate::contract::{Job, JobKind, JobState};
use std::collections::BTreeMap;

#[derive(Default)]
pub struct Board {
    job: Vec<Job>,
    /// What each waiting job asks now, by job.
    question: BTreeMap<String, Question>,
}

/// One question as it was shown. The same item asked about again is another one, with another id.
struct Question {
    id: String,
    every: bool,
    answered: bool,
}

pub fn ended(state: JobState) -> bool {
    matches!(
        state,
        JobState::Succeeded | JobState::Failed | JobState::Canceled
    )
}

impl Board {
    /// Newest first.
    pub fn job(&self) -> &[Job] {
        &self.job
    }

    /// Replaces the whole board. Returns jobs that ended since the last one, because
    /// what they changed must be listed again.
    pub fn replace(&mut self, mut job: Vec<Job>) -> Vec<Job> {
        job.retain(|job| job.state != JobState::Planned);
        job.sort_by(|a, b| (b.created.epoch, &b.job_id).cmp(&(a.created.epoch, &a.job_id)));
        let done = job
            .iter()
            .filter(|now| {
                ended(now.state)
                    && self
                        .job
                        .iter()
                        .any(|old| old.job_id == now.job_id && !ended(old.state))
            })
            .cloned()
            .collect();
        self.job = job;
        self.question = self
            .job
            .iter()
            .filter(|job| job.state == JobState::Waiting)
            .filter_map(|job| {
                let id = &job.conflict.as_ref()?.question_id;
                let kept = self
                    .question
                    .remove(&job.job_id)
                    .filter(|old| old.id == *id);
                let question = kept.unwrap_or_else(|| Question {
                    id: id.clone(),
                    every: false,
                    answered: false,
                });
                Some((job.job_id.clone(), question))
            })
            .collect();
        done
    }

    /// Every open question, to tell a new one from one already shown.
    pub fn asked(&self) -> Vec<String> {
        self.question
            .values()
            .map(|question| question.id.clone())
            .collect()
    }
    /// The job's open question, if it is still this one.
    fn open(&mut self, job: &str, question: &str) -> Option<&mut Question> {
        self.question
            .get_mut(job)
            .filter(|open| open.id == question)
    }
    /// "Do this for every conflict" is ticked for this job's current question.
    pub fn every(&self, id: &str) -> bool {
        self.question.get(id).is_some_and(|question| question.every)
    }
    pub fn tick(&mut self, id: &str, question: &str, on: bool) {
        if let Some(question) = self.open(id, question) {
            question.every = on;
        }
    }
    pub fn answered(&self, id: &str) -> bool {
        self.question
            .get(id)
            .is_some_and(|question| question.answered)
    }
    /// Takes the one answer to this question, and says if it covers every conflict.
    /// `None` when that question is gone or its answer is on the way.
    pub fn answer(&mut self, id: &str, question: &str) -> Option<bool> {
        let question = self
            .open(id, question)
            .filter(|question| !question.answered)?;
        question.answered = true;
        Some(std::mem::take(&mut question.every))
    }
    /// The helper replied. If it still asks the same, that may be answered again.
    pub fn replied(&mut self, id: &str, question: &str) {
        if let Some(question) = self.open(id, question) {
            question.answered = false;
        }
    }

    pub fn active(&self) -> usize {
        self.job
            .iter()
            .filter(|job| {
                matches!(
                    job.state,
                    JobState::Queued | JobState::Running | JobState::Waiting
                )
            })
            .count()
    }
    /// The first job stopped at a conflict.
    pub fn waiting(&self) -> Option<&Job> {
        self.job
            .iter()
            .rev()
            .find(|job| job.state == JobState::Waiting && job.conflict.is_some())
    }
    /// Needs a person: a conflict, a failure or an interrupted job.
    pub fn attention(&self) -> bool {
        self.job.iter().any(|job| {
            matches!(
                job.state,
                JobState::Waiting | JobState::Failed | JobState::Interrupted
            )
        })
    }
}

/// Bytes when the job moves bytes, items otherwise.
pub fn progress(job: &Job) -> f32 {
    if job.state == JobState::Succeeded {
        return 1.;
    }
    let settled = job.done_count + job.skipped_count + job.failed_count + job.kept_count;
    let (done, all) = if job.size > 0 && job.kind != JobKind::Delete {
        (job.done_size, job.size)
    } else {
        (settled, job.count)
    };
    if all == 0 {
        0.
    } else {
        (done as f64 / all as f64).min(1.) as f32
    }
}

pub fn title(job: &Job) -> String {
    let verb = match job.kind {
        JobKind::Copy => "Copy",
        JobKind::Move => "Move",
        JobKind::Rename => "Rename",
        JobKind::Delete => "Delete",
        JobKind::Upload | JobKind::UploadPath => "Upload",
        JobKind::DownloadPath => "Download",
    };
    format!("{verb} {}", job.label)
}

#[cfg(test)]
pub(crate) mod test {
    use super::*;
    use serde_json::json;

    pub fn job(id: &str, state: &str, created: i64) -> Job {
        serde_json::from_value(json!({
            "jobId":id,"kind":"copy","state":state,"phase":"transfer","label":"3 items",
            "target":"photo","count":4,"doneCount":1,"skippedCount":0,"failedCount":0,
            "keptCount":0,"size":100,"doneSize":25,"current":null,"conflict":null,
            "action":["cancel"],"detail":null,
            "created":{"epoch":created,"label":""},"updated":{"epoch":created,"label":""}
        }))
        .unwrap()
    }

    #[test]
    fn shows_newest_first_and_hides_unconfirmed_plans() {
        let mut board = Board::default();
        board.replace(vec![
            job("a", "running", 1),
            job("b", "planned", 3),
            job("c", "queued", 2),
        ]);
        let id: Vec<_> = board.job().iter().map(|job| job.job_id.as_str()).collect();
        assert_eq!(id, ["c", "a"]);
        assert_eq!(board.active(), 2);
    }

    #[test]
    fn reports_a_job_once_when_it_ends() {
        let mut board = Board::default();
        assert!(board.replace(vec![job("a", "succeeded", 1)]).is_empty());
        board.replace(vec![job("a", "succeeded", 1), job("b", "running", 2)]);
        let done = board.replace(vec![job("a", "succeeded", 1), job("b", "failed", 2)]);
        assert_eq!(done.len(), 1);
        assert_eq!(done[0].job_id, "b");
        assert!(board.replace(vec![job("b", "failed", 2)]).is_empty());
        assert!(board.attention());
    }

    /// Always about the same file, so that only the id tells two questions apart.
    fn asking(id: &str, question: &str) -> Job {
        let mut job = job(id, "waiting", 1);
        job.conflict = serde_json::from_value(json!({"questionId":question,"item":0,"name":"a",
            "sourceSize":1,"targetSize":1,"targetModified":{"epoch":1,"label":""}}))
        .unwrap();
        job
    }

    #[test]
    fn a_tick_and_an_answer_belong_to_one_question_of_one_job() {
        let mut board = Board::default();
        board.replace(vec![asking("a", "a1"), asking("b", "b1")]);
        board.tick("a", "a1", true);
        assert_eq!(board.answer("b", "b1"), Some(false));
        assert_eq!(board.answer("b", "b1"), None, "already answered");
        assert_eq!(board.answer("a", "a0"), None, "not what it asks");
        board.replace(vec![asking("a", "a1"), asking("b", "b1")]);
        assert!(board.every("a"), "progress elsewhere keeps the tick");
    }

    #[test]
    fn the_same_file_asked_about_again_is_another_question() {
        let mut board = Board::default();
        board.replace(vec![asking("a", "first")]);
        board.tick("a", "first", true);
        assert_eq!(board.answer("a", "first"), Some(true));
        board.replace(vec![asking("a", "second")]);
        board.tick("a", "first", true);
        assert!(!board.every("a"), "the tick was for the first question");
        assert_eq!(board.answer("a", "first"), None, "so was this answer");
        assert_eq!(board.answer("a", "second"), Some(false));
        board.replied("a", "first");
        assert!(board.answered("a"), "a late reply is not about this one");
        board.replied("a", "second");
        assert!(!board.answered("a"));
    }

    #[test]
    fn progress_counts_bytes_or_else_items() {
        let mut one = job("a", "running", 1);
        assert_eq!(progress(&one), 0.25);
        one.kind = JobKind::Delete;
        one.done_count = 3;
        assert_eq!(progress(&one), 0.75);
        one.count = 0;
        assert_eq!(progress(&one), 0.);
        one.state = JobState::Succeeded;
        assert_eq!(progress(&one), 1.);
    }
}
