//! Add or edit a remote.
use super::{
    tone::Tone,
    widget::{Weight, button, col, count, field, labeled, row, scrim, sheet},
};
use crate::{
    contract::*,
    finder::Finder,
    state::{
        draft::{Draft, endpoint_of},
        place, text,
    },
};
use gpui::{prelude::*, *};
use gpui_component::input::{Input, InputEvent, InputState};

#[derive(Clone, PartialEq)]
pub enum Outcome {
    Editing,
    Waiting,
    Refused(String),
    Passed(RemoteCheck),
}

pub struct Form {
    pub id: String,
    pub saved: Option<RemoteSetting>,
    provider: Provider,
    addressing: Addressing,
    pub name: Entity<InputState>,
    pub endpoint: Entity<InputState>,
    pub region: Entity<InputState>,
    bucket: Entity<InputState>,
    pub access: Entity<InputState>,
    pub secret: Entity<InputState>,
    token: Entity<InputState>,
    pub outcome: Outcome,
    /// The preset's address for the region as it is now. An endpoint that differs was typed.
    offered: String,
    /// Keeps the region in the address.
    _follow: Subscription,
}

fn follow(
    region: &Entity<InputState>,
    window: &mut Window,
    cx: &mut Context<Finder>,
) -> Subscription {
    cx.subscribe_in(region, window, |this, _, event, window, cx| {
        if let (InputEvent::Change, Some(form)) = (event, &mut this.form) {
            form.offer(window, cx);
        }
    })
}

fn input(
    value: &str,
    hint: &str,
    window: &mut Window,
    cx: &mut Context<Finder>,
) -> Entity<InputState> {
    cx.new(|cx| {
        InputState::new(window, cx)
            .placeholder(hint.to_owned())
            .default_value(value.to_owned())
    })
}
fn masked(hint: &str, window: &mut Window, cx: &mut Context<Finder>) -> Entity<InputState> {
    cx.new(|cx| {
        InputState::new(window, cx)
            .placeholder(hint.to_owned())
            .masked(true)
    })
}

impl Form {
    pub fn new(
        saved: Option<RemoteSetting>,
        window: &mut Window,
        cx: &mut Context<Finder>,
    ) -> Self {
        let (provider, _, _, region, addressing) = PRESET[0];
        let start = saved.clone().unwrap_or(RemoteSetting {
            id: uuid::Uuid::new_v4().to_string(),
            name: String::new(),
            provider,
            endpoint: endpoint_of(provider, region),
            region: region.into(),
            addressing,
            bucket: Vec::new(),
        });
        let kept = if saved.is_some() { "Unchanged" } else { "" };
        let name = input(&start.name, "My storage", window, cx);
        name.update(cx, |name, cx| name.focus(window, cx));
        let region = input(&start.region, "", window, cx);
        Self {
            name,
            endpoint: input(&start.endpoint, "https://", window, cx),
            offered: endpoint_of(start.provider, &start.region),
            _follow: follow(&region, window, cx),
            region,
            bucket: input(&start.bucket.join(", "), "All buckets", window, cx),
            access: input("", kept, window, cx),
            secret: masked(kept, window, cx),
            token: masked("Optional", window, cx),
            id: start.id,
            provider: start.provider,
            addressing: start.addressing,
            saved,
            outcome: Outcome::Editing,
        }
    }

    pub fn draft(&self, cx: &App) -> Draft {
        let text = |field: &Entity<InputState>| field.read(cx).value().to_string();
        Draft {
            id: self.id.clone(),
            name: text(&self.name),
            provider: self.provider,
            endpoint: text(&self.endpoint),
            region: text(&self.region),
            addressing: self.addressing,
            bucket: text(&self.bucket),
            access: text(&self.access),
            secret: text(&self.secret),
            token: text(&self.token),
        }
    }

    /// Fresh fields rather than empty ones: the old ones keep an undo history.
    pub fn forget_secret(&mut self, window: &mut Window, cx: &mut Context<Finder>) {
        self.secret = masked("Enter again", window, cx);
        self.token = masked("Optional", window, cx);
    }

    /// The region changed, and the address with it unless the user typed that.
    fn offer(&mut self, window: &mut Window, cx: &mut Context<Finder>) {
        let next = endpoint_of(self.provider, &self.region.read(cx).value());
        if self.endpoint.read(cx).value() == self.offered {
            self.endpoint = input(&next, "https://", window, cx);
            cx.notify();
        }
        self.offered = next;
    }

