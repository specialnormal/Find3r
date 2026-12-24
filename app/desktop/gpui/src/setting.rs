//! Settings, and the daily look for a newer version.
use crate::{
    client::Ask,
    contract::Update,
    finder::Finder,
    state::{setting::release, text},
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
        self.setting.cache_fault = None;
        self.setting.cleared = false;
        self.hear_update(self.client.update_recall(), cx);
        self.ask(self.client.cache_stat(), cx, |this, reply, _| match reply {
            Ok(cache) => this.setting.cache = Some(cache),
            Err(failure) => this.setting.cache_fault = told(&failure),
        });
        cx.notify();
    }

    /// Asks what is known, and then reminds the helper for as long as this helper lives.
    pub(crate) fn remind(&self, cx: &mut Context<Self>) -> Task<()> {
        let recall = self.client.update_recall();
        cx.spawn(async move |this, cx| {
            if let Ok(update) = recall.await {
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
        (self.outside.link)(release(), cx);
    }
}

/// Death has its own banner.
fn told(failure: &Failure) -> Option<String> {
    (*failure != Failure::Dead).then(|| text::failure(failure))
}
