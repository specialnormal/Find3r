//! Settings, which also tell the version, and what the sidebar says about newer ones and about reports.
use super::{
    tone::Tone,
    widget::{SMALL, Weight, button, col, row, sheet},
};
use crate::{
    contract::{ReportState, UpdateState},
    finder::Finder,
    state::setting::{self, Offer},
};
use gpui::{prelude::*, *};
use gpui_component::{Disableable as _, checkbox::Checkbox};

/// Words that open a page in the browser.
fn link(
    id: &'static str,
    text: &'static str,
    tone: Tone,
    open: fn(&Finder, &mut Context<Finder>),
    cx: &mut Context<Finder>,
) -> Stateful<Div> {
    div()
        .id(id)
        .debug_selector(|| id.into())
        .text_color(tone.glyph)
        .cursor_pointer()
        .hover(|d| d.underline())
        .child(text)
        .on_click(cx.listener(move |this, _, _, cx| open(this, cx)))
}

impl Finder {
    pub(super) fn view_setting(&self, window: &Window, tone: Tone, cx: &mut Context<Self>) -> Div {
        let word = setting::word();
        let now = &self.setting;
        let update = now.update.as_ref();
        let on = update.is_none_or(|update| update.enabled);
        let head = |text: &'static str| div().font_weight(FontWeight::SEMIBOLD).child(text);
        let note = |text: SharedString| div().text_color(tone.dim).child(text);
        let said = |text: Option<String>, bad: bool| {
            let color = if bad { tone.danger } else { tone.text };
            text.map(|text| {
                div()
                    .flex_1()
                    .min_w_0()
                    .text_right()
                    .text_color(color)
                    .child(text)
            })
        };
        // What a section can do stands beside its name, so that all of them fit the smallest window.
        let top = |text: &'static str| {
            row()
                .min_h(px(26.))
                .gap(px(10.))
                .justify_between()
                .child(head(text).flex_none())
        };
        let daily = Checkbox::new("daily")
            .label(word.daily.as_str())
            .checked(update.and_then(|update| update.automatic) == Some(true))
            .disabled(update.is_none())
            .on_click(cx.listener(|this, on: &bool, _, cx| this.choose_update(*on, cx)));
        let send = Checkbox::new("send")
            .label(word.send.as_str())
            .checked(now.report.as_ref().map(|report| report.state) == Some(ReportState::On))
            .disabled(now.report.is_none())
            .on_click(cx.listener(|this, on: &bool, _, cx| this.choose_report(*on, cx)));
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
        let title = row()
            .justify_between()
            .child(head(word.title.as_str()).text_size(px(14.)))
            .children(self.status.as_ref().map(|status| {
                div().text_color(tone.dim).child(setting::version(
                    crate::update::version()
                        .as_deref()
                        .unwrap_or(&status.version),
                ))
            }));
        let body = col()
            .gap(px(12.))
            .child(
                col()
                    .gap(px(8.))
                    .child(
                        top(word.update.as_str())
                            .children(said(now.update_text(), now.update_fault.is_some()))
                            .when(found && !now.checking && self.desktop.native(), |d| {
                                d.child(button(
                                    "show-update",
                                    "Update",
                                    Weight::Main,
                                    true,
                                    tone,
                                    cx.listener(|this, _, _, cx| this.show_update(cx)),
                                ))
                            })
                            .when(found && !now.checking && !self.desktop.native(), |d| {
                                d.child(link(
                                    "setting-download",
                                    word.download.as_str(),
                                    tone,
                                    Finder::open_release,
                                    cx,
                                ))
                            })
                            .when(on, |d| d.child(check)),
                    )
                    .when(on, |d| {
                        let d = d.child(div().debug_selector(|| "daily".into()).child(daily));
                        if self.desktop.native() {
                            let state = self.desktop.state.as_ref();
                            d.child(
                                div().debug_selector(|| "auto-download".into()).child(
                                    Checkbox::new("background")
                                        .label("Download updates in the background")
                                        .checked(state.is_some_and(|s| s.downloads))
                                        .disabled(!state.is_some_and(|s| s.automatic == Some(true)))
                                        .on_click(cx.listener(|this, on: &bool, _, _| {
                                            this.desktop.send(crate::update::Action::Downloads(*on))
                                        })),
                                ),
                            )
                            .child(note(
                                "GitHub sees your IP address. Find3r asks before restarting."
                                    .into(),
                            ))
                        } else {
                            d.child(note(setting::privacy().into()))
                        }
                    }),
            )
            .child(
                col()
                    .gap(px(8.))
                    .child(
                        top(word.report.as_str())
                            .children(said(now.report_text(), now.report_fault.is_some())),
                    )
                    .when(now.may_report(), |d| {
                        d.child(div().debug_selector(|| "send".into()).child(send))
                            .child(note(setting::promise().into()))
                    }),
            )
            .child(
                col()
                    .gap(px(8.))
                    .child(
                        top(word.cache.as_str())
                            .children(said(now.cache_text(), now.cache_fault.is_some()))
                            .child(clear),
                    )
                    .child(note(setting::kept().into())),
            );
        // A long message must not push the button out of the smallest window.
        sheet(560., tone)
            .max_h(window.viewport_size().height - px(24.))
            .child(title)
            .child(
                div()
                    .id("setting-body")
                    .min_h_0()
                    .overflow_y_scroll()
                    .child(body),
            )
            .child(
                row()
                    .flex_none()
                    .pt(px(6.))
                    .gap(px(14.))
                    .child(link(
                        "setting-help",
                        setting::support().help.as_str(),
                        tone,
                        Finder::open_help,
                        cx,
                    ))
                    .children(setting::buy(self.outside.host).map(|_| {
                        link(
                            "setting-buy",
                            setting::support().buy.as_str(),
                            tone,
                            Finder::open_buy,
                            cx,
                        )
                    }))
                    .child(div().flex_1())
                    .child(button(
                        "done",
                        word.done.as_str(),
                        Weight::Main,
                        true,
                        tone,
                        cx.listener(|this, _, window, cx| this.dismiss(window, cx)),
                    )),
            )
    }

    /// That reports are sent, whether to look for new versions, and later the one that was found.
    pub(super) fn view_offer(&self, tone: Tone, cx: &mut Context<Self>) -> Option<Div> {
        let offer = self
            .setting
            .offer(!self.remote.is_empty())
            .filter(|_| !self.dead)?;
        if self.desktop.native() && matches!(offer, Offer::Available(_)) {
            return None;
        }
        let word = setting::word();
        let card = col()
            .flex_none()
            .gap(px(8.))
            .p(px(12.))
            .border_t_1()
            .border_color(tone.line)
            .text_size(SMALL);
        let fault = |text: &Option<String>| {
            text.clone()
                .map(|fault| div().text_color(tone.danger).child(fault))
        };
        Some(match offer {
            Offer::Report => {
                let choose = |id, text: &'static str, on, cx: &mut Context<Self>| {
                    button(
                        id,
                        text,
                        Weight::Plain,
                        true,
                        tone,
                        cx.listener(move |this, _, _, cx| this.choose_report(on, cx)),
                    )
                };
                card.child(setting::notice())
                    .children(fault(&self.setting.report_fault))
                    .child(choose("agree-reports", word.agree.as_str(), true, cx))
                    .child(choose("no-reports", word.decline.as_str(), false, cx))
            }
            Offer::Available(text) => card.child(text).child(link(
                "download-page",
                word.download.as_str(),
                tone,
                Finder::open_release,
                cx,
            )),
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
                    .children(fault(&self.setting.update_fault))
                    .child(choose("look-updates", word.yes.as_str(), true, cx))
                    .child(choose("no-updates", word.no.as_str(), false, cx))
            }
        })
    }
}
