//! `--remote-boot-check`: a rehearsal exactly where the worker would run,
//! with the service's token in Windows' service session. It takes no lease and
//! opens no gateway connection, so it can run beside a desktop or a worker.
//! A throwaway terminal host outside `host\` starts each CLI with `--version`.
//! The result holds codes and counts only: no names, folders or output.
use super::*;

pub(super) const RESULT: &str = "remote-boot.check";
/// Not below `host\`, where a running host means that a desktop has sessions.
const FOLDER: &str = "remote-boot-check";
/// The service ends the check after 120 s.
const LIMIT: Duration = Duration::from_secs(90);

#[derive(Serialize, Deserialize, Default, Debug, PartialEq)]
pub(crate) struct Report {
    /// Seconds since 1970.
    pub at: u64,
    pub version: String,
    /// Sessions that would be reopened, and the saved ones that would not.
    pub sessions: usize,
    pub left_out: usize,
    /// The phone would not get a usable session.
    pub problems: Vec<String>,
    /// Something would be missing.
    pub warnings: Vec<String>,
}

/// What the worker program found out.
#[derive(Deserialize, Default)]
#[serde(default)]
struct Found {
    gateway: bool,
    host: bool,
    /// Agents whose CLI printed a version in a real console.
    clis: Vec<String>,
}

pub(super) fn main(dir: &Path, roaming: &Path, bin: &Path, life: &Life) -> i32 {
    let mut report = Report {
        version: env!("CARGO_PKG_VERSION").into(),
        ..Default::default()
    };
    if life::elevated() {
        report.problems.push("elevated".into());
    } else {
        examine(dir, roaming, bin, life, &mut report);
    }
    report.at = now();
    write(dir, &report)
}
pub(super) fn now() -> u64 {
    std::time::UNIX_EPOCH
        .elapsed()
        .map_or(0, |time| time.as_secs())
}
fn write(dir: &Path, report: &Report) -> i32 {
    let tmp = dir.join("remote-boot.check.tmp");
    let written = serde_json::to_vec(report)
        .map_err(io::Error::other)
        .and_then(|data| fs::write(&tmp, data))
        .and_then(|()| fs::rename(tmp, dir.join(RESULT)));
    if written.is_ok() {
        life::FINISHED
    } else {
        life::FAILED
    }
}
pub(super) fn read(dir: &Path) -> Option<Report> {
    serde_json::from_slice(&fs::read(dir.join(RESULT)).ok()?).ok()
}

fn examine(dir: &Path, roaming: &Path, bin: &Path, life: &Life, report: &mut Report) {
    let Report {
        problems, warnings, ..
    } = report;
    let setup = match Setup::read(dir, roaming) {
        Ok(setup) => setup,
        Err(_) => return problems.push("switched-off".into()),
    };
    if !setup.notes.is_empty() {
        warnings.push("files".into());
    }
    let mut clis = Vec::new();
    setup.launcher(dir, |launcher| {
        match copy::read(dir) {
            Ok(mut copy) => {
                let (panes, skips) = setup.sessions(launcher, &mut copy, life);
                report.sessions = panes.len();
                report.left_out = skips.len();
                if !skips.is_empty() {
                    warnings.push("sessions".into());
                }
            }
            Err(_) => problems.push("pairing".into()),
        }
        let offers = launcher.offers(&setup.policy);
        // An account nobody uses is no finding. Without any login the phone
        // reaches sessions that cannot answer.
        if !offers.is_empty() && offers.iter().all(|offer| offer["login"] == false) {
            problems.push("login".into());
        }
        clis.extend(offers.into_iter().filter(|o| o["accountId"].is_null()));
    });
    if clis.is_empty() {
        problems.push("no-cli".into());
    }
    let Some(node) = setup.node() else {
        return problems.push("node".into());
    };
    life.beat();
    match rehearse(dir, bin, life, &setup, &node, &clis) {
        Ok(found) => {
            if !found.gateway {
                problems.push("gateway".into());
            }
            if !found.host {
                problems.push("terminal-host".into());
            } else {
                let mut works = 0;
                for cli in &clis {
                    let agent = cli["agentId"].as_str().unwrap_or_default();
                    if found.clis.iter().any(|a| a == agent) {
                        works += 1;
                    } else {
                        warnings.push(format!("cli:{agent}"));
                    }
                }
                if works == 0 && !clis.is_empty() {
                    problems.push("no-cli".into());
                }
            }
        }
        Err(why) => problems.push(why.into()),
    }
}

/// Run the worker program in its check mode with a terminal host of its own.
fn rehearse(
    dir: &Path,
    bin: &Path,
    life: &Life,
    setup: &Setup,
    node: &Path,
    clis: &[Value],
) -> Result<Found, &'static str> {
    let folder = dir.join(FOLDER);
    let host = launch::at(&folder, &bin.join(launch::HOST_EXE)).map_err(|_| "installation")?;
    let clear = || {
        // Only a host that runs from this very folder.
        if host.exe.is_file() {
            let _ = launch::end(&host);
        }
        fs::remove_dir_all(&folder)
    };
    let _ = clear();
    let result = launch::install(&host)
        .map_err(|_| "installation")
        .and_then(|()| {
            let (mut child, mut input, lines) =
                start_node(&setup.environment, node, bin).map_err(|_| "node")?;
            let payload = json!({"check":true,"version":env!("CARGO_PKG_VERSION"),
                "hostDir":host.data_dir,"home":setup.home,"launches":clis});
            let sent = writeln!(input, "{payload}");
            let found = sent.ok().and_then(|()| answer(&lines, life));
            drop(input);
            let _ = child.kill();
            let _ = child.wait();
            found.ok_or("worker")
        });
    let _ = clear();
    result
}
fn answer(lines: &Lines, life: &Life) -> Option<Found> {
    use std::sync::mpsc::RecvTimeoutError;
    let end = Instant::now() + LIMIT;
    while Instant::now() < end && !life.ending() {
        life.beat();
        match lines.recv_timeout(TICK) {
            Ok(line) => {
                if let Some(reply) = line.strip_prefix(b"check ") {
                    return serde_json::from_slice(reply).ok();
                }
            }
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => return None,
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_answer_of_the_worker_is_read_among_its_signs_of_life() {
        let life = Life::default();
        let (tx, rx) = std::sync::mpsc::channel();
        tx.send(b"alive\n".to_vec()).unwrap();
        tx.send(b"check {\"gateway\":true,\"clis\":[\"codex\"]}\n".to_vec())
            .unwrap();
        let found = answer(&rx, &life).unwrap();
        assert!(found.gateway && !found.host);
        assert_eq!(found.clis, ["codex"]);
        drop(tx);
        assert!(answer(&rx, &life).is_none());
    }

    #[test]
    fn a_report_survives_the_file_and_names_a_missing_set_up() {
        let d = tempfile::tempdir().unwrap();
        let dir = d.path();
        assert_eq!(read(dir), None);
        let mut report = Report::default();
        examine(dir, dir, dir, &Life::default(), &mut report);
        assert_eq!(report.problems, ["switched-off"]);
        assert_eq!(write(dir, &report), 0);
        assert_eq!(read(dir).unwrap(), report);
    }
}
