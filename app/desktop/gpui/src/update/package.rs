//! Only the signed package is opened. First inspect the archive names and kinds, then check the extracted tree.
use super::{Issue, Layout, Result};
use std::{
    collections::BTreeSet,
    fs,
    io::Read,
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

fn tar() -> Command {
    #[cfg(windows)]
    let program =
        PathBuf::from(std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into()))
            .join("System32/tar.exe");
    #[cfg(not(windows))]
    let program = "/usr/bin/tar";
    let mut cmd = Command::new(program);
    cmd.env_remove("TAR_OPTIONS")
        .env_remove("TAPE")
        .env("LC_ALL", "C");
    cmd
}

fn listing(dir: &Path, options: &str) -> Result<String> {
    let mut child = crate::service::spawn(
        tar()
            .current_dir(dir)
            .args([options, "package"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null()),
    )?;
    let mut body = String::new();
    let read = child
        .stdout
        .take()
        .ok_or(Issue::Invalid)?
        .take(8193)
        .read_to_string(&mut body);
    if read.is_err() || body.len() > 8192 {
        let _ = child.kill();
    }
    if !child.wait()?.success() || read.is_err() || body.len() > 8192 {
        return Err(Issue::Invalid);
    }
    Ok(body)
}

pub(super) fn unpack(layout: Layout, dir: &Path) -> Result<PathBuf> {
    let mut expected: BTreeSet<_> = layout
        .entries()
        .into_iter()
        .map(|path| Path::new(layout.name).join(path))
        .collect();
    expected.insert(layout.name.into());
    let names = listing(dir, "-tf")?;
    let modes = listing(dir, "-tvf")?;
    if names.lines().count() != modes.lines().count() {
        return Err(Issue::Invalid);
    }
    for (entry, mode) in names.lines().zip(modes.lines()) {
        let name = entry.strip_suffix('/').unwrap_or(entry);
        if !mode.starts_with(['-', 'd'])
            || name.contains(['\\', ':'])
            || name.split('/').any(|s| matches!(s, "" | "." | ".."))
            || !expected.remove(Path::new(name))
        {
            return Err(Issue::Invalid);
        }
    }
    if !expected.is_empty() {
        return Err(Issue::Invalid);
    }
    let output = dir.join("unpacked");
    fs::create_dir(&output)?;
    #[cfg(target_os = "macos")]
    let mut extract = {
        let mut cmd = Command::new("/usr/bin/ditto");
        cmd.args(["-x", "-k", "package", "unpacked"]);
        cmd
    };
    #[cfg(not(target_os = "macos"))]
    let mut extract = {
        let mut cmd = tar();
        cmd.args(["-xf", "package", "-C", "unpacked"]);
        cmd
    };
    let status = crate::service::spawn(
        extract
            .current_dir(dir)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null()),
    )?
    .wait()?;
    if !status.success() {
        return Err(Issue::Invalid);
    }
    let root = output.join(layout.name);
    layout.check(&root)?;
    Ok(root)
}

use super::Build;
use std::{
    io::Write,
    thread,
    time::{Duration, Instant},
};

/// Short, bounded subprocesses. Never inherit a terminal or send helper diagnostics to the UI.
fn run(cmd: &mut Command, input: &[u8]) -> Result<Vec<u8>> {
    let mut child = crate::service::spawn(
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null()),
    )?;
    let mut stdout = child.stdout.take().ok_or(Issue::Invalid)?.take(64 * 1024);
    let output = thread::spawn(move || {
        let mut bytes = Vec::new();
        stdout.read_to_end(&mut bytes).map(|_| bytes)
    });
    let written = child.stdin.take().ok_or(Issue::Invalid)?.write_all(input);
    let deadline = Instant::now() + Duration::from_secs(45);
    loop {
        if let Some(status) = child.try_wait()? {
            if !status.success() || written.is_err() {
                return Err(Issue::Invalid);
            }
            break;
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err(Issue::Start);
        }
        thread::sleep(Duration::from_millis(25));
    }
    output
        .join()
        .map_err(|_| Issue::Start)?
        .map_err(Issue::from)
}

#[cfg(target_os = "macos")]
pub(super) fn copy_app(source: &Path, destination: &Path) -> Result<()> {
    // Keep the signed resources, ticket and quarantine attributes with the Mac executable.
    run(
        Command::new("/usr/bin/ditto").arg(source).arg(destination),
        b"",
    )?;
    Ok(())
}

#[cfg(target_os = "macos")]
pub(super) fn gatekeeper(root: &Path, build: &Build) -> Result<()> {
    let id = if build.channel == super::Channel::Edge {
        "dev.snco.find3r.edge"
    } else {
        "dev.snco.find3r"
    };
    let team = super::team()?;
    let helper = root.join(Layout::of(build).helper);
    for (path, identifier) in [
        (root, id.to_string()),
        (helper.as_path(), format!("{id}.service")),
    ] {
        // Apple's designated requirement for our Developer ID Application identity.
        let required = format!(
            r#"=identifier "{identifier}" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "{team}""#
        );
        run(
            Command::new("/usr/bin/codesign")
                .args(["--verify", "--strict", "--deep", "-R", &required])
                .arg(path),
            b"",
        )?;
    }
    run(
        Command::new("/usr/sbin/spctl")
            .args(["--assess", "--type", "execute"])
            .arg(root),
        b"",
    )?;
    Ok(())
}

fn isolated(exe: &Path, dir: &Path) -> Command {
    let mut cmd = Command::new(exe);
    for (name, _) in std::env::vars_os() {
        if name.to_string_lossy().to_uppercase().starts_with("FIND3R_") {
            cmd.env_remove(name);
        }
    }
    cmd.current_dir(dir)
        .env("FIND3R_DATA_DIR", dir.join("data"))
        .env("FIND3R_MASTER_KEY", "0".repeat(64))
        .env("FIND3R_REPORT", "false")
        .env("FIND3R_UPDATE_CHECK", "false");
    cmd
}

pub(super) fn probe(root: &Path, build: &Build) -> Result<()> {
    let layout = Layout::of(build);
    layout.check(root)?;
    #[cfg(target_os = "macos")]
    gatekeeper(root, build)?;
    let dir = tempfile::tempdir()?;
    let mut cmd = isolated(&root.join(layout.helper), dir.path());
    let answer = run(
        &mut cmd,
        include_bytes!("../../../frame/app-status.in.ndjson"),
    )?;
    let line = std::str::from_utf8(&answer)
        .map_err(|_| Issue::Invalid)?
        .trim();
    if let Ok(crate::wire::Reply::Exit(id, Ok(value))) = crate::wire::decode(line)
        && id == "1"
        && value["version"] == build.helper_version()
        && value["host"] == "desktop"
    {
        return Ok(());
    }
    Err(Issue::Invalid)
}

pub(super) fn describe(exe: &Path) -> Result<Build> {
    let dir = tempfile::tempdir()?;
    let mut cmd = isolated(exe, dir.path());
    let answer = run(cmd.arg("--describe-release"), b"")?;
    serde_json::from_slice(&answer).map_err(|_| Issue::Invalid)
}

/// Both the version advertised by the helper and the exact commit compiled into the window must agree.
pub(super) fn verify(root: &Path, build: &Build) -> Result<()> {
    probe(root, build)?;
    if &describe(&root.join(Layout::of(build).window))? == build {
        Ok(())
    } else {
        Err(Issue::Invalid)
    }
}
