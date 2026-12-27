//! A toolbar offer stays reachable when the sidebar is hidden. Nothing here performs network or disk I/O.
use super::{
    caption,
    sidebar::BAR,
    tone::Tone,
    widget::{self, Weight, button, row},
};
use crate::{
    finder::Finder,
    host::Host,
    update::{self, Action, Phase},
};
use gpui::{prelude::*, *};

impl Finder {
    pub(super) fn view_update(
        &self,
        window: &Window,
        tone: Tone,
        cx: &mut Context<Self>,
    ) -> Option<Div> {
        if !self.desktop.open {
            return None;
        }
        let state = self.desktop.state.as_ref()?;
        let offer = state.offer.as_ref()?;
        let preparing = self.desktop.preparing;
        let confirm = self.desktop.confirm;
        let ready = state.phase == Phase::Ready;
        let commit = offer.commit.clone();
        let skip = commit.clone();
        let downloading = matches!(state.phase, Phase::Downloading(_));
        let current = update::version()
            .or_else(|| self.status.as_ref().map(|s| s.version.clone()))
            .unwrap_or_default();
        let title = if confirm {
            format!("Restart {} to update?", update::product())
        } else {
            format!(
                "{} {} is {}",
                update::product(),
                offer.label,
                if ready { "ready" } else { "available" }
            )
        };
        let headline = row()
            .gap(px(12.))
            .child(img("icons/find3r.png").size(px(32.)).flex_none())
            .child(
                div()
                    .min_w_0()
                    .flex_1()
                    .text_size(px(15.))
                    .line_clamp(2)
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(title),
            );
        let version = row()
            .gap(px(4.))
            .flex_wrap()
            .child(
                div()
                    .text_color(tone.dim)
                    .child(format!("You’re on {current}.")),
            )
            .child(
                div()
                    .id("release-notes")
                    .debug_selector(|| "release-notes".into())
                    .cursor_pointer()
                    .text_color(tone.glyph)
                    .hover(|d| d.underline())
                    .on_click(cx.listener(|this, _, _, cx| this.open_release(cx)))
                    .child("Release notes"),
            );
        let actions = row().justify_end().gap(px(10.)).mt(px(4.));
        let actions = if confirm || downloading || state.phase == Phase::Checking {
            actions
                .child(button(
                    "update-later",
                    "Later",
                    Weight::Plain,
                    !preparing,
                    tone,
                    cx.listener(|this, _, _, cx| this.defer_update(cx)),
                ))
                .when(confirm, |actions| {
                    actions.child(button(
                        "restart-now",
                        if preparing {
                            "Preparing…"
                        } else {
                            "Restart now"
                        },
                        Weight::Main,
                        !self.install_busy(cx) && ready,
                        tone,
                        cx.listener(|this, _, _, cx| this.restart_update(cx)),
                    ))
                })
        } else {
            actions
                .child(button(
                    "skip-version",
                    "Skip version",
                    Weight::Plain,
                    true,
                    tone,
                    cx.listener(move |this, _, _, cx| {
                        this.desktop.send(Action::Skip(skip.clone()));
                        this.defer_update(cx);
                    }),
                ))
                .child(button(
                    if ready {
                        "install-update"
                    } else {
                        "download-update"
                    },
                    if ready {
                        "Install update"
                    } else {
                        "Download update"
                    },
                    Weight::Main,
                    true,
                    tone,
                    cx.listener(move |this, _, _, cx| {
                        if !this.desktop.offer().is_some_and(|o| o.commit == commit) {
                            return;
                        }
                        if ready {
                            this.desktop.confirm = true;
                        } else {
                            this.desktop.send(Action::Download(commit.clone()));
                        }
                        cx.notify();
                    }),
                ))
        };
        let card = widget::sheet(460., tone)
            .debug_selector(|| "update-popover".into())
            .absolute()
            .top(BAR - px(3.))
            .right(if self.outside.host == Host::Windows {
                caption::WIDTH + px(4.)
            } else {
                px(12.)
            })
            .max_h(window.viewport_size().height - BAR - px(8.))
            .on_mouse_down_out(cx.listener(|this, _, _, cx| this.defer_update(cx)))
            .child(
                canvas(
                    |_, _, _| (),
                    move |bounds, _, window, _| {
                        let mut outline = PathBuilder::stroke(px(1.));
                        outline.move_to(bounds.origin + point(px(0.), px(10.)));
                        outline.line_to(bounds.origin + point(px(10.), px(0.)));
                        outline.line_to(bounds.origin + point(px(20.), px(10.)));
                        let mut path = PathBuilder::fill();
                        path.move_to(bounds.origin + point(px(0.), px(10.)));
                        path.line_to(bounds.origin + point(px(10.), px(0.)));
                        path.line_to(bounds.origin + point(px(20.), px(10.)));
                        path.close();
                        if let Ok(path) = path.build() {
                            window.paint_path(path, tone.sheet);
                        }
                        if let Ok(stroke) = outline.build() {
                            window.paint_path(stroke, tone.line);
                        }
                    },
                )
                .absolute()
                .right(px(28.))
                .top(px(-9.))
                .w(px(20.))
                .h(px(10.)),
            )
            .child(headline)
            .child(version)
            .when(self.desktop.recovered && !preparing, |d| {
                d.child(
                    div().text_color(tone.danger).child(
                        "The new version couldn’t start. Find3r reopened the previous version.",
                    ),
                )
            })
            .when(confirm, |d| {
                d.child(div().text_color(tone.dim).child(if preparing {
                    "Verifying the update and saving your workspace…"
                } else if self.install_busy(cx) {
                    "Finish or cancel pending transfers before restarting."
                } else {
                    "Find3r will reopen your workspace after the update."
                }))
            })
            .when_some(state.issue, |d, issue| {
                d.child(div().text_color(tone.danger).child(issue.message()))
            })
            .map(|d| {
                if let Phase::Downloading(sent) = state.phase {
                    let thousandth = u16::try_from(sent.saturating_mul(1000) / offer.size.max(1))
                        .unwrap_or(1000);
                    d.child(widget::bar(f32::from(thousandth) / 1000., tone))
                        .child(div().text_color(tone.dim).child(format!(
                            "Downloading {} of {}",
                            widget::size(sent),
                            widget::size(offer.size)
                        )))
                } else {
                    d
                }
            })
            .child(actions);
        Some(div().absolute().inset_0().occlude().child(card))
    }
}
