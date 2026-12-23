//! Questions over the window: plans with their counts, new folder, removals.
use super::{
    tone::Tone,
    widget::{self, Weight, button, col, count, icon, row, scrim, sheet},
};
use crate::{contract::*, finder::Finder, state::text};
use gpui::{prelude::*, *};
use gpui_component::input::{Input, InputEvent, InputState};

/// What the user chose, as it was when the plan was asked for.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Chosen {
    /// The first names, as far as they are known here.
    pub name: Vec<String>,
    /// How many items were chosen. A folder is one, whatever is in it.
    pub count: u64,
}
impl Chosen {
    pub const FIRST: usize = 3;

    /// The names under the question. A single item is named in the question itself.
    pub fn list(&self) -> Vec<String> {
        if self.count < 2 {
            return Vec::new();
        }
        self.name.iter().take(Self::FIRST).cloned().collect()
    }
    /// How many items the list leaves out.
    pub fn more(&self) -> u64 {
        self.count - self.list().len() as u64
    }
}

/// A question and all it says. It describes what the plan holds, whatever is selected by now.
pub struct Plan {
    pub id: String,
    pub kind: JobKind,
    pub chosen: Chosen,
    /// Counted so far.
    pub count: u64,
    pub size: u64,
    pub ready: Option<JobPlan>,
    pub policy: ConflictPolicy,
    pub starting: bool,
    pub _task: Task<()>,
}

pub enum Sheet {
    Plan(Plan),
    Folder {
        input: Entity<InputState>,
        fault: Option<String>,
        _enter: Subscription,
    },
    Remove {
        id: String,
        name: String,
    },
    Quit {
        active: usize,
    },
}

fn verb(kind: JobKind) -> &'static str {
    match kind {
        JobKind::Copy => "Copy",
        JobKind::Move => "Move",
        JobKind::Rename => "Rename",
        JobKind::Delete => "Delete",
        JobKind::Upload | JobKind::UploadPath => "Upload",
        JobKind::DownloadPath => "Download",
    }
}

/// The question in one sentence, always with the plan's count.
pub fn question(plan: &JobPlan, chosen: &Chosen) -> String {
    let item = count(plan.count, "item");
    // The label is a name only if one item was chosen.
    let what = match (plan.count, chosen.count) {
        (1, _) => format!("“{}”", plan.label),
        (_, 1) => format!("“{}” ({item})", plan.label),
        _ => item,
    };
    match plan.kind {
        JobKind::Delete => format!("Delete {what}? This cannot be undone here."),
        kind => format!("{} {what}?", verb(kind)),
    }
}

impl Finder {
    pub fn ask_folder(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.location().is_none() || self.dead {
            return;
        }
        let input = cx.new(|cx| InputState::new(window, cx).default_value("untitled folder"));
        input.update(cx, |input, cx| input.focus(window, cx));
        window.dispatch_action(Box::new(gpui_component::input::SelectAll), cx);
        let enter = cx.subscribe(&input, |this, _, event, cx| {
            if matches!(event, InputEvent::PressEnter { .. }) {
                this.submit_folder(cx);
            }
        });
        self.sheet = Some(Sheet::Folder {
            input,
            fault: None,
            _enter: enter,
        });
        cx.notify();
    }
    fn submit_folder(&mut self, cx: &mut Context<Self>) {
        let Some(Sheet::Folder { input, fault, .. }) = &mut self.sheet else {
            return;
        };
        let name = input.read(cx).value().trim().to_owned();
        *fault = match name.as_str() {
            "" => Some("Enter a name.".into()),
            "." | ".." => Some("This name cannot be used.".into()),
            name if name.contains('/') => Some("A name cannot contain “/”.".into()),
            _ => None,
        };
        if fault.is_none() {
            self.create_folder(name, cx);
        }
        cx.notify();
    }

