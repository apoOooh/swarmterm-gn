//! Which paths named by a pane may reach the filesystem.
//!
//! Text a pane prints and the folder it reports (OSC 7) are chosen by whatever
//! runs in it, possibly on another machine. Merely looking up a path on a
//! network share makes Windows sign in to that server, so such a path is
//! refused BEFORE any filesystem call. The one exception is the share the pane
//! was started on (user decision 2026-12-24): that folder was picked by the
//! user and is read from the backend's own terminal map, never from the caller.

use crate::files::media::is_network_path;
use std::path::{Component, Path, PathBuf};

/// Redirector names of the local WSL file system. They have the shape of a
/// share but never leave the machine.
const WSL_SERVERS: &[&str] = &["wsl$", "wsl.localhost"];

/// Links followed per path before giving up (a loop, in practice).
const MAX_LINKS: usize = 40;

/// One path entry as seen without following it.
#[derive(Debug, Clone, PartialEq)]
enum Entry {
    /// A real file or folder, or a volume mounted in a folder.
    Plain,
    /// A symbolic link or junction and its raw target.
    Link(PathBuf),
    /// Missing, or of a kind we cannot follow ourselves.
    Unusable,
}

/// The filesystem calls made here, so tests can prove which paths are touched
/// without ever naming a real server.
trait Disk {
    fn entry(&self, path: &Path) -> Entry;
    fn canonical(&self, path: &Path) -> Option<PathBuf>;
}

struct RealDisk;

impl Disk for RealDisk {
    fn entry(&self, path: &Path) -> Entry {
        match std::fs::symlink_metadata(path) {
            Ok(meta) if !meta.is_symlink() => Entry::Plain,
            Ok(_) => match std::fs::read_link(path) {
                Ok(target) if is_volume(&target) => Entry::Plain,
                Ok(target) => Entry::Link(target),
                Err(_) => unreadable_link(path),
            },
            // A folder we may pass through but not inspect is no reason to
            // drop a link to a readable file below it.
            Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => Entry::Plain,
            Err(_) => Entry::Unusable,
        }
    }

    fn canonical(&self, path: &Path) -> Option<PathBuf> {
        std::fs::canonicalize(path).ok()
    }
}

/// Linux symlinks have their own reparse type, which std cannot read. Their
/// targets are Linux paths inside the distribution, so on WSL they are fine.
fn unreadable_link(path: &Path) -> Entry {
    match share_of(&path.to_string_lossy()) {
        Some((server, _)) if WSL_SERVERS.contains(&server.as_str()) => Entry::Plain,
        _ => Entry::Unusable,
    }
}

/// Target of a drive mounted in a folder: the bare root `\\?\Volume{guid}\`,
/// always local. With more behind it the target could hold further links.
fn is_volume(target: &Path) -> bool {
    let raw = target.to_string_lossy();
    ["\\\\?\\", "\\??\\"].iter().any(|p| {
        raw.strip_prefix(p)
            .map(|rest| rest.trim_end_matches('\\'))
            .is_some_and(|name| {
                name.get(..7)
                    .is_some_and(|head| head.eq_ignore_ascii_case("volume{"))
                    && name.find('}') == Some(name.len() - 1)
            })
    })
}

/// Server and share of a network path, lowercase. `None` when there is no
/// proper share or `..` would climb out of it.
fn share_of(path: &str) -> Option<(String, String)> {
    let norm = path.replace('/', "\\");
    let rest = ["\\\\?\\UNC\\", "\\??\\UNC\\"]
        .iter()
        .find_map(|p| {
            norm.get(..p.len())
                .filter(|head| head.eq_ignore_ascii_case(p))
                .map(|_| &norm[p.len()..])
        })
        .or_else(|| norm.strip_prefix("\\\\"))?;
    let mut parts = rest.split('\\');
    let mut name = || {
        parts
            .next()
            .filter(|n| !n.trim_end_matches([' ', '.']).is_empty() && *n != "?")
            .map(str::to_ascii_lowercase)
    };
    let share = (name()?, name()?);
    let mut depth = 0usize;
    for part in parts.filter(|p| !p.is_empty() && *p != ".") {
        // Windows drops trailing spaces and dots, so `.. ` counts as `..`.
        if part.starts_with("..") && part.trim_end_matches([' ', '.']).is_empty() {
            depth = depth.checked_sub(1)?;
        } else {
            depth += 1;
        }
    }
    Some(share)
}

