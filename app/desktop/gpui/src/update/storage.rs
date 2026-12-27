//! Preferences are private to a data directory. Atomic replacement also leaves older helpers a readable choice.
use super::{Issue, Result};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::{Read, Write},
    path::Path,
};

pub(super) fn plain(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    if std::os::windows::fs::MetadataExt::file_attributes(meta) & 0x400 != 0 {
        return false;
    }
    !meta.is_symlink()
}

pub(super) fn read(path: &Path, limit: usize) -> Result<Vec<u8>> {
    let meta = fs::symlink_metadata(path)?;
    if !plain(&meta) || !meta.is_file() || meta.len() > super::length(limit)? {
        return Err(Issue::Invalid);
    }
    let mut out = Vec::new();
    fs::File::open(path)?
        .take(super::length(limit)?.saturating_add(1))
        .read_to_end(&mut out)?;
    if out.len() > limit {
        return Err(Issue::Invalid);
    }
    Ok(out)
}

pub(super) fn write(path: &Path, bytes: &[u8]) -> Result<()> {
    let parent = path.parent().ok_or(Issue::Disk)?;
    let mut file = tempfile::NamedTempFile::new_in(parent)?;
    file.write_all(bytes)?;
    file.as_file().sync_all()?;
    file.persist(path).map_err(|_| Issue::Disk)?;
    sync_folder(parent)
}

pub(super) fn sync_folder(path: &Path) -> Result<()> {
    #[cfg(unix)]
    fs::File::open(path)?.sync_all()?;
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

#[derive(Default, Serialize, Deserialize)]
pub(super) struct Preference {
    pub automatic: Option<bool>,
    pub asked: Option<u64>,
    // The original helper expects this key and will never use an unsigned discovery result here.
    pub found: Option<Legacy>,
    #[serde(default)]
    pub downloads: bool,
    pub skipped: Option<String>,
    pub document: Option<String>,
    #[serde(default)]
    pub highest: u32,
}

#[derive(Serialize, Deserialize)]
pub(super) struct Legacy {
    epoch: u64,
    version: String,
    ready: bool,
}

impl Preference {
    pub fn recall(dir: &Path) -> Self {
        let mut choice = read(&dir.join("update.json"), 64 * 1024)
            .and_then(|body| serde_json::from_slice::<Self>(&body).map_err(|_| Issue::Invalid))
            .unwrap_or_default();
        choice.found = None;
        choice.downloads &= choice.automatic == Some(true);
        choice
    }
    pub fn save(&self, dir: &Path) -> Result<()> {
        write(
            &dir.join("update.json"),
            &serde_json::to_vec(self).map_err(|_| Issue::Disk)?,
        )
    }
}

use super::{Channel, Package, hex};
use ring::digest::{Context, SHA256};
use std::path::PathBuf;

pub(super) fn create_dir(path: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        fs::DirBuilder::new().mode(0o700).create(path)
    }
    #[cfg(not(unix))]
    fs::create_dir(path)
}

pub(super) fn folder(data: &Path, channel: Channel) -> Result<PathBuf> {
    let dir = data.join(match channel {
        Channel::Main => "update-main",
        Channel::Edge => "update-edge",
    });
    if !dir.try_exists()? {
        create_dir(&dir)?;
    }
    let meta = fs::symlink_metadata(&dir)?;
    if !plain(&meta) || !meta.is_dir() {
        return Err(Issue::Disk);
    }
    Ok(dir)
}

/// The cache is never trusted, including after a restart. Hash exactly the bytes copied for extraction.
pub(super) fn copy_checked(path: &Path, expected: &Package, mut out: impl Write) -> Result<()> {
    let meta = fs::symlink_metadata(path)?;
    if !plain(&meta) || !meta.is_file() || meta.len() != expected.size {
        return Err(Issue::Invalid);
    }
    let mut input = fs::File::open(path)?.take(expected.size + 1);
    let mut digest = Context::new(&SHA256);
    let mut buffer = vec![0u8; 64 * 1024];
    let mut len = 0;
    loop {
        let read = input.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        len += super::length(read)?;
        digest.update(&buffer[..read]);
        out.write_all(&buffer[..read])?;
    }
    if len != expected.size || hex(digest.finish().as_ref()) != expected.sha256 {
        return Err(Issue::Invalid);
    }
    Ok(())
}
