//! What the form knows and says about each provider: `app/parity/provider.json`, recorded from the web app's own.
use crate::contract::{Addressing, Provider};
use serde::Deserialize;
use std::{collections::HashMap, sync::LazyLock};

/// What a form asks for beside the key. The rest has a default that fits and stays under Advanced.
#[derive(Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Ask {
    Endpoint,
    Region,
}

#[derive(Deserialize)]
pub struct Preset {
    pub provider: Provider,
    pub label: String,
    /// Begins a sentence about whoever answers there.
    pub called: String,
    /// `{region}` stands for the region. Empty when only the user knows the address.
    endpoint: String,
    pub region: String,
    pub addressing: Addressing,
    ask: Vec<Ask>,
    /// Shown in the empty field.
    pub sample: String,
    /// Shown below the field.
    pub hint: String,
    /// Where the key comes from.
    pub help: String,
}
impl Preset {
    pub fn asks(&self, one: Ask) -> bool {
        self.ask.contains(&one)
    }
    /// The address that goes with this region, or nothing when only the user knows it.
    pub fn endpoint(&self, region: &str) -> String {
        self.endpoint.replace("{region}", region.trim())
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub struct Word {
    pub bucket_hint: String,
    pub keep: String,
    pub advanced: String,
    pub connect: String,
    pub save: String,
    pub connecting: String,
    pub anyway: String,
    pub welcome_title: String,
    pub welcome: String,
    pub add: String,
    pub list_denied: String,
    pub name_bucket: String,
}
#[derive(Deserialize)]
struct Advice {
    desktop: String,
}
#[derive(Deserialize)]
struct Record {
    preset: Vec<Preset>,
    text: Word,
    advice: HashMap<String, Advice>,
}

static RECORD: LazyLock<Record> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../../../parity/provider.json"))
        .expect("the recorded providers, which a test reads too")
});

pub fn all() -> &'static [Preset] {
    &RECORD.preset
}
pub fn of(provider: Provider) -> &'static Preset {
    let found = RECORD.preset.iter().find(|one| one.provider == provider);
    found.unwrap_or(&RECORD.preset[0])
}
pub fn word() -> &'static Word {
    &RECORD.text
}
/// What a failed connection means for whoever fills in the form.
pub fn advice(reason: &str) -> Option<&'static str> {
    RECORD
        .advice
        .get(reason)
        .map(|advice| advice.desktop.as_str())
}
