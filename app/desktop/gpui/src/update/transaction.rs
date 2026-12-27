//! Only an independently running copy of the installed binary performs the exchange.
//! Keep the old app and the journal outside both trees until the new window has a healthy helper.
use super::{
    Issue, Layout, Result,
    storage::{plain, sync_folder, write},
};
use std::{
    fs,
    path::{Path, PathBuf},
    thread,
    time::{Duration, Instant},
};

pub(super) struct Transaction {
    layout: Layout,
    root: PathBuf,
    folder: PathBuf,
    _lock: fs::File,
}

pub(super) fn workspace(layout: Layout, root: &Path) -> Result<PathBuf> {
    let folder = root.with_file_name(format!(".{}.update", layout.name));
    if !folder.try_exists()? {
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        builder.create(&folder).map_err(|_| Issue::Manual)?;
    }
    let meta = fs::symlink_metadata(&folder)?;
    if !meta.is_dir() || !plain(&meta) {
        return Err(Issue::Manual);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.mode() & 0o077 != 0
            || meta.uid() != tempfile::tempfile_in(&folder)?.metadata()?.uid()
        {
            return Err(Issue::Manual);
        }
    }
    Ok(folder)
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
        if folder.join("previous").try_exists()? || folder.join("pending").try_exists()? {
            return Err(Issue::Manual);
        }
        Ok(Self {
            layout,
            root: root.to_owned(),
            folder,
            _lock: lock,
        })
    }
    pub fn folder(&self) -> &Path {
        &self.folder
    }

    pub fn replace(&self, staged: &Path, start: impl FnOnce(&Path) -> bool) -> Result<()> {
        let layout = self.layout;
        let root = &self.root;
        let previous = self.folder.join("previous");
        let journal = self.folder.join("pending");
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
        write(&journal, b"Started. The backup can now be removed.\n")?;
        layout.check(&previous)?;
        // No recursive removal of an installed tree, even after the layout check.
        for relative in layout.entries().into_iter().rev() {
            let name = previous.join(relative);
            if fs::symlink_metadata(&name)?.is_dir() {
                fs::remove_dir(name)?;
            } else {
                fs::remove_file(name)?;
            }
        }
        fs::remove_dir(previous)?;
        fs::remove_file(journal)?;
        sync_folder(&self.folder)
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