    pub fn view_sheet(&self, window: &Window, tone: Tone, cx: &mut Context<Self>) -> Option<Div> {
        let cancel = |text: &'static str, enabled: bool, cx: &mut Context<Self>| {
            button(
                "cancel",
                text,
                Weight::Plain,
                enabled,
                tone,
                cx.listener(|this, _, window, cx| this.dismiss(window, cx)),
            )
        };
        let foot = || row().pt(px(6.)).gap(px(8.)).justify_end();
        let title = |text: String| {
            div()
                .font_weight(FontWeight::SEMIBOLD)
                .text_size(px(14.))
                .child(text)
        };
        let card = match self.sheet.as_ref()? {
            Sheet::Plan(plan) => return Some(self.view_plan(plan, window, tone, cx)),
            Sheet::Folder { input, fault, .. } => sheet(380., tone)
                .child(title("New folder".into()))
                .child(
                    div()
                        .debug_selector(|| "field-Folder".into())
                        .rounded(px(6.))
                        .bg(tone.field)
                        .child(Input::new(input).h(px(28.)).text_size(widget::TEXT)),
                )
                .children(
                    fault
                        .clone()
                        .map(|fault| div().text_color(tone.danger).child(fault)),
                )
                .child(foot().child(cancel("Cancel", true, cx)).child(button(
                    "create",
                    "Create",
                    Weight::Main,
                    true,
                    tone,
                    cx.listener(|this, _, _, cx| this.submit_folder(cx)),
                ))),
            Sheet::Remove { id, name } => {
                let id = id.clone();
                let name = widget::fitted(name, px(14.), px(250.), window);
                sheet(420., tone)
                    .child(title(format!("Remove “{name}” from Find3r?")))
                    .child(
                        "Its stored credential is deleted from this Mac. Nothing in its buckets changes.",
                    )
                    .child(foot().child(cancel("Cancel", true, cx)).child(button(
                        "remove",
                        "Remove",
                        Weight::Danger,
                        true,
                        tone,
                        cx.listener(move |this, _, _, cx| this.remove_remote(id.clone(), cx)),
                    )))
            }
            Sheet::Quit { active } => sheet(420., tone)
                .child(title(format!(
                    "Quit while {} running?",
                    match active {
                        1 => "1 job is".into(),
                        many => format!("{many} jobs are"),
                    }
                )))
                .child("They stop now. You can resume them the next time Find3r opens.")
                .child(foot().child(cancel("Keep Open", true, cx)).child(button(
                    "quit",
                    "Quit",
                    Weight::Danger,
                    true,
                    tone,
                    |_, _, cx| cx.quit(),
                ))),
        };
        Some(scrim(tone).child(card))
    }

    fn view_chosen(&self, chosen: &Chosen, window: &Window, tone: Tone) -> Option<Div> {
        let list = chosen.list();
        let more = chosen.more();
        (!list.is_empty()).then(|| {
            col()
                .gap(px(2.))
                .children(
                    list.iter()
                        .map(|name| widget::fitted(name, widget::TEXT, px(410.), window)),
                )
                .when(more > 0, |d| {
                    d.child(
                        div()
                            .text_color(tone.dim)
                            .child(format!("and {} more", widget::number(more))),
                    )
                })
        })
    }

    fn view_plan(&self, plan: &Plan, window: &Window, tone: Tone, cx: &mut Context<Self>) -> Div {
        let cancel = button(
            "cancel",
            "Cancel",
            Weight::Plain,
            !plan.starting,
            tone,
            cx.listener(|this, _, window, cx| this.dismiss(window, cx)),
        );
        let Some(ready) = &plan.ready else {
            return scrim(tone).child(
                sheet(420., tone)
                    .child(
                        div()
                            .font_weight(FontWeight::SEMIBOLD)
                            .child(format!("Preparing to {}…", verb(plan.kind).to_lowercase())),
                    )
                    .child(div().text_color(tone.dim).child(format!(
                        "{} found, {}",
                        count(plan.count, "item"),
                        widget::size(plan.size)
                    )))
                    .child(row().justify_end().child(cancel)),
            );
        };
        let danger = ready.kind == JobKind::Delete || plan.policy == ConflictPolicy::Replace;
        let choice = [
            (ConflictPolicy::Ask, "Ask for each"),
            (ConflictPolicy::KeepBoth, "Keep both"),
            (ConflictPolicy::Replace, "Replace"),
            (ConflictPolicy::Skip, "Skip"),
        ];
        scrim(tone).child(
            sheet(460., tone)
                .child(
                    div()
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_size(px(14.))
                        .line_clamp(4)
                        .child(question(ready, &plan.chosen)),
                )
                .children(self.view_chosen(&plan.chosen, window, tone))
                .child(div().text_color(tone.dim).child(format!(
                    "{}, {}",
                    count(ready.count, "item"),
                    widget::size(ready.size)
                )))
                .when(ready.conflict_count > 0, |d| {
                    let more = ready.conflict_count - ready.conflict.len().min(3) as u64;
                    d.child(format!(
                        "{} already in the destination:",
                        match ready.conflict_count {
                            1 => "1 item is".into(),
                            many => format!("{} items are", widget::number(many)),
                        }
                    ))
                    .child(
                        col()
                            .gap(px(2.))
                            .text_color(tone.dim)
                            .children(ready.conflict.iter().take(3).map(|conflict| {
                                widget::fitted(&conflict.name, widget::TEXT, px(410.), window)
                            }))
                            .when(more > 0, |d| {
                                d.child(format!("and {} more", widget::number(more)))
                            }),
                    )
                    .child(row().gap(px(6.)).children(
                        choice.into_iter().enumerate().map(|(at, (policy, text))| {
                            let on = plan.policy == policy;
                            row()
                                .id(("policy", at))
                                .h(px(26.))
                                .px(px(10.))
                                .rounded(px(7.))
                                .border_1()
                                .border_color(tone.line)
                                .bg(if on { tone.accent } else { tone.field })
                                .text_color(if on { tone.on_accent } else { tone.text })
                                .child(text)
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    if let Some(Sheet::Plan(plan)) = &mut this.sheet {
                                        plan.policy = policy;
                                        cx.notify();
                                    }
                                }))
                        }),
                    ))
                })
                .children(ready.notice.iter().map(|notice| {
                    row()
                        .items_start()
                        .gap(px(8.))
                        .child(icon("warning", 15., tone.caution))
                        .child(div().flex_1().min_w_0().child(text::notice(*notice)))
                }))
                .child(
                    row()
                        .pt(px(6.))
                        .gap(px(8.))
                        .justify_end()
                        .child(cancel)
                        .child(button(
                            "confirm",
                            format!("{} {}", verb(ready.kind), count(ready.count, "Item")),
                            if danger { Weight::Danger } else { Weight::Main },
                            !plan.starting,
                            tone,
                            cx.listener(|this, _, _, cx| this.confirm(cx)),
                        )),
                ),
        )
    }
}

