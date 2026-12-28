//! The helper process: one writer thread, one reader thread, requests multiplexed by id.
use crate::{
    state::setting::Why,
    wire::{self, Failure, Reply},
};
use async_channel::{Receiver, Sender};
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    io::{BufRead, BufReader, ErrorKind, Write},
    path::{Path, PathBuf},
    process::{Child, Command, ExitStatus, Stdio},
    sync::{
        Arc, Mutex, MutexGuard, PoisonError, TryLockError, Weak,
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc,
    },
    time::{Duration, Instant},
};

/// Replaces the bundled helper during development.
pub const OVERRIDE: &str = "FIND3R_SERVICE";
/// Where the package puts the helper, seen from the folder of the window's program.
const BUNDLED: &str = if cfg!(windows) {
    "find3r-service.exe"
} else {
    "find3r-service"
};

pub fn program() -> PathBuf {
    if let Some(path) = std::env::var_os(OVERRIDE).filter(|path| !path.is_empty()) {
        return path.into();
    }
    std::env::current_exe()
        .ok()
        .and_then(|exe| Some(exe.parent()?.join(BUNDLED)))
        .unwrap_or_else(|| BUNDLED.into())
}

/// Windows would open a console beside the window for a helper that is a console program.
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// How long a helper that has closed its output may take to end.
const LAST: Duration = Duration::from_secs(1);

static SPAWN: Mutex<()> = Mutex::new(());

/// How many last words this process has, and how long it waits for the answer to one.
const WORD: usize = 5;
const PATIENCE: Duration = Duration::from_secs(2);

/// The helper that was started last. Weak, so that the end of the window still ends the helper.
static LATEST: Mutex<Weak<Shared>> = Mutex::new(Weak::new());

/// Starts another process of this app.
///
/// macOS cannot open a pipe and close it to other children in one step. Without the lock, one that starts at the same
/// moment could inherit this one's pipes, and its end would go unnoticed.
pub(crate) fn spawn(command: &mut Command) -> std::io::Result<Child> {
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(command, CREATE_NO_WINDOW);
    let _alone = SPAWN.lock().unwrap_or_else(PoisonError::into_inner);
    command.spawn()
}

/// A helper sends its last reports for a moment after its window has closed. One of a window that an update has just
/// opened does not: if the update is taken back, the version before starts at once and does not know to wait for it.
fn helper(program: &Path, updated: bool) -> Command {
    let mut command = Command::new(program);
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        // Diagnostics go where the app's own go, never into the window.
        .stderr(Stdio::inherit());
    if updated {
        command.env("FIND3R_LINGER", "false");
    }
    command
}

type Event = Result<Vec<Value>, Result<Value, Failure>>;

/// The request that takes back what an unwanted answer made.
pub type Undo = fn(&Value) -> Option<(&'static str, Value)>;

#[derive(Default)]
struct Table {
    open: HashMap<String, Sender<Event>>,
    /// An interrupt can cross a write. Only a terminal reply naming its id proves the write ended.
    pending: HashSet<String>,
    restarting: bool,
    /// Interrupted requests whose answer may already be on its way.
    late: HashMap<String, Undo>,
    dead: bool,
}

struct Shared {
    table: Mutex<Table>,
    line: mpsc::Sender<String>,
    next: AtomicU64,
    /// The last words that wait for an answer, by id. Kept out of `table`, which a thread that panics may hold.
    word: [AtomicU64; WORD],
    ended: AtomicBool,
}

impl Shared {
    /// A panic elsewhere must not take the connection down with it.
    fn table(&self) -> MutexGuard<'_, Table> {
        self.table.lock().unwrap_or_else(PoisonError::into_inner)
    }
    /// Lets go whoever waits in [`farewell`] for this reply.
    fn relieve(&self, reply: &Reply) {
        for word in &self.word {
            let own = word.load(Ordering::Acquire).to_string();
            let is_over = match reply {
                Reply::Exit(id, _) => *id == own,
                Reply::Broken(None, _) => true,
                Reply::Broken(Some(id), _) => id.contains(&own),
                Reply::Chunk(..) | Reply::Ignored => false,
            };
            if is_over {
                word.store(0, Ordering::Release);
            }
        }
    }
    /// Sends a request nobody waits for.
    fn tell(&self, (tag, payload): (&str, Value)) {
        let id = self.next.fetch_add(1, Ordering::Relaxed).to_string();
        let _ = self.line.send(wire::request(&id, tag, payload));
    }
}

