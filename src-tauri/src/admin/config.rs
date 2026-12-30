//! The servers an agent may ask for. Only the desktop settings change them.
//!
//! Sealed with DPAPI like the pairing, so a program that merely writes files
//! cannot add a server. A program of the same Windows user that calls DPAPI
//! itself can, see docs/security-model.md.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

pub const FILE: &str = "admin-servers.bin";
pub const MAX_SERVERS: usize = 16;
pub const UNREADABLE: &str = "The saved servers cannot be read, so nothing was changed. Swarmterm keeps trying. If this stays, see Admin requests in the user guide.";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Server {
    pub label: String,
    pub user: String,
    pub host: String,
    pub port: u16,
    /// `SHA256:<43 characters>`, compared by the user when adding the server.
    pub fingerprint: String,
    /// Absolute path, resolved when the server was added.
    pub plink: String,
}

impl Server {
    pub fn target(&self) -> String {
        let port = if self.port == 22 {
            String::new()
        } else {
            format!(":{}", self.port)
        };
        format!("{}@{}{port}", self.user, self.host)
    }

    pub fn valid(&self) -> bool {
        valid_label(&self.label)
            && valid_address(&self.user, &self.host, self.port)
            && valid_fingerprint(&self.fingerprint)
            && Path::new(&self.plink).is_absolute()
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Config {
    pub enabled: bool,
    pub servers: Vec<Server>,
}

/// Letters, digits and `extra`, starting with a letter or digit.
fn plain(text: &str, max: usize, extra: &str) -> bool {
    text.len() <= max
        && text.starts_with(|c: char| c.is_ascii_alphanumeric())
        && text
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || extra.contains(c))
}

pub fn valid_label(label: &str) -> bool {
    plain(label, 32, "._-")
}

pub fn valid_address(user: &str, host: &str, port: u16) -> bool {
    let user = user.strip_prefix('_').unwrap_or(user);
    let name = plain(host, 253, ".-")
        && host
            .split('.')
            .all(|part| (1..=63).contains(&part.len()) && plain(part, 63, "-"));
    plain(user, 32, "._-") && (name || host.parse::<std::net::Ipv6Addr>().is_ok()) && port != 0
}

pub fn valid_fingerprint(key: &str) -> bool {
    key.strip_prefix("SHA256:").is_some_and(|hash| {
        hash.len() == 43
            && hash
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/'))
    })
}

/// PuTTY's own folder first: only administrators can change it.
pub fn find_plink() -> Option<String> {
    let programs = ["ProgramFiles", "ProgramFiles(x86)"]
        .into_iter()
        .filter_map(std::env::var_os)
        .map(|dir| PathBuf::from(dir).join("PuTTY"));
    let path = std::env::var_os("PATH").unwrap_or_default();
    let found = programs
        .chain(std::env::split_paths(&path))
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join("plink.exe"))
        .find(|file| file.is_file())?;
    found.into_os_string().into_string().ok()
}

/// Only a missing file means that there are no servers. Anything else is an
/// error: the next save would otherwise replace servers and pinned keys that
/// a busy disk or profile merely hid for a moment.
pub fn load(dir: &Path) -> Result<Config, &'static str> {
    let sealed = match std::fs::read(dir.join(FILE)) {
        Ok(sealed) => sealed,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Config::default()),
        Err(_) => return Err(UNREADABLE),
    };
    crate::remote::protect(sealed, false)
        .ok()
        .and_then(|open| serde_json::from_slice::<Config>(&open).ok())
        .filter(|c| c.servers.len() <= MAX_SERVERS && c.servers.iter().all(Server::valid))
        .ok_or(UNREADABLE)
}

pub fn store(dir: &Path, config: &Config) -> Result<(), String> {
    let fail = |_| "Could not save the servers.".to_string();
    let bytes = serde_json::to_vec(config).map_err(|_| "Could not save the servers.")?;
    let sealed = crate::remote::protect(bytes, true)?;
    std::fs::create_dir_all(dir).map_err(fail)?;
    let tmp = dir.join("admin-servers.tmp");
    std::fs::File::create(&tmp)
        .and_then(|mut file| {
            std::io::Write::write_all(&mut file, &sealed)?;
            file.sync_all()
        })
        .and_then(|()| std::fs::rename(&tmp, dir.join(FILE)))
        .map_err(fail)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn server() -> Server {
        Server {
            label: "test-box".into(),
            user: "someone".into(),
            host: "box.example".into(),
            port: 22,
            fingerprint: format!("SHA256:{}", "b".repeat(43)),
            plink: if cfg!(windows) {
                r"C:\PuTTY\plink.exe".into()
            } else {
                "/usr/bin/plink".into()
            },
        }
    }

    #[test]
    fn labels_users_hosts_and_ports_are_strict() {
        for ok in ["ai-server", "box_1", "a.b"] {
            assert!(valid_label(ok), "{ok}");
        }
        for bad in ["", "-x", "a b", "a;b", "a\n", "ä", "$(x)", "a/b", ".x"] {
            assert!(!valid_label(bad), "{bad:?}");
        }
        for host in ["box", "box.example", "10.0.0.1", "::1", "fe80::1"] {
            assert!(valid_address("root", host, 22), "{host}");
        }
        for host in [
            "", "-oProxy", "a b", "a..b", "a.-b", "x@y", "a:22", "a;b", "a%b", "a\\b", "a.",
        ] {
            assert!(!valid_address("root", host, 22), "{host:?}");
        }
        assert!(valid_address("_svc", "box", 22));
        for user in ["", "-l", "a b", "a@b", "a'b", "a\"b", "a`b", "__x"] {
            assert!(!valid_address(user, "box", 22), "{user:?}");
        }
        assert!(!valid_address("root", "box", 0));
    }

    #[test]
    fn fingerprints_are_complete_sha256_values() {
        assert!(valid_fingerprint(&server().fingerprint));
        for bad in ["", "SHA256:", "MD5:aa", "SHA256:short"] {
            assert!(!valid_fingerprint(bad));
        }
        assert!(!valid_fingerprint(&format!("SHA256:{} x", "b".repeat(41))));
    }

    #[test]
    fn plink_must_be_absolute() {
        let mut row = server();
        assert!(row.valid());
        row.plink = "plink.exe".into();
        assert!(!row.valid());
    }

    #[cfg(windows)]
    #[test]
    fn the_file_is_sealed_and_only_a_missing_one_is_empty() {
        let dir = tempfile::tempdir().unwrap();
        let config = Config {
            enabled: true,
            servers: vec![server()],
        };
        store(dir.path(), &config).unwrap();
        let raw = std::fs::read(dir.path().join(FILE)).unwrap();
        assert!(!raw.windows(8).any(|w| w == b"test-box"));
        assert_eq!(load(dir.path()), Ok(config.clone()));
        std::fs::write(dir.path().join(FILE), serde_json::to_vec(&config).unwrap()).unwrap();
        assert_eq!(load(dir.path()), Err(UNREADABLE));
        let mut invalid = config;
        invalid.servers[0].port = 0;
        store(dir.path(), &invalid).unwrap();
        assert_eq!(load(dir.path()), Err(UNREADABLE));
        assert_eq!(load(&dir.path().join("missing")), Ok(Config::default()));
    }
}