#[cfg(test)]
mod test {
    use super::{Chosen, question};
    use serde_json::json;

    fn asked(label: &str, count: u64, chosen: Chosen) -> String {
        let plan = serde_json::from_value(json!({
            "jobId":"j","kind":"delete","count":count,"size":0,"label":label,
            "conflictCount":0,"conflict":[],"notice":[]
        }));
        question(&plan.unwrap(), &chosen)
    }
    fn chosen(name: &[&str], count: u64) -> Chosen {
        let name = name.iter().map(|name| name.to_string()).collect();
        Chosen { name, count }
    }

    #[test]
    fn one_item_is_named_and_several_are_counted() {
        let end = "This cannot be undone here.";
        assert_eq!(
            asked("a.txt", 1, chosen(&["a.txt"], 1)),
            format!("Delete “a.txt”? {end}")
        );
        assert_eq!(
            asked("trip", 4_000, chosen(&["trip"], 1)),
            format!("Delete “trip” (4,000 items)? {end}")
        );
        assert_eq!(
            asked("3 items", 4_002, chosen(&["a.txt", "b.txt", "trip"], 3)),
            format!("Delete 4,002 items? {end}")
        );
        assert_eq!(
            asked("5000 items", 5_000, Chosen::default()),
            format!("Delete 5,000 items? {end}")
        );
    }
    #[test]
    fn the_first_names_are_listed_and_the_rest_is_counted() {
        let many = chosen(&["a", "b", "c", "d"], 1_000);
        assert_eq!((many.list().len(), many.more()), (3, 997));
        let two = chosen(&["a", "b"], 2);
        assert_eq!((two.list(), two.more()), (vec!["a".into(), "b".into()], 0));
        assert!(chosen(&["a"], 1).list().is_empty(), "the question names it");
        // Rows of a manifest that are not held here have no name.
        assert_eq!(chosen(&[], 5_000).list().len(), 0);
    }
}