/// Tells the latest helper something before this process may end, and waits a moment for the answer.
///
/// For a thread that panics: it may hold any lock, so this waits for none. `turn` counts the words of this process.
pub(crate) fn farewell(turn: usize, tag: &str, payload: Value) {
    let latest = match LATEST.try_lock() {
        Ok(latest) => latest.upgrade(),
        Err(TryLockError::Poisoned(latest)) => latest.into_inner().upgrade(),
        Err(TryLockError::WouldBlock) => None,
    };
    let Some(shared) = latest else { return };
    let Some(word) = shared.word.get(turn) else {
        return;
    };
    let id = shared.next.fetch_add(1, Ordering::Relaxed);
    word.store(id, Ordering::Release);
    if shared
        .line
        .send(wire::request(&id.to_string(), tag, payload))
        .is_err()
    {
        return;
    }
    let end = Instant::now() + PATIENCE;
    while word.load(Ordering::Acquire) == id
        && !shared.ended.load(Ordering::Acquire)
        && Instant::now() < end
    {
        std::thread::sleep(Duration::from_millis(5));
    }
}

/// The end of a helper. The reason is for a log, and `why` for the user.
#[derive(Debug)]
pub struct Death {
    pub reason: String,
    pub why: Why,
}

/// Dropping the last handle closes the helper's stdin, which ends the helper.
#[derive(Clone)]
pub struct Service(Arc<Shared>);

/// Holds the admission gate from the final JobList through the last desk write. Any failure reopens it.
pub struct Restart(Service);

impl Drop for Restart {
    fn drop(&mut self) {
        self.0.0.table().restarting = false;
    }
}

impl Restart {
    /// EOF is the normal shutdown request. The empty string is never a wire frame.
    pub fn shutdown(&self) {
        let _ = self.0.0.line.send(String::new());
    }

    pub fn closed(&self) -> bool {
        self.0.0.table().dead
    }

    pub fn idle(&self) -> impl Future<Output = bool> + Send + use<> {
        let reply = self.0.call("JobList", Value::Null);
        async move {
            reply
                .await
                .ok()
                .and_then(|value| serde_json::from_value::<Vec<crate::contract::Job>>(value).ok())
                .is_some_and(|jobs| jobs.iter().all(|job| crate::state::job::ended(job.state)))
        }
    }

    pub fn save(&self, desk: &crate::contract::Desk) -> impl Future<Output = bool> + Send + use<> {
        let mut stream = self.0.admit("DeskSave", serde_json::json!(desk), true);
        async move { matches!(stream.event().await, Err(Ok(_))) }
    }
}

