//! Settings, the daily look for a newer version, and the notice about reports.
use crate::{
    client::Ask,
    contract::{Report, ReportState, Update},
    finder::Finder,
    state::{
        setting::{self, Offer, release},
        text,
    },
    view::sheet::Sheet,
    wire::Failure,
};
use gpui::*;
use std::time::Duration;

/// How often the window reminds the helper, which knows when a day has passed. It may be open for weeks.
const REMIND: Duration = Duration::from_secs(60 * 60);

impl Finder {
    pub fn open_setting(&mut self, cx: &mut Context<Self>) {
        if self.dead {
            return;
        }
        self.sheet = Some(Sheet::Setting);
        self.setting.update_fault = None;
        self.setting.report_fault = None;
        self.setting.cache_fault = None;
        self.setting.cleared = false;
        if !self.desktop.native() {
            self.hear_update(self.client.update_recall(), cx);
        }
        self.ask(self.client.report_recall(), cx, |this, reply, _| {
            this.put_report(reply, false)
        });
        self.ask(self.client.cache_stat(), cx, |this, reply, _| match reply {
            Ok(cache) => this.setting.cache = Some(cache),
            Err(failure) => this.setting.cache_fault = told(&failure),
        });
        cx.notify();
    }

    /// Asks what is known, and then reminds the helper for as long as this helper lives.
    pub(crate) fn remind(&self, cx: &mut Context<Self>) -> Task<()> {
        let report = self.client.report_recall();
        let recall = (!self.desktop.native()).then(|| self.client.update_recall());
        cx.spawn(async move |this, cx| {
            if let Ok(report) = report.await {
                let _ = this.update(cx, |this, cx| {
                    this.setting.report = Some(report);
                    cx.notify();
                });
            }
            if let Some(recall) = recall
                && let Ok(update) = recall.await
            {
                let _ = this.update(cx, |this, cx| {
                    this.setting.update = Some(update);
                    cx.notify();
                });
            }
            loop {
                if this.update(cx, |this, cx| this.look_daily(cx)).is_err() {
                    return;
                }
                cx.background_executor().timer(REMIND).await;
            }
        })
    }
    /// Nobody waits for it, so nobody hears that it failed. Whoever pressed the button gets their own answer.
    fn look_daily(&mut self, cx: &mut Context<Self>) {
        if self.desktop.native() {
            if !self.desktop.preparing && !self.desktop.open {
                self.desktop.send(crate::update::Action::Daily);
            }
            return;
        }
        let update = self.setting.update.as_ref();
        if self.setting.checking || update.and_then(|update| update.automatic) != Some(true) {
            return;
        }
        self.ask(self.client.update_check(true), cx, |this, reply, _| {
            if let Ok(update) = reply
                && !this.setting.checking
            {
                this.setting.update = Some(update);
            }
        });
    }

    pub fn check_update(&mut self, cx: &mut Context<Self>) {
        if self.desktop.native() {
            self.desktop.send(crate::update::Action::Check);
            return;
        }
        if self.setting.checking {
            return;
        }
        self.setting.checking = true;
        self.setting.update_fault = None;
        self.ask(self.client.update_check(false), cx, |this, reply, _| {
            this.setting.checking = false;
            this.put_update(reply);
        });
        cx.notify();
    }
    pub fn choose_update(&mut self, automatic: bool, cx: &mut Context<Self>) {
        if self.desktop.native() {
            self.desktop.send(crate::update::Action::Choose(automatic));
            return;
        }
        self.ask(
            self.client.update_choose(automatic),
            cx,
            |this, reply, cx| {
                this.put_update(reply);
                this.look_daily(cx);
            },
        );
    }
    fn hear_update(&mut self, ask: Ask<Update>, cx: &mut Context<Self>) {
        self.ask(ask, cx, |this, reply, _| this.put_update(reply));
    }
    fn put_update(&mut self, reply: Result<Update, Failure>) {
        match reply {
            Ok(update) => {
                self.setting.update = Some(update);
                self.setting.update_fault = None;
            }
            Err(failure) => self.setting.update_fault = told(&failure),
        }
    }

    /// Tells the helper that the notice about reports is on the screen, once for each helper.
    pub(crate) fn tell_shown(&mut self, cx: &mut Context<Self>) {
        // Everything that lies over the whole window, sidebar included.
        let covered =
            self.sheet.is_some() || self.form.is_some() || self.look.is_some() || self.desktop.open;
        let seen = self.sidebar && !covered && !self.dead;
        if !seen || self.setting.shown || self.setting.offer(false) != Some(Offer::Report) {
            return;
        }
        self.setting.shown = true;
        // When it fails nothing is reported, and the notice is back at the next start.
        self.ask(self.client.report_show(), cx, |this, reply, _| {
            if let Ok(report) = reply {
                this.setting.report = Some(report);
            }
        });
    }
    pub fn choose_report(&mut self, enabled: bool, cx: &mut Context<Self>) {
        self.ask(
            self.client.report_choose(enabled),
            cx,
            move |this, reply, _| this.put_report(reply, !enabled),
        );
    }
    fn put_report(&mut self, reply: Result<Report, Failure>, no: bool) {
        match reply {
            Ok(report) => {
                self.setting.report = Some(report);
                self.setting.report_fault = None;
            }
            Err(failure) => {
                // The helper took the no, but could not keep it for its next start.
                if let Some(report) = &mut self.setting.report
                    && no
                    && matches!(failure, Failure::Typed(_))
                {
                    report.state = ReportState::Off;
                }
                self.setting.report_fault = told(&failure);
            }
        }
    }

    pub fn clear_cache(&mut self, cx: &mut Context<Self>) {
        if !self.setting.can_clear() {
            return;
        }
        self.setting.clearing = true;
        self.setting.cleared = false;
        self.setting.cache_fault = None;
        self.ask(self.client.cache_clear(), cx, |this, reply, _| {
            this.setting.clearing = false;
            match reply {
                Ok(cache) => {
                    this.setting.cache = Some(cache);
                    this.setting.cleared = true;
                }
                Err(failure) => this.setting.cache_fault = told(&failure),
            }
        });
        cx.notify();
    }

    /// The page with the newest version, in the user's browser.
    pub fn open_release(&self, cx: &mut Context<Self>) {
        let url = self
            .desktop
            .offer()
            .map(|offer| offer.notes.as_str())
            .unwrap_or_else(|| release());
        (self.outside.link)(url, cx);
    }

    pub fn open_help(&self, cx: &mut Context<Self>) {
        (self.outside.link)(setting::help(), cx);
    }

    pub fn open_buy(&self, cx: &mut Context<Self>) {
        if let Some(url) = setting::buy(self.outside.host) {
            (self.outside.link)(url, cx);
        }
    }
}

/// Death has its own banner.
fn told(failure: &Failure) -> Option<String> {
    (*failure != Failure::Dead).then(|| text::failure(failure))
}
