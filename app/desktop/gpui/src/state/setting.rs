//! What Settings say, and why a helper could not start: `app/parity/setting.json`, recorded from the web app's own.
use crate::{
    contract::{CacheStat, Update, UpdateState},
    host::Host,
    view::widget::size,
};
use serde::Deserialize;
use std::sync::LazyLock;

#[derive(Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub struct Word {
    pub title: String,
    pub open: String,
    version: String,
    pub done: String,
    pub update: String,
    pub daily: String,
    pub ask: String,
    pub yes: String,
    pub no: String,
    pub check: String,
    pub checking: String,
    available: String,
    pub download: String,
    unknown: String,
    pub cache: String,
    used: String,
    pub clear: String,
    pub clearing: String,
    cleared: String,
    unused: String,
}
#[derive(Deserialize)]
struct Placed {
    desktop: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
struct Place {
    privacy: Placed,
    newest: Placed,
    off: Placed,
    kept: Placed,
}
#[derive(Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
struct Code {
    locked: i32,
    key: i32,
    newer: i32,
}
#[derive(Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
struct Reason {
    locked: String,
    key: String,
    newer: String,
    absent_mac: String,
    absent_windows: String,
    absent_linux: String,
}
#[derive(Deserialize)]
struct Start {
    code: Code,
    text: Reason,
}
#[derive(Deserialize)]
struct Record {
    text: Word,
    place: Place,
    release: String,
    start: Start,
}

static RECORD: LazyLock<Record> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../../../parity/setting.json"))
        .expect("the recorded words, which a test reads too")
});

pub fn word() -> &'static Word {
    &RECORD.text
}
/// Where a person gets the newest version. Never an address that an answer brought.
pub fn release() -> &'static str {
    &RECORD.release
}
pub fn privacy() -> &'static str {
    &RECORD.place.privacy.desktop
}
pub fn kept() -> &'static str {
    &RECORD.place.kept.desktop
}
pub fn version(version: &str) -> String {
    RECORD.text.version.replace("{version}", version)
}

/// Why there is no helper, as far as the user can do something about it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Why {
    /// Another window holds the data.
    Locked,
    /// The key of the saved remotes is missing or another one.
    Key,
    /// A newer version wrote the data.
    Newer,
    /// The program of the helper is not there.
    Absent,
    /// It ran, or ended in a way nobody can explain.
    Other,
}
impl Why {
    pub fn of(code: Option<i32>) -> Self {
        let Code { key, locked, newer } = RECORD.start.code;
        match code {
            Some(code) if code == locked => Self::Locked,
            Some(code) if code == key => Self::Key,
            Some(code) if code == newer => Self::Newer,
            _ => Self::Other,
        }
    }
    pub fn text(self, host: Host) -> &'static str {
        let text = &RECORD.start.text;
        match self {
            Self::Locked => &text.locked,
            Self::Key => &text.key,
            Self::Newer => &text.newer,
            Self::Absent => {
                host.name(&text.absent_mac, &text.absent_windows, &text.absent_linux)
            },
            Self::Other => {
                "The Find3r service stopped. Jobs that were running can be resumed after a restart."
            }
        }
    }
}

/// What stands at the foot of the sidebar.
#[derive(Debug, PartialEq)]
pub enum Offer {
    /// Whether to look for new versions, until the user has said.
    Ask,
    Available(String),
}