impl Service {
    /// The receiver yields once, when this helper dies.
    pub fn start(program: PathBuf) -> (Self, Receiver<Death>) {
        let (line, lines) = mpsc::channel::<String>();
        let (death, died) = async_channel::bounded(1);
        let shared = Arc::new(Shared {
            table: Mutex::default(),
            line,
            next: AtomicU64::new(1),
            word: Default::default(),
            ended: AtomicBool::new(false),
        });
        *LATEST.lock().unwrap_or_else(PoisonError::into_inner) = Arc::downgrade(&shared);
        let child = spawn(&mut helper(&program, crate::update::awaiting_frame()));
        match child {
            Ok(mut child) => {
                if let Some(mut stdin) = child.stdin.take() {
                    std::thread::spawn(move || {
                        for line in lines {
                            if line.is_empty() {
                                break;
                            }
                            if writeln!(stdin, "{line}")
                                .and_then(|()| stdin.flush())
                                .is_err()
                            {
                                break;
                            }
                        }
                    });
                }
                // Weak, so that a running reader does not keep the helper alive.
                let table = Arc::downgrade(&shared);
                std::thread::spawn(move || {
                    let reason = read(&mut child, |reply| {
                        if let Some(shared) = table.upgrade() {
                            shared.relieve(&reply);
                            let back = shared.table().route(reply);
                            if let Some(back) = back {
                                shared.tell(back);
                            }
                        }
                    });
                    if let Some(shared) = table.upgrade() {
                        shared.ended.store(true, Ordering::Release);
                    }
                    let status = child.wait();
                    if let Some(shared) = table.upgrade() {
                        shared.table().end();
                    }
                    let code = status.as_ref().ok().and_then(ExitStatus::code);
                    let _ = death.try_send(Death {
                        reason: format!("{reason} ({status:?})"),
                        why: Why::of(code),
                    });
                });
            }
            Err(error) => {
                shared.ended.store(true, Ordering::Release);
                shared.table().end();
                let absent = error.kind() == ErrorKind::NotFound;
                let _ = death.try_send(Death {
                    reason: format!("{}: {error}", program.display()),
                    why: if absent { Why::Absent } else { Why::Other },
                });
            }
        }
        (Self(shared), died)
    }

    pub(crate) fn ended(&self) -> bool {
        self.0.table().dead
    }
    /// It says nothing any more, and may not have ended yet.
    pub(crate) fn is_mute(&self) -> bool {
        self.0.ended.load(Ordering::Acquire)
    }

    pub fn reserve_restart(&self) -> Option<Restart> {
        let mut table = self.0.table();
        if table.dead || table.restarting || !table.pending.is_empty() {
            return None;
        }
        table.restarting = true;
        Some(Restart(self.clone()))
    }

    fn open(&self, tag: &str, payload: Value) -> Stream {
        self.admit(tag, payload, false)
    }

    fn admit(&self, tag: &str, payload: Value, final_write: bool) -> Stream {
        let id = self.0.next.fetch_add(1, Ordering::Relaxed).to_string();
        let (tx, events) = async_channel::unbounded();
        let mut table = self.0.table();
        let track = !matches!(
            tag,
            "JobFeed"
                | "ListingWatch"
                | "JobList"
                | "DeskRecall"
                | "AppStatus"
                | "RemoteList"
                | "ListingWindow"
                | "JobReport"
                | "CacheStat"
                | "ReportRecall"
                | "UpdateRecall"
        );
        if table.dead {
            let _ = tx.try_send(Err(Err(Failure::Dead)));
        } else if table.restarting && track && !final_write {
            let _ = tx.try_send(Err(Err(Failure::Interrupted)));
        } else {
            if track {
                table.pending.insert(id.clone());
            }
            table.open.insert(id.clone(), tx);
            let _ = self.0.line.send(wire::request(&id, tag, payload));
        }
        drop(table);
        Stream {
            shared: self.0.clone(),
            id,
            events,
            done: false,
            undo: None,
        }
    }

    /// Dropping the future interrupts the request.
    pub fn call(
        &self,
        tag: &str,
        payload: Value,
    ) -> impl Future<Output = Result<Value, Failure>> + use<> {
        self.call_or_undo(tag, payload, None)
    }
    /// As [`Self::call`], for a request that makes something. An answer that comes when nobody waits any more is undone.
    pub fn call_or_undo(
        &self,
        tag: &str,
        payload: Value,
        undo: Option<Undo>,
    ) -> impl Future<Output = Result<Value, Failure>> + use<> {
        let mut stream = self.open(tag, payload);
        stream.undo = undo;
        async move {
            loop {
                match stream.event().await {
                    Ok(_) => {}
                    Err(exit) => return exit,
                }
            }
        }
    }

    pub fn stream(&self, tag: &str, payload: Value) -> Stream {
        self.open(tag, payload)
    }
}

/// An open request. Dropping it before the end interrupts it in the helper.
pub struct Stream {
    shared: Arc<Shared>,
    id: String,
    events: Receiver<Event>,
    done: bool,
    undo: Option<Undo>,
}