/// Whether a pane started in `start` may touch `path`: every local path, WSL,
/// and the share the pane was started on.
fn allowed(disk: &impl Disk, start: &Path, path: &Path) -> bool {
    let raw = path.to_string_lossy();
    if !is_network_path(&raw) {
        return true;
    }
    let Some(share) = share_of(&raw) else {
        return false;
    };
    WSL_SERVERS.contains(&share.0.as_str())
        || share_of(&start.to_string_lossy()).as_ref() == Some(&share)
        // A pane started on a mapped drive: files there resolve to the share
        // behind the letter. The user already opened that folder.
        || disk
            .canonical(start)
            .and_then(|real| share_of(&real.to_string_lossy()))
            == Some(share)
}

/// Whether every link on the way to `path` stays on allowed ground. Windows
/// follows links by itself, so a local-looking path could still end on a
/// share. Each step inspects one entry whose parents are already checked.
fn links_allowed(disk: &impl Disk, start: &Path, path: &Path) -> bool {
    let mut path = path.to_path_buf();
    'links: for _ in 0..MAX_LINKS {
        let mut prefix = PathBuf::new();
        let mut parts = path.components();
        while let Some(part) = parts.next() {
            prefix.push(part);
            if !matches!(part, Component::Normal(_)) {
                continue;
            }
            match disk.entry(&prefix) {
                Entry::Plain => {}
                Entry::Unusable => return false,
                Entry::Link(target) => {
                    // Raw as well: joining turns `\??\` into a plain folder.
                    if !allowed(disk, start, &target) {
                        return false;
                    }
                    let parent = prefix.parent().unwrap_or(Path::new(""));
                    let target = parent.join(target);
                    if !allowed(disk, start, &target) {
                        return false;
                    }
                    let Ok(next) = std::path::absolute(target.join(parts.as_path())) else {
                        return false;
                    };
                    if !allowed(disk, start, &next) {
                        return false;
                    }
                    path = next;
                    continue 'links;
                }
            }
        }
        return true;
    }
    false
}

fn checked_on(disk: &impl Disk, start: &Path, base: &Path, candidate: &str) -> Option<PathBuf> {
    // The joined path is what counts: two harmless halves can form a share.
    let joined = base.join(candidate);
    if !allowed(disk, start, &joined) {
        return None;
    }
    // Windows' own `.`/`..` handling (no disk access), so the path checked is
    // the path opened.
    let full = std::path::absolute(joined).ok()?;
    (allowed(disk, start, &full) && links_allowed(disk, start, &full)).then_some(full)
}

fn resolve_on(disk: &impl Disk, start: &Path, base: &Path, candidate: &str) -> Option<PathBuf> {
    let full = checked_on(disk, start, base, candidate)?;
    let canonical = disk.canonical(&full)?;
    // A mapped drive outside the pane's own share: keep the drive letter, so
    // following the link later is not refused for the share behind it.
    if allowed(disk, start, &canonical) {
        Some(canonical)
    } else {
        Some(full)
    }
}

/// `candidate` relative to `base` as an absolute path a pane started in
/// `start` may open, or `None`. Does not require the file to exist.
pub(crate) fn checked(start: &Path, base: &Path, candidate: &str) -> Option<PathBuf> {
    checked_on(&RealDisk, start, base, candidate)
}

/// Like [`checked`], resolved to the existing file or folder.
pub(crate) fn resolve(start: &Path, base: &Path, candidate: &str) -> Option<PathBuf> {
    resolve_on(&RealDisk, start, base, candidate)
}

