//! All changes to consent, the last attempt and the staged release are serialized by one worker.
use super::{Build, Candidate, Channel, Issue, MAX_DOCUMENT, Result, storage::Preference};
use super::{hex, storage};
use ring::digest::{Context, SHA256};
use std::{fs, io::Write, path::PathBuf};

pub(super) const DAY: u64 = 86_400_000;
const PART: &str = "download.part";

pub(super) trait Source {
    fn get(
        &self,
        url: &str,
        limit: u64,
        stopped: &dyn Fn() -> bool,
        write: &mut dyn FnMut(&[u8]) -> Result<()>,
    ) -> Result<()>;
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Action {
    Daily,
    Check,
    Choose(bool),
    Downloads(bool),
    Download(String),
    Skip(String),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Offer {
    pub label: String,
    pub notes: String,
    pub size: u64,
    pub commit: String,
}

#[derive(Default, Clone, Copy, Debug, PartialEq, Eq)]
pub enum Phase {
    #[default]
    Idle,
    Checking,
    Newest,
    Available,
    Downloading(u64),
    Ready,
}

#[derive(Default, Clone, Debug, PartialEq, Eq)]
pub struct Snapshot {
    pub enabled: bool,
    pub automatic: Option<bool>,
    pub downloads: bool,
    pub phase: Phase,
    pub offer: Option<Offer>,
    pub issue: Option<Issue>,
}

pub(super) struct Engine {
    data: PathBuf,
    installed: Build,
    pin: [u8; 32],
    enabled: bool,
    choice: Preference,
    offer: Option<Candidate>,
    phase: Phase,
}

impl Engine {
    pub fn open(data: PathBuf, installed: Build, pin: [u8; 32], enabled: bool) -> Self {
        let choice = if enabled {
            Preference::recall(&data)
        } else {
            Preference::default()
        };
        // Only a crash can leave this file. Another open window may still be writing it.
        if choice.document.is_some()
            && let Ok(dir) = storage::folder(&data, installed.channel)
            && let path = dir.join(PART)
            && fs::symlink_metadata(&path).is_ok_and(|m| storage::plain(&m) && m.is_file())
            && let Ok(file) = fs::File::open(&path)
            && file.try_lock().is_ok()
        {
            let _ = fs::remove_file(path);
        }
        let cached = choice
            .document
            .as_ref()
            .and_then(|body| installed.discover(body.as_bytes(), &pin).ok());
        if matches!(cached, Some(None))
            && choice.highest > 0
            && choice.highest <= installed.sequence
        {
            // The replacement has opened its helper. Retire this channel's old download, never the backup.
            if let Ok(dir) = storage::folder(&data, installed.channel) {
                let _ = fs::remove_file(dir.join("package"));
            }
        }
        let offer = cached.flatten().filter(|c| {
            c.build.sequence >= choice.highest && Some(&c.build.commit) != choice.skipped.as_ref()
        });
        let phase = offer.as_ref().map_or(Phase::Idle, |candidate| {
            let checked = storage::folder(&data, installed.channel).and_then(|dir| {
                storage::copy_checked(&dir.join("package"), &candidate.file, std::io::sink())
            });
            if checked.is_ok() {
                Phase::Ready
            } else {
                Phase::Available
            }
        });
        Self {
            data,
            installed,
            pin,
            enabled,
            choice,
            offer,
            phase,
        }
    }

    fn snapshot(&self, phase: Phase, issue: Option<Issue>) -> Snapshot {
        let offer = self.offer.as_ref().map(|c| Offer {
            label: c.build.label(),
            notes: c.notes(),
            size: c.file.size,
            commit: c.build.commit.clone(),
        });
        Snapshot {
            enabled: self.enabled,
            automatic: self.choice.automatic,
            downloads: self.choice.downloads,
            phase,
            offer,
            issue,
        }
    }

    pub fn run(
        &mut self,
        event: Action,
        now: u64,
        source: &dyn Source,
        stopped: &dyn Fn() -> bool,
        send: &mut dyn FnMut(Snapshot),
    ) {
        let quiet = event == Action::Daily;
        let result = if self.enabled {
            self.handle(event, now, source, stopped, send)
        } else {
            Ok(())
        };
        let issue = match result {
            Err(Issue::Stopped) | Ok(()) => None,
            Err(_) if quiet => None,
            Err(issue) => Some(issue),
        };
        send(self.snapshot(self.phase, issue));
    }

    fn handle(
        &mut self,
        event: Action,
        now: u64,
        source: &dyn Source,
        stopped: &dyn Fn() -> bool,
        send: &mut dyn FnMut(Snapshot),
    ) -> Result<()> {
        match event {
            Action::Choose(yes) => {
                let previous = self.choice.automatic;
                self.choice.automatic = Some(yes);
                self.choice.downloads &= yes;
                if let Err(issue) = self.choice.save(&self.data) {
                    if yes {
                        self.choice.automatic = previous;
                    }
                    return Err(issue);
                }
                if !yes {
                    return Ok(());
                }
            }
            Action::Downloads(yes) => {
                self.choice.downloads = yes && self.choice.automatic == Some(true);
                if let Err(issue) = self.choice.save(&self.data) {
                    self.choice.downloads = false;
                    return Err(issue);
                }
                if !self.choice.downloads {
                    return Ok(());
                }
            }
            Action::Download(commit) => {
                if self
                    .offer
                    .as_ref()
                    .is_some_and(|c| c.build.commit == commit)
                {
                    return self.download(source, stopped, send);
                }
                return Ok(());
            }
            Action::Skip(commit) => {
                if let Some(candidate) = self.offer.as_ref().filter(|c| c.build.commit == commit) {
                    self.choice.skipped = Some(candidate.build.commit.clone());
                    self.choice.save(&self.data)?;
                    self.offer = None;
                    self.phase = Phase::Idle;
                    let file = storage::folder(&self.data, self.installed.channel)?.join("package");
                    if file.try_exists()? {
                        fs::remove_file(file)?;
                    }
                }
                return Ok(());
            }
            Action::Daily | Action::Check => {}
        }
        // A queued change of consent still has to reach disk. Its network work can be superseded.
        if stopped() {
            return Err(Issue::Stopped);
        }
        let due = self.choice.automatic == Some(true)
            && self
                .choice
                .asked
                .is_none_or(|last| now.saturating_sub(last) >= DAY || now < last);
        if event == Action::Check || due {
            self.choice.asked = Some(now);
            self.choice.save(&self.data)?;
            send(self.snapshot(Phase::Checking, None));
            let line = match self.installed.channel {
                Channel::Main => "main",
                Channel::Edge => "edge",
            };
            let url = format!(
                "https://raw.githubusercontent.com/specialnormal/Find3r/desktop-updates/{line}.json"
            );
            let mut body = Vec::new();
            if stopped() {
                return Err(Issue::Stopped);
            }
            source.get(&url, super::length(MAX_DOCUMENT)?, stopped, &mut |bytes| {
                if stopped() {
                    return Err(Issue::Stopped);
                }
                if bytes.len() > MAX_DOCUMENT - body.len() {
                    return Err(Issue::Invalid);
                }
                body.extend_from_slice(bytes);
                Ok(())
            })?;
            let offer = self.installed.discover(&body, &self.pin)?;
            if stopped() {
                return Err(Issue::Stopped);
            }
            if let Some(candidate) = &offer {
                if candidate.build.sequence < self.choice.highest
                    || self.offer.as_ref().is_some_and(|old| {
                        old.build.sequence == candidate.build.sequence && old != candidate
                    })
                {
                    return Err(Issue::Invalid);
                }
                self.choice.highest = candidate.build.sequence;
            } else if self.choice.highest > self.installed.sequence {
                return Err(Issue::Invalid);
            }
            self.choice.document = Some(String::from_utf8(body).map_err(|_| Issue::Invalid)?);
            let visible = offer.filter(|c| Some(&c.build.commit) != self.choice.skipped.as_ref());
            if visible != self.offer || self.phase != Phase::Ready {
                self.phase = if visible.is_some() {
                    Phase::Available
                } else {
                    Phase::Newest
                };
            }
            self.offer = visible;
            self.choice.save(&self.data)?;
        }
        if self.choice.downloads
            && self.choice.automatic == Some(true)
            && (due || matches!(event, Action::Check | Action::Downloads(true)))
        {
            self.download(source, stopped, send)?;
        }
        Ok(())
    }

    fn download(
        &mut self,
        source: &dyn Source,
        stopped: &dyn Fn() -> bool,
        send: &mut dyn FnMut(Snapshot),
    ) -> Result<()> {
        let Some(offer) = &self.offer else {
            return Ok(());
        };
        if self.phase == Phase::Ready {
            return Ok(());
        }
        let folder = storage::folder(&self.data, self.installed.channel)?;
        let mut part = tempfile::Builder::new()
            .prefix(PART)
            .rand_bytes(0)
            .tempfile_in(&folder)?;
        part.as_file().try_lock().map_err(|_| Issue::Busy)?;
        let mut digest = Context::new(&SHA256);
        let mut total = 0;
        let mut last = 0;
        send(self.snapshot(Phase::Downloading(0), None));
        if stopped() {
            return Err(Issue::Stopped);
        }
        source.get(&offer.url(), offer.file.size, stopped, &mut |bytes| {
            if stopped() {
                return Err(Issue::Stopped);
            }
            total += super::length(bytes.len())?;
            if total > offer.file.size {
                return Err(Issue::Invalid);
            }
            digest.update(bytes);
            part.write_all(bytes)?;
            if total - last >= 512 * 1024 {
                send(self.snapshot(Phase::Downloading(total), None));
                last = total;
            }
            Ok(())
        })?;
        if stopped() {
            return Err(Issue::Stopped);
        }
        if total != offer.file.size || hex(digest.finish().as_ref()) != offer.file.sha256 {
            return Err(Issue::Invalid);
        }
        part.as_file().sync_all()?;
        part.persist(folder.join("package"))
            .map_err(|_| Issue::Disk)?;
        storage::sync_folder(&folder)?;
        self.phase = Phase::Ready;
        Ok(())
    }
}
