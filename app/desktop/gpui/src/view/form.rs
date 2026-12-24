//! Add or edit a remote. One button asks the provider and saves what it accepts.
use super::{
    tone::Tone,
    widget::{SMALL, Weight, button, col, field, icon, labeled, row, scrim, sheet},
};
use crate::{
    contract::*,
    finder::Finder,
    state::{
        draft::Draft,
        place,
        preset::{self, Ask},
        text,
    },
};
use gpui::{prelude::*, *};
use gpui_component::input::{Input, InputEvent, InputState};

pub enum Outcome {
    Editing,
    /// Dropping it takes the question back, so a closed form saves nothing more.
    Waiting(#[allow(dead_code)] Task<()>),
    Refused {
        why: String,
        /// The provider was the problem, so exactly this may still be saved.
        anyway: Option<Box<Draft>>,
    },
}
/// What the main button does, and what a person may do about a provider that did not agree.
#[derive(Clone, Copy, PartialEq)]
pub enum Way {
    Connect,
    Anyway,
}

pub struct Form {
    pub id: String,
    pub saved: Option<RemoteSetting>,
    provider: Provider,
    addressing: Addressing,
    pub name: Entity<InputState>,
    pub endpoint: Entity<InputState>,
    pub region: Entity<InputState>,
    pub bucket: Entity<InputState>,
    pub access: Entity<InputState>,
    pub secret: Entity<InputState>,
    token: Entity<InputState>,
    pub outcome: Outcome,
    /// The user wants to see what is not asked for.
    pub advanced: bool,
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
        let first = &preset::all()[0];
        let start = saved.clone().unwrap_or(RemoteSetting {
            id: uuid::Uuid::new_v4().to_string(),
            name: String::new(),
            provider: first.provider,
            endpoint: first.endpoint(&first.region),
            region: first.region.clone(),
            addressing: first.addressing,
            bucket: Vec::new(),
        });
        let preset = preset::of(start.provider);
        let kept = saved.as_ref().map_or("", |_| preset::word().keep.as_str());
        let name = input(&start.name, &preset.label, window, cx);
        name.update(cx, |name, cx| name.focus(window, cx));
        let region = input(&start.region, &preset.region, window, cx);
        Self {
            name,
            endpoint: input(&start.endpoint, &preset.sample, window, cx),
            offered: preset.endpoint(&start.region),
            _follow: follow(&region, window, cx),
            region,
            bucket: input(&start.bucket.join(", "), "", window, cx),
            access: input("", kept, window, cx),
            secret: masked(kept, window, cx),
            token: masked("Optional", window, cx),
            id: start.id,
            provider: start.provider,
            addressing: start.addressing,
            saved,
            outcome: Outcome::Editing,
            advanced: false,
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

    /// Whether the provider has refused what the form says now.
    pub fn may_save_anyway(&self, cx: &App) -> bool {
        match &self.outcome {
            Outcome::Refused { anyway, .. } => anyway.as_deref() == Some(&self.draft(cx)),
            Outcome::Editing | Outcome::Waiting(_) => false,
        }
    }

    /// Shows what was understood of what was pasted, and gives it.
    pub fn tidy(&mut self, window: &mut Window, cx: &mut Context<Finder>) -> Draft {
        let saved = self.saved.as_ref().map(|saved| saved.endpoint.as_str());
        let draft = self.draft(cx).tidy(saved);
        for (field, value) in [
            (&self.name, &draft.name),
            (&self.region, &draft.region),
            (&self.endpoint, &draft.endpoint),
            (&self.bucket, &draft.bucket),
        ] {
            if field.read(cx).value() != *value {
                field.update(cx, |field, cx| field.set_value(value.clone(), window, cx));
            }
        }
        draft
    }

    /// The region changed, and the address with it unless the user typed that.
    fn offer(&mut self, window: &mut Window, cx: &mut Context<Finder>) {
        let next = preset::of(self.provider).endpoint(&self.region.read(cx).value());
        if self.endpoint.read(cx).value() == self.offered {
            self.write(&next, window, cx);
        }
        self.offered = next;
    }
    /// A fresh field rather than another value, because the old one keeps an undo history.
    fn write(&mut self, endpoint: &str, window: &mut Window, cx: &mut Context<Finder>) {
        let sample = &preset::of(self.provider).sample;
        self.endpoint = input(endpoint, sample, window, cx);
        cx.notify();
    }

    /// Fills in a provider's defaults, but never over an address the user typed.
    pub fn choose(&mut self, at: usize, window: &mut Window, cx: &mut Context<Finder>) {
        if matches!(self.outcome, Outcome::Waiting(_)) {
            return;
        }
        let preset = &preset::all()[at];
        let endpoint = self.endpoint.read(cx).value();
        self.provider = preset.provider;
        if endpoint.is_empty() || endpoint == self.offered {
            self.write(&preset.endpoint(&preset.region), window, cx);
            self.region = input(&preset.region, &preset.region, window, cx);
            self._follow = follow(&self.region, window, cx);
            self.addressing = preset.addressing;
        } else {
            self.endpoint.update(cx, |field, cx| {
                field.set_placeholder(&preset.sample, window, cx)
            });
        }
        self.name.update(cx, |field, cx| {
            field.set_placeholder(&preset.label, window, cx)
        });
        self.offered = preset.endpoint(&self.region.read(cx).value());
        self.outcome = Outcome::Editing;
        cx.notify();
    }
}

/// Below a field, in line with it.
fn note(text: impl IntoElement, color: Hsla) -> Div {
    row()
        .mt(px(-8.))
        .pl(px(118.))
        .text_size(SMALL)
        .text_color(color)
        .child(div().flex_1().min_w_0().child(text))
}

impl Finder {
    pub fn view_form(&self, tone: Tone, cx: &mut Context<Self>) -> Option<Div> {
        let form = self.form.as_ref()?;
        let waiting = matches!(form.outcome, Outcome::Waiting(_));
        let word = preset::word();
        let preset = preset::of(form.provider);
        let own = form.draft(cx).has_own();
        let open = form.advanced || own;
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
        let provider =
            row()
                .flex_wrap()
                .gap(px(6.))
                .children(preset::all().iter().enumerate().map(|(at, preset)| {
                    let on = form.provider == preset.provider;
                    chip(("provider", at), &preset.label, on).on_click(cx.listener(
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
                        if let Some(form) = &mut this.form
                            && !matches!(form.outcome, Outcome::Waiting(_))
                        {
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
                .child(Input::new(state).h(px(28.)).mask_toggle().disabled(waiting))
        };
        let endpoint = form.endpoint.read(cx).value();
        let plain = place::is_exposed(&endpoint);
        let plain = plain.then(|| {
            let warning = text::remote_warning(RemoteWarning::PlainHttp);
            note(warning, tone.caution)
        });
        let refused = match &form.outcome {
            Outcome::Refused { why, .. } => Some(why.clone()),
            Outcome::Editing | Outcome::Waiting(_) => None,
        };
        let anyway = form.may_save_anyway(cx);
        let hint = |text: &'static str| (!text.is_empty()).then(|| note(text, tone.dim));
        // Where the address is asked for, and otherwise under Advanced.
        let address = |d: Div| {
            d.child(field("Endpoint", &form.endpoint, !waiting, tone))
                .map(|d| match plain {
                    Some(plain) => d.child(plain),
                    None => d.children(hint(&preset.hint)),
                })
        };
        let region = || field("Region", &form.region, !waiting, tone);
        let (asks_address, asks_region) = (preset.asks(Ask::Endpoint), preset.asks(Ask::Region));
        let fold = row()
            .id("advanced")
            .debug_selector(|| "advanced".into())
            .ml(px(118.))
            .gap(px(4.))
            .text_color(tone.dim)
            .child(icon(
                if open {
                    "chevron-down"
                } else {
                    "chevron-right"
                },
                10.,
                tone.dim,
            ))
            .child(word.advanced.as_str())
            .on_click(cx.listener(|this, _, _, cx| {
                if let Some(form) = &mut this.form {
                    form.advanced = !form.advanced;
                    cx.notify();
                }
            }));
        let title = if form.saved.is_some() {
            "Edit Remote"
        } else {
            "Add Remote"
        };
        let body = col()
            .id("form-body")
            .flex_1()
            .min_h_0()
            .overflow_y_scroll()
            .child(
                col()
                    .gap(px(12.))
                    .child(labeled("Provider", provider, tone))
                    .children(hint(&preset.help))
                    .child(field("Name", &form.name, !waiting, tone))
                    .when(asks_region && !asks_address, |d| d.child(region()))
                    .map(|d| if asks_address { address(d) } else { d })
                    .when(asks_region && asks_address, |d| d.child(region()))
                    .child(field("Access key", &form.access, !waiting, tone))
                    .child(labeled("Secret key", hidden(&form.secret), tone))
                    .child(field("Buckets", &form.bucket, !waiting, tone))
                    .children(hint(&word.bucket_hint))
                    .child(fold)
                    .when(open, |d| {
                        d.when(!asks_address, |d| {
                            d.child(field("Endpoint", &form.endpoint, !waiting, tone))
                        })
                        .when(!asks_region, |d| d.child(region()))
                        .child(labeled("Addressing", addressing, tone))
                        .child(labeled(
                            "Session token",
                            hidden(&form.token),
                            tone,
                        ))
                    }),
            );
        let main = if waiting {
            &word.connecting
        } else if form.saved.is_some() {
            &word.save
        } else {
            &word.connect
        };
        let card = sheet(560., tone)
            .max_h_full()
            .child(
                div()
                    .flex_none()
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_size(px(14.))
                    .child(title),
            )
            .child(body)
            .children(refused.map(|why| {
                div()
                    .debug_selector(|| "refused".into())
                    .flex_none()
                    .text_color(tone.danger)
                    .child(why)
            }))
            .child(
                row()
                    .flex_none()
                    .pt(px(6.))
                    .gap(px(8.))
                    .when(anyway, |d| {
                        d.child(button(
                            "anyway",
                            word.anyway.as_str(),
                            Weight::Plain,
                            true,
                            tone,
                            cx.listener(|this, _, window, cx| this.submit(Way::Anyway, window, cx)),
                        ))
                    })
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
                        main.as_str(),
                        Weight::Main,
                        !waiting,
                        tone,
                        cx.listener(|this, _, window, cx| this.submit(Way::Connect, window, cx)),
                    )),
            );
        Some(scrim(tone).py(px(12.)).child(card))
    }
}
