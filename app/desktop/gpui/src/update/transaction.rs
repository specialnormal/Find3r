//! Only an independently running copy of the installed binary performs the exchange.
//! Keep the old app and the journal outside both trees until the new window has a healthy helper.
use super::{
    Issue, Layout, Result,
    storage::{create_dir, plain, read, sync_folder, write},
};
use std::{
    fs,
    path::{Path, PathBuf},
    thread,
    time::{Duration, Instant},
};

/// What the journal says once the new app has opened. From then on nothing needs the old one any more.
const STARTED: &[u8] = b"Started. The backup can now be removed.\n";

pub(super) struct Transaction {
    layout: Layout,
    root: PathBuf,
    folder: PathBuf,
    _lock: fs::File,
}

pub(super) fn workspace(layout: Layout, root: &Path) -> Result<PathBuf> {
    let folder = root.with_file_name(format!(".{}.update", layout.name));
    if !folder.try_exists()? {
        create_dir(&folder).map_err(|_| Issue::Manual)?;
    }
    private(&folder)?;
    Ok(folder)
}

pub(super) fn private(folder: &Path) -> Result<()> {
    let meta = fs::symlink_metadata(folder)?;
    if !meta.is_dir() || !plain(&meta) {
        return Err(Issue::Manual);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.mode() & 0o077 != 0
            || meta.uid() != tempfile::tempfile_in(folder)?.metadata()?.uid()
        {
            return Err(Issue::Manual);
        }
    }
    Ok(())
}

impl Transaction {
    pub fn open(layout: Layout, root: &Path) -> Result<Self> {
        layout.check(root)?;
        let folder = workspace(layout, root)?;
        let path = folder.join("lock");
        if let Ok(meta) = fs::symlink_metadata(&path)
            && (!plain(&meta) || !meta.is_file())
        {
            return Err(Issue::Manual);
        }
        let lock = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(path)?;
        lock.try_lock().map_err(|_| Issue::Busy)?;
        let transaction = Self {
            layout,
            root: root.to_owned(),
            folder,
            _lock: lock,
        };
        let (previous, journal) = transaction.trace();
        if read(&journal, STARTED.len()).is_ok_and(|text| text == STARTED) {
            transaction.discard()?;
        }
        if previous.try_exists()? || journal.try_exists()? {
            return Err(Issue::Manual);
        }
        Ok(transaction)
    }
    /// What an exchange leaves while it is not over: the old app, and the journal.
    fn trace(&self) -> (PathBuf, PathBuf) {
        (self.folder.join("previous"), self.folder.join("pending"))
    }
    /// Removes the old app after the new one has opened.
    fn discard(&self) -> Result<()> {
        let (previous, journal) = self.trace();
        self.layout.clear(&previous)?;
        fs::remove_file(journal)?;
        sync_folder(&self.folder)
    }
    pub fn folder(&self) -> &Path {
        &self.folder
    }

    pub fn replace(&self, staged: &Path, start: impl FnOnce(&Path) -> bool) -> Result<()> {
        let layout = self.layout;
        let root = &self.root;
        let (previous, journal) = self.trace();
        if previous.try_exists()?
            || journal.try_exists()?
            || !staged.starts_with(&self.folder)
            || staged.file_name() != Some(layout.name.as_ref())
        {
            return Err(Issue::Manual);
        }
        layout.check(root)?;
        layout.check(staged)?;
        let parent = root.parent().ok_or(Issue::Manual)?;
        write(
            &journal,
            b"Installing. Keep previous until the new app opens.\n",
        )?;
        if move_tree(root, &previous).is_err() {
            fs::remove_file(&journal)?;
            return Err(Issue::Manual);
        }
        // The previous app is untouched if a locked executable, a full disk or a failed launch prevents installation.
        let moved = sync_folder(parent)
            .and_then(|()| sync_folder(&self.folder))
            .and_then(|()| move_tree(staged, root))
            .is_ok();
        if !moved || !start(&root.join(layout.window)) {
            if moved {
                // Preserve anything that appeared in the new directory after it started.
                if layout.check(root).is_err() {
                    move_tree(
                        root,
                        &self.folder.join(format!("failed-{}", uuid::Uuid::new_v4())),
                    )?;
                } else {
                    move_tree(root, staged)?;
                }
            }
            move_tree(&previous, root)?;
            sync_folder(parent)?;
            fs::remove_file(&journal)?;
            return Err(Issue::Start);
        }
        sync_folder(parent)?;
        write(&journal, STARTED)?;
        // Windows moves a program that runs and does not remove it, so another window of the old app may keep it here.
        // The update has worked all the same, and the next one tries again.
        let _ = self.discard();
        Ok(())
    }
}

/// Windows can hold a recently closed executable for a short time.
fn move_tree(from: &Path, to: &Path) -> Result<()> {
    let until = Instant::now() + Duration::from_secs(8);
    loop {
        if fs::symlink_metadata(to).is_ok() {
            return Err(Issue::Manual);
        }
        match fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(_) if cfg!(windows) && Instant::now() < until => {
                thread::sleep(Duration::from_millis(100))
            }
            Err(_) => return Err(Issue::Disk),
        }
    }
}
