//! Get Info and the job panel on the right; path and status bars below.
use super::{
    carry,
    tone::Tone,
    widget::{self, SMALL, Weight, bar, button, col, count, icon, picture, row},
};
use crate::{
    contract::*,
    finder::{Detail, Finder, Report},
    press::{named, named_by},
    state::{job, place::Place, text},
    view::look::art,
};
use gpui::{prelude::*, *};
use gpui_component::checkbox::Checkbox;

const INFO: Pixels = px(272.);
const JOB: Pixels = px(320.);
/// With less than this left for the rows, the panels stand one above the other.
const ROOM: Pixels = px(360.);

fn state(job: &Job) -> String {
    match job.state {
        JobState::Planned => "Planned".into(),
        JobState::Queued => "Waiting for another job on the same folder".into(),
        JobState::Running if job.phase == JobPhase::Delete && job.kind != JobKind::Delete => {
            "Copies verified, removing originals".into()
        }
        JobState::Running => {
            let done = job.done_count + job.skipped_count + job.failed_count + job.kept_count;
            format!("{} of {}", widget::number(done), count(job.count, "item"))
        }
        JobState::Waiting => "Needs your answer".into(),
        JobState::Succeeded => "Done".into(),
        JobState::Failed => "Failed".into(),
        JobState::Canceled => "Canceled".into(),
        JobState::Interrupted => "Interrupted".into(),
    }
}
/// What did not simply succeed.
fn exception(job: &Job) -> Option<String> {
    let part: Vec<_> = [
        (job.failed_count, "failed"),
        (job.skipped_count, "skipped"),
        (job.kept_count, "kept at the source"),
    ]
    .into_iter()
    .filter(|(count, _)| *count > 0)
    .map(|(count, what)| format!("{} {what}", widget::number(count)))
    .collect();
    (!part.is_empty()).then(|| part.join(", "))
}

/// How old the rows of a copy are, and whether newer ones are on their way. `None` for rows that are no copy.
pub(super) fn copied(meta: &Listing) -> Option<String> {
    let label = &meta.seen.as_ref()?.label;
    if meta.phase != ListingPhase::Failed {
        return Some(format!("as of {label}, checking…"));
    }
    let why = meta.failure.as_ref().map(text::typed).unwrap_or_default();
    Some(format!("as of {label}, not updated. {why}"))
}