impl Stream {
    async fn event(&mut self) -> Event {
        let event = self.events.recv().await.unwrap_or(Err(Err(Failure::Dead)));
        match event {
            // Acknowledged on arrival here, so an idle consumer holds the helper back.
            Ok(_) => {
                let _ = self.shared.line.send(wire::ack(&self.id));
            }
            Err(_) => self.done = true,
        }
        event
    }

    /// `None` after a normal end. An error is always the last item.
    pub async fn next(&mut self) -> Option<Result<Vec<Value>, Failure>> {
        if self.done {
            return None;
        }
        match self.event().await {
            Ok(values) => Some(Ok(values)),
            Err(Ok(_)) => None,
            Err(Err(failure)) => Some(Err(failure)),
        }
    }
}

impl Drop for Stream {
    fn drop(&mut self) {
        let mut table = self.shared.table();
        if table.open.remove(&self.id).is_some() {
            if let Some(undo) = self.undo {
                table.late.insert(self.id.clone(), undo);
            }
            let _ = self.shared.line.send(wire::interrupt(&self.id));
        } else if let Some(undo) = self.undo {
            // It came, but nobody has read it.
            while let Ok(event) = self.events.try_recv() {
                if let Err(Ok(value)) = event
                    && let Some(back) = undo(&value)
                {
                    self.shared.tell(back);
                }
            }
        }
    }
}

impl Table {
    /// Returns what must be sent to undo an answer that nobody waits for any more.
    fn route(&mut self, reply: Reply) -> Option<(&'static str, Value)> {
        match reply {
            Reply::Chunk(id, values) => {
                if let Some(tx) = self.open.get(&id) {
                    let _ = tx.try_send(Ok(values));
                }
            }
            Reply::Exit(id, exit) => {
                self.pending.remove(&id);
                if let Some(undo) = self.late.remove(&id) {
                    return undo(&exit.ok()?);
                }
                self.finish(&id, exit)
            }
            Reply::Broken(ids, failure) => {
                let named = ids.is_some();
                let ids = ids.unwrap_or_else(|| self.open.keys().cloned().collect());
                for id in ids {
                    if named {
                        self.pending.remove(&id);
                        self.late.remove(&id);
                    }
                    self.finish(&id, Err(failure.clone()));
                }
            }
            Reply::Ignored => {}
        }
        None
    }
    fn finish(&mut self, id: &str, exit: Result<Value, Failure>) {
        if let Some(tx) = self.open.remove(id) {
            let _ = tx.try_send(Err(exit));
        }
    }
    fn end(&mut self) {
        self.dead = true;
        self.route(Reply::Broken(None, Failure::Dead));
    }
}

/// Returns when the helper can no longer be trusted. Anything that is not a frame
/// means replies may be lost, so it ends the helper rather than leaving a request open.
fn read(child: &mut Child, mut route: impl FnMut(Reply)) -> String {
    let Some(stdout) = child.stdout.take() else {
        return "no stdout".into();
    };
    let mut reader = BufReader::new(stdout);
    let mut line = String::new();
    let reason = loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) => {
                // It says by its code why it ended, and has not ended yet when its output closes.
                let end = Instant::now() + LAST;
                while let Ok(None) = child.try_wait()
                    && Instant::now() < end
                {
                    std::thread::sleep(Duration::from_millis(5));
                }
                break "closed".into();
            }
            Ok(_) if line.trim().is_empty() => {}
            Ok(_) => match wire::decode(&line) {
                Ok(reply) => route(reply),
                Err(error) => break format!("unreadable frame: {error}"),
            },
            Err(error) => break error.to_string(),
        }
    };
    let _ = child.kill();
    reason
}

#[cfg(test)]
mod test {
    use super::helper;
    use std::path::Path;

    #[test]
    fn only_a_helper_that_an_update_may_replace_ends_with_its_window() {
        let said = |updated| {
            let command = helper(Path::new("find3r-service"), updated);
            let mut own = command.get_envs();
            own.any(|(name, value)| name == "FIND3R_LINGER" && value == Some("false".as_ref()))
        };
        assert!(said(true));
        assert!(!said(false));
    }
}
