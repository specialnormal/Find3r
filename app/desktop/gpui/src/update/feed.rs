//! Wire format shared with cmd/desktop.ts. Only fixed repository paths ever reach the network.
use super::{Issue, Result};
use ring::signature;
use serde::{Deserialize, Serialize};
use std::fmt::Write;

pub(super) const MAX_DOCUMENT: usize = 16 * 1024;
const RELEASES: &str = "https://github.com/specialnormal/Find3r/releases";

pub(super) fn hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        write!(out, "{b:02x}").expect("writing to a String");
    }
    out
}

pub(super) fn decode<const N: usize>(s: &str) -> Result<[u8; N]> {
    if s.len() != 2 * N
        || !s
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    {
        return Err(Issue::Invalid);
    }
    let mut bytes = [0; N];
    for (i, b) in bytes.iter_mut().enumerate() {
        *b = u8::from_str_radix(&s[i * 2..i * 2 + 2], 16).map_err(|_| Issue::Invalid)?;
    }
    Ok(bytes)
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, Eq, PartialEq)]
#[serde(rename_all = "lowercase")]
pub(super) enum Channel {
    Main,
    Edge,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, Eq, PartialEq)]
pub(super) enum Target {
    Mac,
    Windows,
    Linux,
}

#[derive(Clone, Debug, Deserialize, Serialize, Eq, PartialEq)]
#[serde(deny_unknown_fields)]
pub(super) struct Build {
    pub channel: Channel,
    pub target: Target,
    pub version: String,
    pub commit: String,
    pub sequence: u32,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Envelope {
    payload: String,
    signature: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Document {
    format: u8,
    channel: Channel,
    version: String,
    tag: String,
    commit: String,
    sequence: u32,
    files: Vec<Package>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(super) struct Package {
    pub name: String,
    pub size: u64,
    pub sha256: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Candidate {
    pub build: Build,
    pub file: Package,
    tag: String,
}

impl Candidate {
    pub fn url(&self) -> String {
        format!("{RELEASES}/download/{}/{}", self.tag, self.file.name)
    }
    pub fn notes(&self) -> String {
        format!("{RELEASES}/tag/{}", self.tag)
    }
}

impl Channel {
    fn package(self, target: Target, version: &str) -> Option<String> {
        let name = if self == Self::Edge {
            "Find3r-Edge"
        } else {
            "Find3r"
        };
        Some(match target {
            Target::Mac => format!("{name}-{version}-macos-arm64.zip"),
            Target::Windows => format!("{name}-{version}-windows-x64.zip"),
            Target::Linux if self == Self::Edge => {
                format!("find3r-edge-{version}-linux-x64.tar.gz")
            }
            Target::Linux => return None,
        })
    }
}

fn version(channel: Channel, text: &str) -> Result<[u32; 4]> {
    fn number(s: &str) -> Result<u32> {
        if s.is_empty()
            || !s.bytes().all(|b| b.is_ascii_digit())
            || (s.len() > 1 && s.starts_with('0'))
        {
            return Err(Issue::Invalid);
        }
        s.parse().map_err(|_| Issue::Invalid)
    }
    let (base, edge) = match channel {
        Channel::Main => (text, 0),
        Channel::Edge => {
            let (base, n) = text.split_once("-edge.").ok_or(Issue::Invalid)?;
            (base, number(n)?)
        }
    };
    let mut parts = base.split('.');
    let mut next = || number(parts.next().ok_or(Issue::Invalid)?);
    let value = [next()?, next()?, next()?, edge];
    if parts.next().is_some() {
        return Err(Issue::Invalid);
    }
    Ok(value)
}

impl Document {
    fn validate(&self, channel: Channel) -> Result<[u32; 4]> {
        if self.format != 1 || self.channel != channel || self.sequence == 0 {
            return Err(Issue::Invalid);
        }
        decode::<32>(&self.commit)?;
        let number = version(channel, &self.version)?;
        let edge = channel == Channel::Edge;
        let valid = if edge {
            self.tag
                .strip_prefix("edge-")
                .and_then(|s| s.split_once('-'))
                .is_some_and(|(date, hash)| {
                    date.len() == 8
                        && date.bytes().all(|b| b.is_ascii_digit())
                        && hash == &self.commit[..7]
                })
        } else {
            self.tag == format!("v{}", self.version)
        };
        if !valid {
            return Err(Issue::Invalid);
        }
        let mut expected = vec![Target::Mac];
        if edge || self.files.len() == 2 {
            expected.push(Target::Windows);
        }
        if edge {
            expected.push(Target::Linux);
        }
        if self.files.len() != expected.len()
            || !expected.into_iter().all(|target| {
                let name = channel.package(target, &self.version);
                self.files
                    .iter()
                    .any(|file| Some(&file.name) == name.as_ref())
            })
        {
            return Err(Issue::Invalid);
        }
        for file in &self.files {
            if !(1..=512 * 1024 * 1024).contains(&file.size) {
                return Err(Issue::Invalid);
            }
            decode::<32>(&file.sha256)?;
        }
        Ok(number)
    }
}

impl Build {
    pub fn discover(&self, body: &[u8], key: &[u8]) -> Result<Option<Candidate>> {
        if body.len() > MAX_DOCUMENT {
            return Err(Issue::Invalid);
        }
        let envelope: Envelope = serde_json::from_slice(body).map_err(|_| Issue::Invalid)?;
        let bytes = envelope.payload.as_bytes();
        signature::UnparsedPublicKey::new(&signature::ED25519, key)
            .verify(bytes, &decode::<64>(&envelope.signature)?)
            .map_err(|_| Issue::Invalid)?;
        let doc: Document = serde_json::from_slice(bytes).map_err(|_| Issue::Invalid)?;
        let next = doc.validate(self.channel)?;
        let current = version(self.channel, &self.version)?;
        if doc.sequence <= self.sequence
            || doc.commit == self.commit
            || next < current
            || (next == current && self.channel != Channel::Edge)
        {
            return Ok(None);
        }
        let name = self
            .channel
            .package(self.target, &doc.version)
            .ok_or(Issue::Invalid)?;
        let Some(file) = doc.files.into_iter().find(|file| file.name == name) else {
            return Ok(None);
        };
        Ok(Some(Candidate {
            build: Build {
                channel: self.channel,
                target: self.target,
                version: doc.version,
                commit: doc.commit,
                sequence: doc.sequence,
            },
            file,
            tag: doc.tag,
        }))
    }
}

#[derive(Deserialize)]
struct Keys {
    main: String,
    edge: String,
    #[cfg(target_os = "macos")]
    team: String,
}
fn keys() -> Result<Keys> {
    serde_json::from_str(include_str!("../../../../../deploy/desktop.json"))
        .map_err(|_| Issue::Invalid)
}

#[cfg(target_os = "macos")]
pub(super) fn team() -> Result<String> {
    Ok(keys()?.team)
}

/// The key of a trial, which is made for one run and thrown away. `is_edge` keeps it out of every release of the main line.
#[cfg(feature = "trial")]
mod trial {
    pub const PIN: &str = env!("FIND3R_TRIAL_PIN");
    const fn is_edge() -> bool {
        match option_env!("FIND3R_BUILD_CHANNEL") {
            Some(name) => matches!(name.as_bytes(), b"edge"),
            None => false,
        }
    }
    const _: () = assert!(is_edge(), "a trial is only for the edge channel");
}

impl Build {
    pub fn from_env(
        channel: &str,
        label: &str,
        sequence: &str,
        commit: &str,
        target: Target,
    ) -> Option<Self> {
        let channel = match channel {
            "main" if target != Target::Linux => Channel::Main,
            "edge" => Channel::Edge,
            _ => return None,
        };
        version(channel, label).ok()?;
        decode::<32>(commit).ok()?;
        let sequence = sequence.parse::<u32>().ok().filter(|n| *n > 0)?;
        Some(Build {
            channel,
            target,
            version: label.to_owned(),
            commit: commit.to_owned(),
            sequence,
        })
    }

    pub fn compiled() -> Option<Self> {
        let target = match (std::env::consts::OS, std::env::consts::ARCH) {
            ("macos", "aarch64") => Target::Mac,
            ("windows", "x86_64") => Target::Windows,
            ("linux", "x86_64") => Target::Linux,
            _ => return None,
        };
        Self::from_env(
            option_env!("FIND3R_BUILD_CHANNEL")?,
            option_env!("FIND3R_BUILD_VERSION")?,
            option_env!("FIND3R_BUILD_SEQUENCE")?,
            option_env!("FIND3R_BUILD_COMMIT")?,
            target,
        )
    }

    #[cfg(feature = "trial")]
    pub fn pin(&self) -> Result<[u8; 32]> {
        decode(trial::PIN)
    }
    #[cfg(not(feature = "trial"))]
    pub fn pin(&self) -> Result<[u8; 32]> {
        let keys = keys()?;
        decode(match self.channel {
            Channel::Main => &keys.main,
            Channel::Edge => &keys.edge,
        })
    }
    pub fn helper_version(&self) -> &str {
        self.version
            .split_once("-edge.")
            .map_or(&self.version, |(s, _)| s)
    }
    pub fn label(&self) -> String {
        if self.channel == Channel::Edge {
            format!("{} · {}", self.version, &self.commit[..7])
        } else {
            self.version.clone()
        }
    }
}
