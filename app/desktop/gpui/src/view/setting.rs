//! Settings, which also tell the version, and what the sidebar says about newer ones.
use super::{
    tone::Tone,
    widget::{SMALL, Weight, button, col, row, sheet},
};
use crate::{
    contract::UpdateState,
    finder::Finder,
    state::setting::{self, Offer},
};
use gpui::{prelude::*, *};
use gpui_component::{Disableable as _, checkbox::Checkbox};

/// Words that open the download page.
fn link(id: &'static str, tone: Tone, cx: &mut Context<Finder>) -> Stateful<Div> {
    div()
        .id(id)
        .debug_selector(|| id.into())
        .text_color(tone.glyph)
        .cursor_pointer()
        .hover(|d| d.underline())
        .child(setting::word().download.as_str())
        .on_click(cx.listener(|this, _, _, cx| this.open_release(cx)))
}

impl Finder {
    pub(super) fn view_setting(&self, tone: Tone, cx: &mut Context<Self>) -> Div {
        let word = setting::word();
        let now = &self.setting;
        let update = now.update.as_ref();
        let on = update.is_none_or(|update| update.enabled);
        let head = |text: &'static str| div().font_weight(FontWeight::SEMIBOLD).child(text);
        let note = |text: &'static str| div().text_color(tone.dim).child(text);
        let said = |text: Option<String>, bad: bool| {
            let color = if bad { tone.danger } else { tone.text };
            text.map(|text| div().flex_1().min_w_0().text_color(color).child(text))
        };
        let daily = Checkbox::new("daily")
            .label(word.daily.as_str())
            .checked(update.and_then(|update| update.automatic) == Some(true))
            .disabled(update.is_none())
            .on_click(cx.listener(|this, on: &bool, _, cx| this.choose_update(*on, cx)));
        let check = button(
            "check-update",
            if now.checking {
                word.checking.as_str()
            } else {
                word.check.as_str()
            },
            Weight::Plain,
            update.is_some() && !now.checking,
            tone,
            cx.listener(|this, _, _, cx| this.check_update(cx)),
        );
        let clear = button(
            "clear-cache",
            if now.clearing {
                word.clearing.as_str()
            } else {
                word.clear.as_str()
            },
            Weight::Plain,
            now.can_clear(),
            tone,
            cx.listener(|this, _, _, cx| this.clear_cache(cx)),
        );
        let found = update.and_then(|update| update.state) == Some(UpdateState::Available);
        sheet(460., tone)
            .child(head(word.title.as_str()).text_size(px(14.)))
            .children(self.status.as_ref().map(|status| {
                div()
                    .text_color(tone.dim)
                    .child(setting::version(&status.version))
            }))
            .child(
                col()
                    .gap(px(8.))
                    .child(head(word.update.as_str()))
                    .when(on, |d| {
                        d.child(div().debug_selector(|| "daily".into()).child(daily))
                            .child(note(setting::privacy()))
                    })
                    .child(
                        row()
                            .gap(px(10.))
                            .when(on, |d| d.child(check))
                            .children(said(now.update_text(), now.update_fault.is_some()))
                            .when(found && !now.checking, |d| {
                                d.child(link("setting-download", tone, cx))
                            }),
                    ),
            )
            .child(
                col()
                    .pt(px(6.))
                    .gap(px(8.))
                    .child(head(word.cache.as_str()))
                    .child(note(setting::kept()))
                    .child(
                        row()
                            .gap(px(10.))
                            .child(clear)
                            .children(said(now.cache_text(), now.cache_fault.is_some())),
                    ),
            )
            .child(row().pt(px(6.)).justify_end().child(button(
                "done",
                word.done.as_str(),
                Weight::Main,
                true,
                tone,
                cx.listener(|this, _, window, cx| this.dismiss(window, cx)),
            )))
    }

    /// Whether to look for new versions, and later the one that was found.
    pub(super) fn view_offer(&self, tone: Tone, cx: &mut Context<Self>) -> Option<Div> {
        let offer = self
            .setting
            .offer(!self.remote.is_empty())
            .filter(|_| !self.dead)?;
        let word = setting::word();
        let card = col()
            .flex_none()
            .gap(px(8.))
            .p(px(12.))
            .border_t_1()
            .border_color(tone.line)
            .text_size(SMALL);
        Some(match offer {
            Offer::Available(text) => card.child(text).child(link("download-page", tone, cx)),
            Offer::Ask => {
                let choose = |id, text: &'static str, on, cx: &mut Context<Self>| {
                    button(
                        id,
                        text,
                        Weight::Plain,
                        true,
                        tone,
                        cx.listener(move |this, _, _, cx| this.choose_update(on, cx)),
                    )
                };
                card.child(format!("{} {}", word.ask, setting::privacy()))
                    .children(
                        self.setting
                            .update_fault
                            .clone()
                            .map(|fault| div().text_color(tone.danger).child(fault)),
                    )
                    .child(choose("look-updates", word.yes.as_str(), true, cx))
                    .child(choose("no-updates", word.no.as_str(), false, cx))
            }
        })
    }
}
