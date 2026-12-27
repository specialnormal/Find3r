//! The app runs a private copy of its own executable. The runner accepts no paths. Even with the private
//! command-line switch it needs the installed executable, its signed feed, a matching archive and a pipe handshake.
use super::{Build, Channel, Issue, Layout, Result, Transaction, package, storage, transaction};
use crate::service::spawn;
use std::{
    env, fs,
    io::{self, BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::mpsc,
    thread,
    time::Duration,
};

const DESCRIBE: &str = "--describe-release";
const APPLY: &str = "--apply-update";
const UPDATED: &str = "--updated";
const RESTORED: &str = "--restored";
const NAME_LENGTH: usize = 24;
const RESTART: &[u8] = b"restart";

pub(super) fn allowed() -> bool {
    match env::var_os("FIND3R_UPDATE_CHECK") {
        None => true,
        Some(v) => matches!(
            v.to_string_lossy().to_ascii_lowercase().as_str(),
            "true" | "1" | "yes" | "on"
        ),
    }
}

pub(super) fn data_directory(build: &Build) -> Result<PathBuf> {
    if let Some(dir) = env::var_os("FIND3R_DATA_DIR") {
        if dir.is_empty() {
            return Err(Issue::Manual);
        }
        return Ok(std::path::absolute(dir)?);
    }
    let home = env::home_dir().ok_or(Issue::Manual)?;
    Ok(home.join(".config").join(match build.channel {
        Channel::Main => "find3r",
        Channel::Edge => "find3r-edge",
    }))
}

fn ready() -> Result<()> {
    let mut stdout = io::stdout().lock();
    stdout.write_all(b"ready\n")?;
    Ok(stdout.flush()?)
}

pub(super) fn signal(child: &mut Child, limit: Duration) -> Result<()> {
    let stdout = child.stdout.take().ok_or(Issue::Start)?;
    let (send, receive) = mpsc::sync_channel(1);
    thread::spawn(move || {
        let mut line = String::new();
        let ok = BufReader::new(stdout.take(128))
            .read_line(&mut line)
            .is_ok()
            && line == "ready\n";
        let _ = send.send(ok);
    });
    if receive.recv_timeout(limit) == Ok(true) {
        Ok(())
    } else {
        Err(Issue::Start)
    }
}

/// EOF comes from the OS when the original window has exited. Closing the window during
/// preparation or a failed desk save closes the pipe without a restart request.
pub(super) fn approved(input: impl Read) -> bool {
    let mut answer = Vec::new();
    input.take(16).read_to_end(&mut answer).is_ok() && answer == RESTART
}

pub(crate) struct Prepared {
    child: Option<Child>,
    runner: Option<tempfile::TempPath>,
}
impl Drop for Prepared {
    fn drop(&mut self) {
        if let Some(mut child) = self.child.take() {
            let runner = self.runner.take();
            drop(child.stdin.take());
            thread::spawn(move || {
                let _ = child.wait();
                drop(runner);
            });
        }
    }
}
impl Prepared {
    pub fn commit(mut self) -> Result<()> {
        let child = self.child.as_mut().ok_or(Issue::Start)?;
        if child.try_wait()?.is_some() {
            return Err(Issue::Start);
        }
        let mut pipe = child.stdin.take().ok_or(Issue::Start)?;
        pipe.write_all(RESTART)?;
        // This handle is the exit barrier. Keep it until the OS closes it, including on Windows.
        std::mem::forget(pipe);
        self.child.take();
        Ok(())
    }
}

pub(crate) fn prepare(id: &str) -> Result<Prepared> {
    let build = Build::compiled().ok_or(Issue::Manual)?;
    if !allowed() || env::var_os(crate::service::OVERRIDE).is_some() {
        return Err(Issue::Manual);
    }
    let layout = Layout::of(&build);
    let data = data_directory(&build)?;
    let exe = env::current_exe()?;
    let root = layout.locate(&exe, &data)?;
    let workspace = transaction::workspace(layout, &root)?;
    let runner = tempfile::Builder::new()
        .prefix("apply-")
        .rand_bytes(NAME_LENGTH)
        .suffix(env::consts::EXE_SUFFIX)
        .tempfile_in(&workspace)?
        .into_temp_path();
    fs::copy(&exe, &runner)?;
    let mut command = Command::new(&runner);
    // The worker cannot keep the old install directory open on Windows. Resolve file overrides first.
    for name in ["FIND3R_MASTER_KEY_FILE", "FIND3R_PASSWORD_FILE"] {
        if let Some(value) = env::var_os(name).filter(|s| !s.is_empty()) {
            command.env(name, std::path::absolute(value)?);
        }
    }
    let child = spawn(
        command
            .current_dir(&workspace)
            .args([APPLY, id])
            .env("FIND3R_DATA_DIR", data)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null()),
    )?;
    let mut pending = Prepared {
        child: Some(child),
        runner: Some(runner),
    };
    let child = pending.child.as_mut().ok_or(Issue::Start)?;
    if signal(child, Duration::from_secs(180)).is_err() {
        let _ = child.kill();
        return Err(Issue::Invalid);
    }
    Ok(pending)
}

fn launch(exe: &Path, data: &Path, confirm: bool) -> Result<Child> {
    let mut command = Command::new(exe);
    command
        .env("FIND3R_DATA_DIR", data)
        .stdin(Stdio::null())
        .stderr(Stdio::null());
    if confirm {
        command.arg(UPDATED).stdout(Stdio::piped());
    } else {
        command.arg(RESTORED).stdout(Stdio::null());
    }
    #[cfg(windows)]
    command.arg(env::current_exe()?.file_name().ok_or(Issue::Start)?);
    Ok(spawn(&mut command)?)
}