    /// Fills in a provider's defaults, but never over an address the user typed.
    pub fn choose(&mut self, at: usize, window: &mut Window, cx: &mut Context<Finder>) {
        let (provider, _, _, region, addressing) = PRESET[at];
        let endpoint = self.endpoint.read(cx).value();
        self.provider = provider;
        if endpoint.is_empty() || endpoint == self.offered {
            self.endpoint = input(&endpoint_of(provider, region), "https://", window, cx);
            self.region = input(region, "", window, cx);
            self._follow = follow(&self.region, window, cx);
            self.addressing = addressing;
        }
        self.offered = endpoint_of(provider, &self.region.read(cx).value());
        self.outcome = Outcome::Editing;
        cx.notify();
    }
}

impl Finder {
    pub fn view_form(&self, tone: Tone, cx: &mut Context<Self>) -> Option<Div> {
        let form = self.form.as_ref()?;
        let waiting = form.outcome == Outcome::Waiting;
        let chip = |id: (&'static str, usize), text: &'static str, on: bool| {
            row()
                .id(id)
                .h(px(24.))
                .px(px(9.))
                .rounded(px(7.))
                .border_1()
                .border_color(tone.line)
                .bg(if on { tone.accent } else { tone.field })
                .text_color(if on { tone.on_accent } else { tone.text })
                .child(text)
        };
        let provider = row()
            .flex_wrap()
            .gap(px(6.))
            .children(PRESET.iter().enumerate().map(|(at, preset)| {
                chip(("provider", at), preset.1, form.provider == preset.0).on_click(cx.listener(
                    move |this, _, window, cx| {
                        if let Some(form) = &mut this.form {
                            form.choose(at, window, cx);
                        }
                    },
                ))
            }));
        let addressing = row().gap(px(6.)).children(
            [
                (Addressing::Path, "Path"),
                (Addressing::VirtualHost, "Virtual host"),
            ]
            .into_iter()
            .enumerate()
            .map(|(at, (value, text))| {
                chip(("addressing", at), text, form.addressing == value).on_click(cx.listener(
                    move |this, _, _, cx| {
                        if let Some(form) = &mut this.form {
                            form.addressing = value;
                            cx.notify();
                        }
                    },
                ))
            }),
        );
        let hidden = |state: &Entity<InputState>| {
            div()
                .rounded(px(6.))
                .bg(tone.field)
                .child(Input::new(state).h(px(28.)).mask_toggle())
        };
        let endpoint = form.endpoint.read(cx).value();
        let plain = place::is_exposed(&endpoint);
        let outcome = match &form.outcome {
            Outcome::Editing => None,
            Outcome::Waiting => Some(div().text_color(tone.dim).child("Contacting the service…")),
            Outcome::Refused(why) => Some(div().text_color(tone.danger).child(why.clone())),
            Outcome::Passed(check) => Some(
                col()
                    .gap(px(4.))
                    .child(match check.bucket_count {
                        Some(found) => format!("Connected. {} found.", count(found, "bucket")),
                        None => "Connected.".into(),
                    })
                    .children(
                        check
                            .region
                            .as_ref()
                            .map(|region| format!("The provider reports the region “{region}”.")),
                    )
                    .children(
                        check
                            .warning
                            .iter()
                            .filter(|warning| **warning != RemoteWarning::PlainHttp)
                            .map(|warning| text::remote_warning(*warning)),
                    ),
            ),
        };
        let card = sheet(560., tone)
            .child(
                div()
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_size(px(14.))
                    .child(if form.saved.is_some() {
                        "Edit remote"
                    } else {
                        "New remote"
                    }),
            )
            .child(field("Name", &form.name, tone))
            .child(labeled("Provider", provider, tone))
            .child(field("Endpoint", &form.endpoint, tone))
            .child(field("Region", &form.region, tone))
            .child(labeled("Addressing", addressing, tone))
            .child(field("Buckets", &form.bucket, tone))
            .child(field("Access key", &form.access, tone))
            .child(labeled("Secret key", hidden(&form.secret), tone))
            .child(labeled("Session token", hidden(&form.token), tone))
            .when(plain, |d| {
                d.child(
                    div()
                        .text_color(tone.caution)
                        .child(text::remote_warning(RemoteWarning::PlainHttp)),
                )
            })
            .children(outcome)
            .child(
                row()
                    .pt(px(6.))
                    .gap(px(8.))
                    .child(button(
                        "test",
                        "Test",
                        Weight::Plain,
                        !waiting,
                        tone,
                        cx.listener(|this, _, window, cx| this.submit(false, window, cx)),
                    ))
                    .child(div().flex_1())
                    .child(button(
                        "cancel",
                        "Cancel",
                        Weight::Plain,
                        true,
                        tone,
                        cx.listener(|this, _, window, cx| this.dismiss(window, cx)),
                    ))
                    .child(button(
                        "save",
                        "Save",
                        Weight::Main,
                        !waiting,
                        tone,
                        cx.listener(|this, _, window, cx| this.submit(true, window, cx)),
                    )),
            );
        Some(scrim(tone).child(card))
    }
}
