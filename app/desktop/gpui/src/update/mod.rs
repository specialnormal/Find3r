//! Signed desktop updates. The helper remains the only process that opens the user's database.
mod feed;
use feed::*;
mod engine;
mod install;
mod network;
mod package;
mod storage;
pub use install::serve;
pub(crate) use install::{awaiting_frame, prepare, recovered, started};
mod layout;
use layout::Layout;
mod transaction;
#[cfg(test)]
use engine::DAY;
pub use engine::{Action, Offer, Phase, Snapshot};
use engine::{Engine, Source};
use transaction::Transaction;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Issue {
    Invalid,
    Unreachable,
    Disk,
    Stopped,
    Manual,
    Busy,
    Start,
}

type Result<T> = std::result::Result<T, Issue>;

fn length(bytes: usize) -> Result<u64> {
    u64::try_from(bytes).map_err(|_| Issue::Invalid)
}

impl From<std::io::Error> for Issue {
    fn from(_: std::io::Error) -> Self {
        Self::Disk
    }
}

#[cfg(test)]
mod test;

use std::{
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
        mpsc,
    },
    time::{SystemTime, UNIX_EPOCH},
};

/// The display and channel are compiled in. A custom helper cannot opt a developer build into installation.
pub fn bundled(program: &Path) -> bool {
    Build::compiled().is_some()
        && std::env::var_os(crate::service::OVERRIDE).is_none()
        && program == crate::service::program()
}

pub fn version() -> Option<String> {
    Build::compiled().map(|build| build.label())
}
/// Whether this is a release of the main line. Edge is not, nor is a copy that somebody built.
pub fn is_main() -> bool {
    Build::compiled().is_some_and(|build| build.channel == Channel::Main)
}
pub fn product() -> &'static str {
    if Build::compiled().is_some_and(|b| b.channel == Channel::Edge) {
        "Find3r Edge"
    } else {
        "Find3r"
    }
}

pub(crate) struct Worker {
    requests: async_channel::Sender<(Action, u64)>,
    finished: mpsc::Receiver<()>,
    epoch: Arc<AtomicU64>,
}

impl Drop for Worker {
    fn drop(&mut self) {
        // Finish queued preference writes before process exit, without waiting for network timeouts.
        self.epoch.fetch_add(1, Ordering::AcqRel);
        self.requests.close();
        let _ = self
            .finished
            .recv_timeout(std::time::Duration::from_secs(2));
    }
}

impl Worker {
    pub fn start() -> Result<(Self, async_channel::Receiver<Snapshot>)> {
        let build = Build::compiled().ok_or(Issue::Manual)?;
        let data = install::data_directory(&build)?;
        let pin = build.pin()?;
        Self::launch(
            move || Engine::open(data, build, pin, install::allowed()),
            network::Github,
        )
    }

    fn launch(
        open: impl FnOnce() -> Engine + Send + 'static,
        source: impl Source + Send + 'static,
    ) -> Result<(Self, async_channel::Receiver<Snapshot>)> {
        let (requests, events) = async_channel::unbounded();
        let (done, finished) = mpsc::channel();
        let (reply, states) = async_channel::unbounded();
        let epoch = Arc::new(AtomicU64::new(0));
        let active = epoch.clone();
        std::thread::Builder::new()
            .name("desktop-update".into())
            .spawn(move || {
                let mut engine = open();
                while let Ok((event, turn)) = events.recv_blocking() {
                    let stopped = || active.load(Ordering::Acquire) != turn || reply.is_closed();
                    if stopped()
                        && matches!(event, Action::Daily | Action::Check | Action::Download(_))
                    {
                        continue;
                    }
                    let now = SystemTime::now()
                        .duration_since(UNIX_EPOCH)
                        .unwrap_or_default()
                        .as_millis()
                        .try_into()
                        .unwrap_or(u64::MAX);
                    engine.run(event, now, &source, &stopped, &mut |state| {
                        if !stopped() {
                            let _ = reply.try_send(state);
                        }
                    });
                }
                let _ = done.send(());
            })?;
        Ok((
            Self {
                requests,
                finished,
                epoch,
            },
            states,
        ))
    }

    pub fn send(&self, action: Action) {
        // A withdrawal takes effect while the worker is reading the body, even if more commands are queued.
        if matches!(
            action,
            Action::Choose(false) | Action::Downloads(false) | Action::Skip(_)
        ) {
            self.epoch.fetch_add(1, Ordering::AcqRel);
        }
        let _ = self
            .requests
            .try_send((action, self.epoch.load(Ordering::Acquire)));
    }
}

impl Issue {
    pub fn message(self) -> &'static str {
        match self {
            Self::Invalid => "The update could not be verified. The installed app is unchanged.",
            Self::Unreachable => "Could not reach GitHub. Try again later.",
            Self::Disk => "Could not save the update. Check free space and folder permissions.",
            Self::Stopped => "Download stopped.",
            Self::Manual => {
                "This copy needs a manual update. Open the release notes to download it."
            }
            Self::Busy => "Finish the current operation before restarting.",
            Self::Start => "Could not restart safely. Please try again.",
        }
    }
}