pub(crate) fn awaiting_frame() -> bool {
    env::args_os().nth(1).as_deref() == Some(UPDATED.as_ref())
}

pub(crate) fn recovered() -> bool {
    env::args_os().nth(1).as_deref() == Some(RESTORED.as_ref())
}

/// Called once the first frame with a healthy AppStatus has been painted.
pub(crate) fn started(version: &str) {
    if awaiting_frame() && Build::compiled().is_some_and(|build| build.helper_version() == version)
    {
        let _ = ready();
    }
}

pub(super) fn fingerprint(path: &Path) -> Result<ring::digest::Digest> {
    let mut input = fs::File::open(path)?;
    let mut digest = ring::digest::Context::new(&ring::digest::SHA256);
    let mut buffer = [0; 16 * 1024];
    loop {
        let count = input.read(&mut buffer)?;
        if count == 0 {
            return Ok(digest.finish());
        }
        digest.update(&buffer[..count]);
    }
}

pub(super) fn restored(path: &Path, old: &ring::digest::Digest) -> bool {
    fs::symlink_metadata(path).is_ok_and(|m| m.is_file() && storage::plain(&m))
        && fingerprint(path).is_ok_and(|hash| hash.as_ref() == old.as_ref())
}

pub(super) fn runner_name(name: &std::ffi::OsStr) -> bool {
    name.to_str()
        .and_then(|s| s.strip_prefix("apply-"))
        .and_then(|s| s.strip_suffix(env::consts::EXE_SUFFIX))
        .is_some_and(|s| s.len() == NAME_LENGTH && s.bytes().all(|b| b.is_ascii_alphanumeric()))
}

// Windows holds the runner open until it exits. Only a generated basename in our own workspace is eligible.
#[cfg(windows)]
fn finish(name: std::ffi::OsString) -> Result<()> {
    if !runner_name(&name) {
        return Err(Issue::Manual);
    }
    let build = Build::compiled().ok_or(Issue::Manual)?;
    let layout = Layout::of(&build);
    let root = layout.locate(&env::current_exe()?, &data_directory(&build)?)?;
    let file = transaction::workspace(layout, &root)?.join(name);
    thread::spawn(move || {
        for _ in 0..120 {
            if !fs::symlink_metadata(&file).is_ok_and(|m| m.is_file() && storage::plain(&m))
                || fs::remove_file(&file).is_ok()
            {
                return;
            }
            thread::sleep(Duration::from_millis(250));
        }
    });
    Ok(())
}

fn apply(current: Build, id: &str) -> Result<()> {
    if !allowed() || env::var_os(crate::service::OVERRIDE).is_some() {
        return Err(Issue::Manual);
    }
    let exe = env::current_exe()?;
    let folder = exe.parent().ok_or(Issue::Manual)?;
    let layout = Layout::of(&current);
    let root = folder.with_file_name(layout.name);
    let data = data_directory(&current)?;
    if folder != root.with_file_name(format!(".{}.update", layout.name))
        || !exe.file_name().is_some_and(runner_name)
    {
        return Err(Issue::Manual);
    }
    let original = root.join(layout.window);
    layout.locate(&original, &data)?;
    let transaction = Transaction::open(layout, &root)?;
    // The parent drops its temporary file after confirming. On Unix its pathname then ceases to exist.
    let old = fingerprint(&exe)?;
    if !restored(&original, &old) {
        return Err(Issue::Manual);
    }
    let choice = storage::Preference::recall(&data);
    let document = choice.document.ok_or(Issue::Invalid)?;
    let candidate = current
        .discover(document.as_bytes(), &current.pin()?)?
        .ok_or(Issue::Invalid)?;
    if candidate.build.commit != id
        || candidate.build.sequence != choice.highest
        || choice.skipped.as_deref() == Some(id)
    {
        return Err(Issue::Invalid);
    }
    let temp = tempfile::tempdir_in(transaction.folder())?;
    let archive = storage::folder(&data, current.channel)?.join("package");
    storage::copy_checked(
        &archive,
        &candidate.file,
        fs::File::create_new(temp.path().join("package"))?,
    )?;
    let staged = package::unpack(layout, temp.path())?;
    package::verify(&staged, &candidate.build)?;
    ready()?;
    if !approved(io::stdin().lock()) {
        return Err(Issue::Stopped);
    }
    let mut running = false;
    let result = transaction.replace(&staged, |window| {
        let Ok(mut child) = launch(window, &data, true) else {
            return false;
        };
        if signal(&mut child, Duration::from_secs(60)).is_ok()
            && matches!(child.try_wait(), Ok(None))
        {
            running = true;
            return true;
        }
        let _ = child.kill();
        let _ = child.wait();
        false
    });
    if !running && layout.check(&root).is_ok() && restored(&original, &old) {
        let _ = launch(&original, &data, false);
    }
    result
}

/// Handled before starting GPUI. Invalid installer requests never fall through to opening a window.
pub fn serve() -> bool {
    let mut args = env::args_os().skip(1);
    let Some(arg) = args.next() else { return false };
    #[cfg(windows)]
    if (arg == UPDATED || arg == RESTORED)
        && let (Some(name), None) = (args.next(), args.next())
    {
        let _ = finish(name);
    }
    if arg == DESCRIBE {
        if let Some(build) = Build::compiled()
            && let Ok(body) = serde_json::to_string(&build)
        {
            println!("{body}");
        }
        return true;
    }
    if arg == APPLY {
        if let (Some(current), Some(id), None) = (Build::compiled(), args.next(), args.next())
            && let Some(id) = id.to_str()
        {
            let _ = apply(current, id);
        }
        return true;
    }
    false
}
