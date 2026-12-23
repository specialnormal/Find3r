//! The search field: it narrows the rows that are loaded, or asks for every key that begins with its text.
use crate::{contract::ViewMode, finder::Finder, state::place};
use gpui::{Context, Task};
use std::time::Duration;

/// How long typing pauses before the rows are filtered, and before the provider is asked.
const FILTER: Duration = Duration::from_millis(140);
const PREFIX: Duration = Duration::from_millis(350);

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Scope {
    #[default]
    Loaded,
    Prefix,
}

#[derive(Default)]
pub struct Search {
    pub text: String,
    pub scope: Scope,
    /// Waits for a pause in typing.
    wait: Option<Task<()>>,
}
impl Search {
    /// What the loaded rows are narrowed to.
    pub fn filter(&self) -> &str {
        match self.scope {
            Scope::Loaded => &self.text,
            Scope::Prefix => "",
        }
    }
}

impl Finder {
    /// The rows are those of a search and not of a folder.
    pub fn searching(&self) -> bool {
        self.pane().search.is_some()
    }
    /// The view that is drawn. What a search found lies in many folders, so there are no columns to show.
    pub fn shape(&self) -> ViewMode {
        match self.style.view {
            ViewMode::Column if self.searching() => ViewMode::List,
            view => view,
        }
    }

    pub(crate) fn seek_text(&mut self, text: String, cx: &mut Context<Self>) {
        if self.search.text != text {
            self.search.text = text;
            self.seek(cx);
        }
    }
    pub fn seek_in(&mut self, scope: Scope, cx: &mut Context<Self>) {
        if self.search.scope != scope && (scope == Scope::Loaded || self.location().is_some()) {
            self.search.scope = scope;
            self.seek(cx);
        }
    }
    fn seek(&mut self, cx: &mut Context<Self>) {
        cx.notify();
        self.search.wait = None;
        if self.search.scope == Scope::Prefix && !self.search.text.is_empty() {
            self.search.wait = Some(cx.spawn(async move |this, cx| {
                cx.background_executor().timer(PREFIX).await;
                let _ = this.update(cx, |this, cx| this.search_prefix(cx));
            }));
            return;
        }
        if self.searching() {
            return self.lay_folder(cx);
        }
        if self.location().is_none() {
            self.show_bucket(cx);
        }
        self.rearrange(FILTER, cx);
    }

    /// One pane with everything found takes the place of all others.
    fn search_prefix(&mut self, cx: &mut Context<Self>) {
        let Some(location) = self.location() else {
            return;
        };
        let start = location.prefix + &place::encode(&self.search.text);
        if self.pane().search.as_ref() == Some(&start) {
            return;
        }
        let mut pane = self.make_pane(self.place().cloned());
        pane.search = Some(start);
        self.forget(cx);
        for old in std::mem::replace(&mut self.pane, vec![pane]) {
            self.close(old, cx);
        }
        self.active = 0;
        self.open(0, Duration::ZERO, cx);
        cx.notify();
    }

    fn lay_folder(&mut self, cx: &mut Context<Self>) {
        self.forget(cx);
        if let Some(place) = self.place().cloned() {
            self.lay(&place, cx);
        }
    }
    /// Forgets what was searched. The rows change when the panes are laid out or arranged again.
    pub(crate) fn stop_search(&mut self) {
        self.search = Search::default();
        self.filtering = false;
    }
    /// Back to the folder the search began in.
    pub(crate) fn leave_search(&mut self, cx: &mut Context<Self>) {
        self.stop_search();
        self.seek(cx);
    }
}