impl Finder {
    fn view_info(&self, width: Pixels, window: &Window, tone: Tone, cx: &mut Context<Self>) -> Div {
        let fact = |name: &'static str, value: String| {
            col()
                .gap(px(1.))
                .child(div().text_size(SMALL).text_color(tone.dim).child(name))
                .child(div().child(value))
        };
        let mut body = col().gap(px(10.)).p(px(16.));
        if let Some(item) = self.selection.only() {
            body = body
                .child(row().justify_center().child(picture(art(item), 84.)))
                .child(
                    div()
                        .text_center()
                        .font_weight(FontWeight::SEMIBOLD)
                        .line_clamp(4)
                        .debug_selector(|| format!("info-{}", item.name()))
                        .child(widget::fitted(item.name(), widget::TEXT, INFO * 3., window)),
                );
            match &self.detail {
                Some(Detail::Loading) => {
                    body = body.child(div().text_color(tone.dim).child("Loading…"))
                }
                Some(Detail::Failed(why)) => {
                    body = body.child(div().text_color(tone.danger).child(why.clone()))
                }
                Some(Detail::Ready(detail)) => match detail.as_ref() {
                    ObjectDetail::Folder { r#ref, marker, .. } => {
                        body = body
                            .child(fact("Kind", "Folder".into()))
                            .child(fact("Bucket", r#ref.bucket.clone()))
                            .when(!marker, |d| {
                                d.child(div().text_color(tone.dim).child(
                                    "This folder has no marker. It disappears when its last item is removed.",
                                ))
                            })
                    }
                    ObjectDetail::Object {
                        r#ref,
                        size,
                        modified,
                        etag,
                        content_type,
                        storage_class,
                        metadata,
                        race,
                        ..
                    } => {
                        body = body
                            .child(fact("Size", format!("{} ({} bytes)", widget::size(*size), widget::number(*size))))
                            .child(fact("Modified", modified.label.clone()))
                            .child(fact("Type", content_type.clone()))
                            .child(fact("Bucket", r#ref.bucket.clone()))
                            .child(fact("Key", crate::state::place::decode(&r#ref.key)))
                            .child(fact("ETag (not a checksum)", etag.clone()))
                            .children(storage_class.clone().map(|class| fact("Storage class", class)))
                            .children(metadata.iter().map(|(name, value)| {
                                col()
                                    .gap(px(1.))
                                    .child(div().text_size(SMALL).text_color(tone.dim).child(name.clone()))
                                    .child(value.clone())
                            }))
                            .when(*race, |d| {
                                d.child(
                                    row()
                                        .items_start()
                                        .gap(px(6.))
                                        .child(icon("warning", 14., tone.caution))
                                        .child(div().flex_1().min_w_0().text_size(SMALL).child(text::notice(JobNotice::Race))),
                                )
                            })
                    }
                },
                None => {}
            }
        } else if self.selection.is_empty() {
            body =
                body.child(fact("Folder", self.title()))
                    .children(self.pane().meta.as_ref().map(|meta| {
                        fact(
                            // A copy is of everything that was there.
                            if meta.complete || meta.seen.is_some() {
                                "Contents"
                            } else {
                                "Contents so far"
                            },
                            count(meta.loaded_count, "item"),
                        )
                    }));
        } else {
            body = body
                .child(fact("Selected", count(self.selection.count(), "item")))
                .child(fact(
                    "Size, folders not included",
                    widget::size(self.selection.size(Row::size)),
                ));
        }
        self.side(width, "Info", body.into_any_element(), tone)
            .child(self.close_side("close-info", tone, cx, |this, cx| this.toggle_info(cx)))
    }

    /// The panels beside the rows, and their width.
    pub fn view_side(
        &self,
        whole: Pixels,
        window: &Window,
        tone: Tone,
        cx: &mut Context<Self>,
    ) -> (Option<Div>, Pixels) {
        let stacked = self.inspecting && self.panel && whole - INFO - JOB < ROOM;
        let width = match (self.inspecting, self.panel) {
            (false, false) => return (None, px(0.)),
            (true, false) => INFO,
            (true, true) if !stacked => INFO + JOB,
            _ => JOB,
        };
        let info = self
            .inspecting
            .then(|| self.view_info(if stacked { JOB } else { INFO }, window, tone, cx));
        let job = self.panel.then(|| self.view_job(window, tone, cx));
        let base = div().flex().flex_none().h_full().w(width);
        let base = if stacked {
            base.flex_col()
                .children(info.map(|info| info.border_b_1()))
                .children(job)
        } else {
            base.children(info).children(job)
        };
        (Some(base), width)
    }

    fn side(&self, width: Pixels, title: &'static str, body: AnyElement, tone: Tone) -> Div {
        col()
            .relative()
            .w(width)
            // Side by side both are as high as the window, and stacked they share its height.
            .flex_shrink()
            .min_h_0()
            .h_full()
            .bg(tone.bar)
            .border_l_1()
            .border_color(tone.line)
            .child(
                row()
                    .h(px(36.))
                    .flex_none()
                    .px(px(16.))
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(title),
            )
            .child(
                div()
                    .id(title)
                    .flex_1()
                    .min_h_0()
                    .overflow_y_scroll()
                    .child(body),
            )
    }
    fn close_side(
        &self,
        id: &'static str,
        tone: Tone,
        cx: &mut Context<Self>,
        close: fn(&mut Self, &mut Context<Self>),
    ) -> Stateful<Div> {
        div()
            .id(id)
            .debug_selector(|| id.into())
            .absolute()
            .top(px(8.))
            .right(px(10.))
            .p(px(4.))
            .rounded(px(5.))
            .hover(move |d| d.bg(tone.hover))
            .child(icon("close", 12., tone.dim))
            .on_click(cx.listener(move |this, _, _, cx| {
                close(this, cx);
                cx.notify()
            }))
    }

    fn view_job(&self, window: &Window, tone: Tone, cx: &mut Context<Self>) -> Div {
        // By job, because one that arrives moves the others down.
        let list = self.board.job();
        let body = if list.is_empty() {
            div()
                .p(px(16.))
                .text_color(tone.dim)
                .child("No jobs. Copies, moves, uploads and downloads appear here.")
        } else {
            col().children(
                list.iter()
                    .enumerate()
                    .map(|(at, job)| self.view_card(at, job, window, tone, cx)),
            )
        };
        self.side(JOB, "Jobs", body.into_any_element(), tone)
            .child(self.close_side("close-job", tone, cx, |this, _| this.panel = false))
    }

    fn view_card(
        &self,
        at: usize,
        job: &Job,
        window: &Window,
        tone: Tone,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let room = JOB - px(34.);
        let line = |text: &str| widget::fitted(text, SMALL, room, window);
        let small = |text: SharedString, color: Hsla| {
            div()
                .text_size(SMALL)
                .text_color(color)
                .whitespace_nowrap()
                .child(text)
        };
        let live = matches!(
            job.state,
            JobState::Running | JobState::Queued | JobState::Waiting | JobState::Interrupted
        );
        let color = match job.state {
            JobState::Failed => tone.danger,
            JobState::Waiting | JobState::Interrupted => tone.caution,
            _ => tone.dim,
        };
        let act = |action: JobAction, text: &'static str, cx: &mut Context<Self>| {
            let id = job.job_id.clone();
            button(
                SharedString::from(format!("{text}-{at}")),
                text,
                Weight::Plain,
                !self.dead,
                tone,
                cx.listener(move |this, _, _, cx| this.act(&id, action, cx)),
            )
        };
        let conflict = job
            .conflict
            .as_ref()
            .filter(|_| job.state == JobState::Waiting);
        col()
            .id(named("job", &job.job_id))
            .debug_selector(|| format!("job-{at}"))
            .px(px(16.))
            .py(px(12.))
            .gap(px(6.))
            .border_b_1()
            .border_color(tone.line)
            .child(div().whitespace_nowrap().child(widget::fitted(
                &job::title(job),
                widget::TEXT,
                room,
                window,
            )))
            .children(
                job.target
                    .as_ref()
                    .map(|target| small(line(&format!("to {target}")), tone.dim)),
            )
            .when(live, |d| d.child(bar(job::progress(job), tone)))
            .child(small(state(job).into(), color))
            .when(live && job.size > 0 && job.kind != JobKind::Delete, |d| {
                d.child(small(
                    format!(
                        "{} of {}",
                        widget::size(job.done_size),
                        widget::size(job.size)
                    )
                    .into(),
                    tone.dim,
                ))
            })
            .children(
                job.current
                    .as_ref()
                    .filter(|_| job.state == JobState::Running)
                    .map(|current| small(line(current), tone.dim)),
            )
            .children(exception(job).map(|text| small(text.into(), tone.caution)))
            .children(job.detail.as_ref().map(|detail| {
                div()
                    .text_size(SMALL)
                    .text_color(tone.dim)
                    .line_clamp(4)
                    .child(detail.clone())
            }))
            .children(conflict.map(|asked| {
                let conflict = &asked.conflict;
                let choice = [
                    (ConflictChoice::KeepBoth, "Keep Both", Weight::Plain),
                    (ConflictChoice::Skip, "Skip", Weight::Plain),
                    (ConflictChoice::Replace, "Replace", Weight::Danger),
                ];
                col()
                    .id(named("question", &asked.question_id))
                    .gap(px(6.))
                    .p(px(10.))
                    .rounded(px(8.))
                    .bg(tone.caution.opacity(0.12))
                    .child(div().whitespace_nowrap().child(widget::fitted(
                        &format!("“{}” already exists", conflict.name),
                        widget::TEXT,
                        room - px(20.),
                        window,
                    )))
                    .child(small(
                        format!("New: {}", widget::size(conflict.source_size)).into(),
                        tone.dim,
                    ))
                    .child(small(
                        format!(
                            "Existing: {}, {}",
                            widget::size(conflict.target_size),
                            conflict.target_modified.label
                        )
                        .into(),
                        tone.dim,
                    ))
                    .child(
                        div().debug_selector(|| format!("every-{at}")).child(
                            Checkbox::new(("every", at))
                                .label("Do this for every conflict in this job")
                                .checked(self.board.every(&job.job_id))
                                .on_click(cx.listener({
                                    let id = job.job_id.clone();
                                    let question = asked.question_id.clone();
                                    move |this, on: &bool, _, cx| {
                                        this.board.tick(&id, &question, *on);
                                        cx.notify()
                                    }
                                })),
                        ),
                    )
                    .child(
                        row()
                            .gap(px(6.))
                            .children(choice.map(|(choice, text, weight)| {
                                let id = job.job_id.clone();
                                let question = asked.question_id.clone();
                                button(
                                    SharedString::from(format!("{text}-{at}")),
                                    text,
                                    weight,
                                    !self.dead && !self.board.answered(&id),
                                    tone,
                                    cx.listener(move |this, _, _, cx| {
                                        this.resolve(&id, &question, choice, cx)
                                    }),
                                )
                            })),
                    )
            }))
            .children(self.view_report(job, window, tone))
            .child(
                row()
                    .gap(px(6.))
                    .when(exception(job).is_some(), |d| {
                        let id = job.job_id.clone();
                        let shown = self.report.contains_key(&id);
                        d.child(button(
                            SharedString::from(format!("Details-{at}")),
                            if shown { "Hide Details" } else { "Details" },
                            Weight::Plain,
                            !self.dead,
                            tone,
                            cx.listener(move |this, _, _, cx| this.toggle_report(&id, cx)),
                        ))
                    })
                    .children(job.action.iter().filter_map(|action| {
                        Some(match action {
                            JobAction::Cancel => act(*action, "Cancel", cx),
                            JobAction::Resume => act(*action, "Resume", cx),
                            JobAction::Dismiss => act(*action, "Dismiss", cx),
                            JobAction::Resolve | JobAction::Reselect => return None,
                        })
                    })),
            )
    }

    /// Each item that did not simply succeed, and why.
    fn view_report(&self, job: &Job, window: &Window, tone: Tone) -> Option<Div> {
        let report = self.report.get(&job.job_id)?;
        let room = JOB - px(56.);
        let small = |text: SharedString| div().text_size(SMALL).text_color(tone.dim).child(text);
        let body = col().gap(px(6.)).p(px(10.)).rounded(px(8.)).bg(tone.hover);
        Some(match report {
            Report::Loading => body.child(small("Loading…".into())),
            Report::Failed => body.child(small("The report cannot be read.".into())),
            Report::Ready(report) => {
                let more = report.total.saturating_sub(report.item.len() as u64);
                body.children(report.item.iter().map(|item| {
                    let name = item.name.clone();
                    col()
                        .debug_selector(|| format!("report-{name}"))
                        .child(div().whitespace_nowrap().child(widget::fitted(
                            &item.name,
                            widget::TEXT,
                            room,
                            window,
                        )))
                        .child(small(item.detail.clone().into()).line_clamp(3))
                }))
                .when(more > 0, |d| {
                    d.child(small(format!("and {} more", widget::number(more)).into()))
                })
            }
        })
    }

    pub fn view_path(
        &self,
        room: Pixels,
        window: &Window,
        tone: Tone,
        cx: &mut Context<Self>,
    ) -> Option<Div> {
        let place = self.place()?;
        let remote = self
            .remote_of(&place.remote)
            .map_or("Remote", |remote| remote.name());
        let mut step = vec![(remote.to_owned(), Place::remote(&place.remote))];
        step.extend(place.trail());
        // A deep path keeps its first two steps and its last three.
        let hidden = step.len().saturating_sub(6);
        if hidden > 0 {
            step.drain(2..2 + hidden);
        }
        let each = ((room - px(24.)) / step.len() as f32 - px(40.)).max(px(24.));
        let last = step.len() - 1;
        Some(
            row()
                .h(px(26.))
                .flex_none()
                .px(px(12.))
                .gap(px(3.))
                .overflow_hidden()
                .bg(tone.bar)
                .border_t_1()
                .border_color(tone.line)
                .text_size(SMALL)
                .text_color(tone.dim)
                .children(step.into_iter().enumerate().map(|(at, (name, target))| {
                    let lands = self.lands(&target, window, cx);
                    let label = name.clone();
                    let name = widget::fitted(&name, SMALL, each, window);
                    let step = row()
                        .id(named_by("step", Some(&target)))
                        .debug_selector(|| format!("step-{at}-{label}"));
                    row()
                        .flex_none()
                        .gap(px(3.))
                        .when(at > 0, |d| d.child(icon("chevron-right", 9., tone.dim)))
                        .when(at == 2 && hidden > 0, |d| {
                            d.child("…").child(icon("chevron-right", 9., tone.dim))
                        })
                        .child(
                            carry::target(step, target.clone(), None, cx)
                                .when(lands, |d| d.bg(tone.accent.opacity(0.28)))
                                .px(px(3.))
                                .gap(px(4.))
                                .rounded(px(4.))
                                .whitespace_nowrap()
                                .hover(move |d| d.bg(tone.hover))
                                .child(match at {
                                    0 => icon("server", 12., tone.dim).into_any_element(),
                                    1 => icon("bucket", 12., tone.dim).into_any_element(),
                                    _ => picture("folder", 13.).into_any_element(),
                                })
                                .child(name)
                                .when(at == last, |d| d.text_color(tone.text))
                                .on_click(cx.listener(move |this, _, window, cx| {
                                    window.focus(&this.focus);
                                    this.go(target.clone(), cx)
                                })),
                        )
                })),
        )
    }

    /// What the status bar says, and the button beside it when more can be done.
    pub fn status(&self) -> (String, Option<&'static str>) {
        if !self.selection.is_empty() {
            let size = self.selection.size(Row::size);
            let chosen = widget::number(self.selection.count());
            let mut text = if self.selection.manifest().is_some() {
                format!("{chosen} loaded items selected")
            } else {
                format!(
                    "{chosen} of {} selected",
                    widget::number(self.pane().listing.count() as u64)
                )
            };
            if size > 0 {
                text += &format!(", {}", widget::size(size));
            }
            if self.selection.more_exist() {
                text += ", more exist";
            }
            return (text, None);
        }
        let Some(meta) = &self.pane().meta else {
            return match (self.pane().opening, self.place()) {
                (true, _) => ("Loading…".into(), None),
                (false, Some(_)) if self.pane().fault.is_none() => {
                    (count(self.pane().listing.count() as u64, "bucket"), None)
                }
                _ => (String::new(), None),
            };
        };
        let loaded = widget::number(meta.loaded_count);
        let later = self.later(self.active());
        let match_ = (!meta.arrangement.filter.is_empty()).then(|| {
            format!(
                "{} in ",
                count(meta.row_count as u64, "match").replace("matchs", "matches")
            )
        });
        let first = if match_.is_some() {
            "the first"
        } else {
            "The first"
        };
        let lead = match_.unwrap_or_default();
        if let Some(copy) = copied(meta) {
            return (
                format!("{lead}{}, {copy}", count(meta.loaded_count, "item")),
                (meta.phase == ListingPhase::Failed).then_some("Try Again"),
            );
        }
        match meta.phase {
            ListingPhase::Complete => (format!("{lead}{}", count(meta.loaded_count, "item")), None),
            ListingPhase::Loading => (
                format!("{lead}{loaded} items so far, loading…{later}"),
                None,
            ),
            ListingPhase::Idle => (format!("{lead}{loaded} items so far.{later}"), None),
            ListingPhase::Paused => (
                format!("{lead}{first} {loaded} items. More exist."),
                Some("Load More"),
            ),
            ListingPhase::Full => (
                format!(
                    "{lead}{first} {loaded} items, the most Find3r lists. Search by prefix to find the rest."
                ),
                None,
            ),
            ListingPhase::Crowded => (
                format!("{lead}{first} {loaded} items. Close other folders to load more."),
                None,
            ),
            ListingPhase::Failed => (
                format!(
                    "{lead}{loaded} items, then loading failed. {}",
                    meta.failure.as_ref().map(text::typed).unwrap_or_default()
                ),
                Some("Try Again"),
            ),
        }
    }

    /// Said while groups are chosen and the rows still come in the provider's order.
    pub fn later(&self, at: usize) -> &'static str {
        if self.style.group != GroupField::None && self.pane[at].unsorted() {
            " Groups appear when loading pauses or ends."
        } else {
            ""
        }
    }

    pub fn view_status(
        &self,
        room: Pixels,
        window: &Window,
        tone: Tone,
        cx: &mut Context<Self>,
    ) -> Div {
        let (text, more) = self.status();
        let text = widget::fitted(&text, SMALL, room - px(150.), window);
        row()
            .h(px(26.))
            .flex_none()
            .justify_center()
            .gap(px(10.))
            .bg(tone.bar)
            .border_t_1()
            .border_color(tone.line)
            .text_size(SMALL)
            .text_color(tone.dim)
            .whitespace_nowrap()
            .child(text)
            .children(more.map(|label| {
                div()
                    .id("more")
                    .debug_selector(|| "more".into())
                    .px(px(8.))
                    .rounded(px(5.))
                    .bg(tone.hover)
                    .text_color(tone.text)
                    .child(label)
                    .on_click(cx.listener(|this, _, _, cx| {
                        if matches!(&this.pane().meta, Some(meta) if meta.phase == ListingPhase::Paused) {
                            this.more(this.active(), cx)
                        } else {
                            this.reload(cx)
                        }
                    }))
            }))
    }
}
