//! The update unit is a whole, dedicated installation. Never guess which siblings belong to the user.
use super::{Build, Channel, Issue, Result, Target, storage::plain};
use std::{
    collections::BTreeSet,
    fs,
    path::{Path, PathBuf},
};

#[derive(Clone, Copy)]
pub(super) struct Layout {
    pub name: &'static str,
    pub window: &'static str,
    pub helper: &'static str,
    extra: &'static [&'static str],
}

impl Layout {
    pub fn of(build: &Build) -> Self {
        let edge = build.channel == Channel::Edge;
        match build.target {
            Target::Mac => Self {
                name: if edge {
                    "Find3r-Edge.app"
                } else {
                    "Find3r.app"
                },
                window: "Contents/MacOS/Find3r",
                helper: "Contents/MacOS/find3r-service",
                extra: &[
                    "Contents/CodeResources",
                    "Contents/Info.plist",
                    "Contents/_CodeSignature/CodeResources",
                    "Contents/Resources/LICENSE",
                    "Contents/Resources/Find3r.icns",
                    "Contents/Resources/THIRD-PARTY-NOTICES.txt",
                ],
            },
            Target::Windows => Self {
                name: if edge { "Find3r-Edge" } else { "Find3r" },
                window: if edge {
                    "Find3r-Edge.exe"
                } else {
                    "Find3r.exe"
                },
                helper: "find3r-service.exe",
                extra: &["LICENSE", "THIRD-PARTY-NOTICES.txt"],
            },
            Target::Linux => Self {
                name: "find3r-edge",
                window: "find3r-edge",
                helper: "find3r-service",
                extra: &[
                    "install.sh",
                    "find3r-edge.png",
                    "LICENSE",
                    "THIRD-PARTY-NOTICES.txt",
                ],
            },
        }
    }

    pub fn files(&self) -> impl Iterator<Item = &'static str> {
        [self.window, self.helper]
            .into_iter()
            .chain(self.extra.iter().copied())
    }

    /// Includes intermediate directories so even an empty extra folder makes the installation ineligible.
    pub fn entries(&self) -> BTreeSet<PathBuf> {
        self.files()
            .flat_map(|s| {
                Path::new(s)
                    .ancestors()
                    .filter(|p| !p.as_os_str().is_empty())
                    .map(Path::to_owned)
            })
            .collect()
    }

    pub fn locate(&self, exe: &Path, data: &Path) -> Result<PathBuf> {
        let root = exe
            .ancestors()
            .nth(Path::new(self.window).components().count())
            .ok_or(Issue::Manual)?;
        if !exe.is_absolute()
            || root.file_name() != Some(self.name.as_ref())
            || root.join(self.window) != exe
            || root
                .components()
                .any(|c| c.as_os_str() == "AppTranslocation")
            || data.starts_with(root)
            || fs::canonicalize(data)
                .is_ok_and(|p| fs::canonicalize(root).is_ok_and(|r| p.starts_with(r)))
        {
            return Err(Issue::Manual);
        }
        self.check(root).map_err(|_| Issue::Manual)?;
        Ok(root.to_owned())
    }

    /// A new file arriving after the check must survive cleanup of a backup or installer.
    #[cfg(target_os = "macos")]
    pub fn remove(&self, root: &Path) -> Result<()> {
        self.check(root)?;
        self.clear(root)
    }

    /// As `remove`, for a tree that an earlier cleanup may have left in part. Never touches anything but our own files.
    pub fn clear(&self, root: &Path) -> Result<()> {
        let mut left = Vec::new();
        for path in std::iter::once(root.to_owned()).chain(
            self.entries()
                .into_iter()
                .map(|relative| root.join(relative)),
        ) {
            match fs::symlink_metadata(&path) {
                Ok(meta) if plain(&meta) => left.push((path, meta.is_dir())),
                Ok(_) => return Err(Issue::Manual),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(error.into()),
            }
        }
        for (path, folder) in left.into_iter().rev() {
            if folder {
                fs::remove_dir(path)?;
            } else {
                fs::remove_file(path)?;
            }
        }
        Ok(())
    }

    pub fn check(&self, root: &Path) -> Result<()> {
        let mut expected = self.entries();
        let mut dirs = vec![root.to_owned()];
        while let Some(dir) = dirs.pop() {
            let meta = fs::symlink_metadata(&dir)?;
            if !plain(&meta) || !meta.is_dir() {
                return Err(Issue::Manual);
            }
            for entry in fs::read_dir(&dir)? {
                let path = entry?.path();
                let relative = path.strip_prefix(root).map_err(|_| Issue::Manual)?;
                if !expected.remove(relative) {
                    return Err(Issue::Manual);
                }
                let meta = fs::symlink_metadata(&path)?;
                if !plain(&meta) {
                    return Err(Issue::Manual);
                }
                if self.files().any(|name| relative == Path::new(name)) {
                    if !meta.is_file() || meta.len() == 0 {
                        return Err(Issue::Manual);
                    }
                } else {
                    dirs.push(path);
                }
            }
        }
        if expected.is_empty() {
            Ok(())
        } else {
            Err(Issue::Manual)
        }
    }
}