/// Whether `text` (a folder a pane reported, a path or an editor argument)
/// names nothing on a foreign share.
pub(crate) fn permitted(start: &Path, text: &str) -> bool {
    allowed(&RealDisk, start, Path::new(text))
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::{cell::RefCell, collections::HashMap};

    /// Everything exists unless listed; records each path it is asked for.
    #[derive(Default)]
    struct FakeDisk {
        entries: HashMap<PathBuf, Entry>,
        mapped: Option<(&'static str, &'static str)>,
        touched: RefCell<Vec<PathBuf>>,
    }

    impl FakeDisk {
        fn link(mut self, at: &str, target: &str) -> Self {
            self.entries.insert(at.into(), Entry::Link(target.into()));
            self
        }

        fn touched_network(&self) -> bool {
            self.touched
                .borrow()
                .iter()
                .any(|p| is_network_path(&p.to_string_lossy()))
        }
    }

    impl Disk for FakeDisk {
        fn entry(&self, path: &Path) -> Entry {
            self.touched.borrow_mut().push(path.into());
            self.entries.get(path).cloned().unwrap_or(Entry::Plain)
        }
        fn canonical(&self, path: &Path) -> Option<PathBuf> {
            self.touched.borrow_mut().push(path.into());
            let raw = path.to_string_lossy();
            match self.mapped {
                Some((drive, share)) if raw.starts_with(drive) => {
                    Some(raw.replacen(drive, share, 1).into())
                }
                _ => Some(path.into()),
            }
        }
    }

    fn try_resolve(disk: &FakeDisk, start: &str, base: &str, candidate: &str) -> Option<String> {
        resolve_on(disk, Path::new(start), Path::new(base), candidate)
            .map(|p| p.to_string_lossy().into_owned())
    }

    #[test]
    fn a_foreign_share_is_refused_before_any_network_access() {
        for (base, candidate) in [
            (r"C:\w", r"\\srv\share\f"),
            (r"C:\w", "//srv/share/f"),
            (r"C:\w", r"\/srv\share/f"),
            (r"C:\w", r"\\?\UNC\srv\share\f"),
            (r"C:\w", "//?/unc/srv/share/f"),
            (r"C:\w", r"\\.\UNC\srv\share\f"),
            (r"C:\w", r"\\.\pipe\f"),
            (r"C:\w", r"\\?\GLOBALROOT\Device\Mup\srv\share\f"),
            (r"C:\w", "//?/C:/../UNC/srv/share/f"),
            (r"C:\w", r"\\srv@80\share\f"),
            ("", r"\??\UNC\srv\share\f"),
            (r"\", r"srv\share\f"),
            (r"\", r"\srv\share\f"),
            (r"\\", r"srv\share\f"),
            // The reported folder itself is on a share.
            (r"\\srv\share", "f"),
            ("//srv/share/dir", "../f"),
            (r"\\srv\share", r"\f"),
            // Names that only look like WSL.
            (r"C:\w", r"\\wsl$.srv\share\f"),
            (r"C:\w", r"\\wsl$\..\srv\share\f"),
            (r"C:\w", r"\\wsl$\Ubuntu\..\..\srv\share\f"),
            (r"C:\w", "//?/UNC/wsl.localhost/Ubuntu/../../srv/share/f"),
        ] {
            let disk = FakeDisk::default();
            let got = try_resolve(&disk, r"C:\w", base, candidate);
            // `\` + `\srv\…` is one backslash: a folder on the current drive.
            if let Some(path) = &got {
                assert!(!is_network_path(path), "{base} + {candidate}: {path}");
                assert!(base == r"\", "{base} + {candidate}: {path}");
            }
            assert!(!disk.touched_network(), "{base} + {candidate}");
        }
    }

    #[test]
    fn the_share_the_pane_started_on_stays_usable() {
        for start in [
            r"\\Srv\Share\proj",
            "//srv/share/proj",
            r"\\?\UNC\SRV\share\proj",
        ] {
            for candidate in [
                "f",
                r"..\other\f",
                r"\\srv\SHARE\f",
                "//SRV/share/a/../f",
                r"\\?\UNC\srv\share\f",
            ] {
                let disk = FakeDisk::default();
                assert!(
                    try_resolve(&disk, start, start, candidate).is_some(),
                    "{start} + {candidate}"
                );
            }
            for candidate in [
                r"\\srv\other\f",
                r"\\srv2\share\f",
                r"\\srv.\share\f",
                r"\\srv\share \f",
                r"..\..\other\f",
                r"..\.. \other\f",
                "../../../srv2/share/f",
                r"\\srv\share\..\other\f",
                "//?/UNC/srv/share/../../srv2/share/f",
                r"\\.\UNC\srv\share\f",
            ] {
                let disk = FakeDisk::default();
                // A verbatim start folder stops `..` at the share itself.
                let got = try_resolve(&disk, start, start, candidate);
                assert!(
                    got.as_deref().is_none_or(|p| start.starts_with(r"\\?")
                        && share_of(p) == share_of(start)),
                    "{start} + {candidate}: {got:?}"
                );
                // At most the pane's own start folder was looked at.
                assert!(
                    got.is_some() || disk.touched.borrow().iter().all(|p| p == Path::new(start)),
                    "{start} + {candidate}"
                );
            }
        }
    }

    #[test]
    fn a_reported_folder_cannot_widen_the_start_share() {
        let disk = FakeDisk::default();
        assert_eq!(
            try_resolve(&disk, r"\\srv\share", r"\\evil\share", "f"),
            None
        );
        assert_eq!(
            try_resolve(&disk, "", r"\\evil\share", r"\\evil\share\f"),
            None
        );
    }

    #[test]
    fn local_paths_and_wsl_resolve_as_before() {
        for (base, candidate, want) in [
            (r"C:\w", "f", r"C:\w\f"),
            (r"C:\w", "../x/f", r"C:\x\f"),
            (r"C:\w", r"D:\f", r"D:\f"),
            (r"C:\w", "Z:/a/f", r"Z:\a\f"),
            (r"C:\w", r"\\?\C:\w\f", r"\\?\C:\w\f"),
            (r"C:\w", r"\x\f", r"C:\x\f"),
            (r"C:\w", r"\\wsl$\Ubuntu\home\f", r"\\wsl$\Ubuntu\home\f"),
            (
                r"\\wsl.localhost\Ubuntu\home",
                "f",
                r"\\wsl.localhost\Ubuntu\home\f",
            ),
        ] {
            let disk = FakeDisk::default();
            assert_eq!(
                try_resolve(&disk, r"C:\w", base, candidate).as_deref(),
                Some(want),
                "{base} + {candidate}"
            );
        }
    }

    #[test]
    fn links_are_checked_before_windows_follows_them() {
        for (at, target) in [
            (r"C:\w\l", r"\\srv\share"),
            (r"C:\w\l", r"\\?\UNC\srv\share"),
            (r"C:\w\l", r"\??\UNC\srv\share"),
        ] {
            let disk = FakeDisk::default().link(at, target);
            assert_eq!(try_resolve(&disk, r"C:\w", r"C:\w", r"l\f"), None);
            assert!(!disk.touched_network(), "{target}");
        }
        // Through a second, relative link.
        let disk = FakeDisk::default()
            .link(r"C:\w\a", r"..\x\b")
            .link(r"C:\x\b", r"\\srv\share");
        assert_eq!(try_resolve(&disk, r"C:\w", r"C:\w", r"a\f"), None);
        assert!(!disk.touched_network());
        // Loops end.
        let disk = FakeDisk::default().link(r"C:\w\l", r"C:\w\l");
        assert_eq!(try_resolve(&disk, r"C:\w", r"C:\w", r"l\f"), None);
        // Local links and links within the start share keep working.
        let disk = FakeDisk::default().link(r"C:\w\l", r"D:\x");
        assert!(try_resolve(&disk, r"C:\w", r"C:\w", r"l\f").is_some());
        let disk = FakeDisk::default().link(r"C:\w\l", r"\\srv\share");
        assert!(try_resolve(&disk, r"\\srv\share", r"C:\w", r"l\f").is_some());
        assert!(is_volume(Path::new(r"\\?\Volume{0-1}\")));
        assert!(!is_volume(Path::new(r"\\?\UNC\srv\share")));
        assert!(!is_volume(Path::new(r"\\?\Volume{0-1}\dir\link")));
        // Such a target is then a device path, which is refused.
        let disk = FakeDisk::default().link(r"C:\w\l", r"\\?\Volume{0-1}\dir");
        assert_eq!(try_resolve(&disk, r"C:\w", r"C:\w", r"l\f"), None);
        // Linux symlinks: std cannot read them, WSL resolves them itself.
        assert_eq!(unreadable_link(Path::new(r"\\wsl$\Ubuntu\l")), Entry::Plain);
        assert_eq!(unreadable_link(Path::new(r"C:\w\l")), Entry::Unusable);
    }

    #[test]
    fn mapped_drives_stay_usable_from_every_pane() {
        let disk = || FakeDisk {
            mapped: Some(("Z:", r"\\?\UNC\srv\share")),
            ..Default::default()
        };
        // Started on the drive: the share behind it is the pane's own.
        let real = try_resolve(&disk(), r"Z:\p", r"Z:\p", "f").unwrap();
        assert_eq!(real, r"\\?\UNC\srv\share\p\f");
        assert!(try_resolve(&disk(), r"Z:\p", r"Z:\p", r"\\srv\share\p\f").is_some());
        assert_eq!(
            try_resolve(&disk(), r"Z:\p", r"Z:\p", r"\\srv\other\f"),
            None
        );
        // Printed elsewhere: the letter is kept, so a click resolves again.
        let shown = try_resolve(&disk(), r"C:\w", r"C:\w", r"Z:\p\f").unwrap();
        assert_eq!(shown, r"Z:\p\f");
        assert!(try_resolve(&disk(), r"C:\w", r"C:\w", &shown).is_some());
    }

    #[test]
    fn editor_arguments_and_reported_folders_follow_the_same_rule() {
        let start = Path::new(r"\\srv\share\p");
        for ok in ["-g", r"C:\a.ts:4:2", r"\\srv\share\a.ts:4:2", "/home/me"] {
            assert!(permitted(start, ok), "{ok}");
        }
        for bad in [r"\\srv2\share\a.ts:4:2", "//srv2/share"] {
            assert!(!permitted(Path::new(r"C:\"), bad), "{bad}");
        }
    }
}