/// What Settings know. The window asks at its start, because the sidebar tells of a newer version too.
#[derive(Default)]
pub struct Setting {
    /// `None` until the helper has said.
    pub update: Option<Update>,
    /// The user pressed the button and waits.
    pub checking: bool,
    pub update_fault: Option<String>,
    pub cache: Option<CacheStat>,
    pub clearing: bool,
    pub cleared: bool,
    pub cache_fault: Option<String>,
}
impl Setting {
    /// Nobody is asked before there is something to look at.
    pub fn offer(&self, has_remote: bool) -> Option<Offer> {
        let update = self.update.as_ref().filter(|update| update.enabled)?;
        if update.automatic.is_none() && has_remote {
            return Some(Offer::Ask);
        }
        (update.state == Some(UpdateState::Available)).then(|| Offer::Available(available(update)))
    }
    /// What is known about newer versions, in a sentence.
    pub fn update_text(&self) -> Option<String> {
        if self.checking {
            return None;
        }
        if self.update_fault.is_some() {
            return self.update_fault.clone();
        }
        let update = self.update.as_ref()?;
        if !update.enabled {
            return Some(RECORD.place.off.desktop.clone());
        }
        Some(match update.state? {
            UpdateState::Available => available(update),
            UpdateState::Newest => RECORD.place.newest.desktop.clone(),
            UpdateState::Unknown => RECORD.text.unknown.clone(),
        })
    }
    /// What is known about the copies. It says that they are gone only when they are.
    pub fn cache_text(&self) -> Option<String> {
        if self.clearing {
            return None;
        }
        if self.cache_fault.is_some() {
            return self.cache_fault.clone();
        }
        let word = word();
        Some(match self.cache.as_ref()?.size {
            None => word.unused.clone(),
            Some(_) if self.cleared => word.cleared.clone(),
            Some(byte) => word.used.replace("{size}", &size(byte)),
        })
    }
    pub fn can_clear(&self) -> bool {
        !self.clearing
            && self
                .cache
                .as_ref()
                .is_some_and(|cache| cache.size.is_some())
    }
}

fn available(update: &Update) -> String {
    let version = update.latest.as_deref().unwrap_or_default();
    RECORD.text.available.replace("{version}", version)
}

#[cfg(test)]
mod test {
    use super::{Offer, Setting, Why};
    use crate::{contract::CacheStat, host::Host};
    use serde_json::{Value, json};

    fn setting(update: Value) -> Setting {
        Setting {
            update: Some(serde_json::from_value(update).unwrap()),
            ..Setting::default()
        }
    }
    fn update(automatic: Value, state: Value) -> Value {
        json!({"enabled":true,"automatic":automatic,"state":state,"latest":"0.6.0","checked":null})
    }

    #[test]
    fn asks_for_consent_once_there_is_a_remote_and_never_after_an_answer() {
        let ask = setting(update(Value::Null, Value::Null));
        assert_eq!(ask.offer(false), None);
        assert_eq!(ask.offer(true), Some(Offer::Ask));
        for answer in [true, false] {
            assert_eq!(
                setting(update(json!(answer), json!("newest"))).offer(true),
                None
            );
        }
        let found = setting(update(json!(true), json!("available")));
        assert_eq!(
            found.offer(false),
            Some(Offer::Available("Find3r 0.6.0 is available.".into()))
        );
        let mut off = update(Value::Null, json!("available"));
        off["enabled"] = json!(false);
        assert_eq!(setting(off).offer(true), None);
        assert_eq!(Setting::default().offer(true), None);
    }

    #[test]
    fn calls_the_cache_cleared_only_when_it_is() {
        let say = |size, cleared| {
            let cache = Some(CacheStat { size });
            let setting = Setting {
                cache,
                cleared,
                ..Setting::default()
            };
            (setting.cache_text().unwrap(), setting.can_clear())
        };
        assert_eq!(say(Some(48_000_000), false), ("48 MB used".into(), true));
        assert_eq!(say(Some(0), true), ("Cleared.".into(), true));
        let (text, can) = say(None, true);
        assert!(text.contains("not in use") && !can, "{text}");
    }

    #[test]
    fn a_helper_that_cannot_start_says_why_by_its_code() {
        let why: Vec<_> = [Some(71), Some(72), Some(73), Some(1), None]
            .map(Why::of)
            .into();
        let other = Why::Other;
        assert_eq!(why, [Why::Locked, Why::Key, Why::Newer, other, other]);
        let absent = [Host::Mac, Host::Windows, Host::Linux].map(|host| Why::Absent.text(host));
        assert!(absent[0] != absent[1] && absent[1] != absent[2] && absent[0] != absent[2]);
    }
}
