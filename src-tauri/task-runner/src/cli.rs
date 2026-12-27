use crate::{Control, Kind, Priority};
use std::path::PathBuf;

pub(crate) struct Request {
    pub title: Option<String>,
    pub min_cores: Option<usize>,
    pub restartable: bool,
    pub share_command: bool,
    pub capture_output: bool,
    pub log_file: Option<PathBuf>,
    pub kind: Kind,
    pub run: String,
    pub cwd: PathBuf,
    pub max: u32,
    pub wait: u32,
    pub priority: Priority,
    pub no_rebalance: bool,
    pub urgent: bool,
}

const USAGE: &str = concat!(
    "swarmterm-task -Kind build|test -MaxRunMinutes 1..120 -Run \"cmd command\"\n",
    "  [-Cwd folder] [-WaitMinutes 1..360] [-Priority Idle|BelowNormal] [-Urgent] [-NoRebalance]\n",
    "  [-Title text] [-MinCores n] [-Restartable] [-ShareCommand] [-CaptureOutput] [-LogFile new-path]\n",
    "  -Status [-Json] | -ShowConfig [-Json] | -History [-Lines 20] [-Json]\n",
    "  -Cancel pid[,pid...] for waiters, -Abort pid[,pid...] for running jobs\n",
    "  -MemGB is accepted for compatibility. Memory is measured only.\n",
    "  -Restartable cannot be combined with -LogFile.\n",
    "  -Help | -Version. Run via the shell after its normal permission checks."
);

fn parse(args: impl IntoIterator<Item = String>) -> Result<i32, String> {
    let mut args = args.into_iter().peekable();
    let mut options = std::collections::BTreeMap::new();
    while let Some(flag) = args.next() {
        let key = flag.to_ascii_lowercase();
        let value = match key.as_str() {
            "-status" | "-history" | "-json" | "-help" | "--help" | "-version" | "--version"
            | "-restartable" | "-captureoutput" | "-sharecommand" | "-urgent" | "-norebalance"
            | "-showconfig" => String::new(),
            "-kind" | "-maxrunminutes" | "-waitminutes" | "-priority" | "-cwd" | "-run"
            | "-title" | "-mincores" | "-logfile" | "-lines" | "-memgb" => {
                args.next().ok_or("missing value for task option")?
            }
            "-cancel" | "-abort" => {
                let mut ids = Vec::new();
                while args.peek().is_some_and(|id| !id.starts_with('-')) {
                    ids.push(args.next().unwrap());
                }
                ids.join(" ")
            }
            _ => return Err("unknown task option (see -Help)".into()),
        };
        if options.insert(key, value).is_some() {
            return Err("duplicate task option".into());
        }
    }
    let modes: Vec<_> = options
        .keys()
        .filter(|s| {
            matches!(
                s.as_str(),
                "-run"
                    | "-status"
                    | "-history"
                    | "-showconfig"
                    | "-cancel"
                    | "-abort"
                    | "-version"
                    | "--version"
                    | "-help"
                    | "--help"
            )
        })
        .cloned()
        .collect();
    let [mode] = modes.as_slice() else {
        return Err("choose one operation (see -Help)".into());
    };
    let value = options.remove(mode).unwrap();
    let json = options.remove("-json").is_some();
    let lines = if mode == "-history" {
        options.remove("-lines").map_or(Ok(20), |n| {
            n.parse::<usize>()
                .ok()
                .filter(|n| *n > 0)
                .ok_or("expected a positive -Lines value")
        })?
    } else {
        0
    };
    if (mode != "-run" && !options.is_empty())
        || options.contains_key("-lines")
        || (json && !matches!(mode.as_str(), "-status" | "-showconfig" | "-history"))
    {
        return Err("conflicting task options".into());
    }
    if options.contains_key("-restartable") && options.contains_key("-logfile") {
        return Err("-Restartable cannot use a single-use -LogFile".into());
    }
    match mode.as_str() {
        "-help" | "--help" => println!("{USAGE}"),
        "-version" | "--version" => println!("swarmterm-task {}", env!("CARGO_PKG_VERSION")),
        "-history" => {
            crate::queue::check_console_identity()?;
            let history = crate::history(lines)?;
            if json {
                println!("{}", serde_json::json!({"version":1,"events":history}));
            } else {
                for event in history {
                    println!("{}", crate::display(&event));
                }
            }
        }
        "-showconfig" => {
            crate::queue::check_console_identity()?;
            let pool = crate::pool_report()?;
            let policy = crate::policy()?;
            let native = crate::location()?;
            let binding = crate::legacy::status()?;
            let (mode, state, warning) = match &binding {
                Some(b) => ("workspace-v1", &b.directory,
                    "Shared with the verified workspace heavy.ps1 v1 script. Drain both queues before changing the binding. Portable heavy queues are incompatible."),
                None => ("native", &native,
                    "Independent queue. Continue using the workspace wrapper where required. Do not mix it with this queue for the same workloads."),
            };
            let config = serde_json::json!({"version":1,"queueId":crate::queue_id()?,
                "mode":mode, "binding":binding, "stateDirectory":state, "nativeDirectory":native,
                "compatibilityWarning":warning,
                "reservedCpus":pool.reserved_cpus, "maxShare":pool.max_share,
                "loneShare":pool.lone_share,"poolCores":pool.total,"pCores":pool.p_cores,
                "policy":policy,"pool":pool});
            if json {
                println!("{config}");
            } else {
                println!("{config:#}");
            }
        }
        "-status" => {
            crate::queue::check_console_identity()?;
            let status = crate::snapshot()?;
            if json {
                println!(
                    "{}",
                    serde_json::to_string(&status).map_err(|e| e.to_string())?
                )
            } else {
                print_status(&status);
            }
        }
        "-cancel" | "-abort" => {
            let action = if mode == "-cancel" {
                Control::Cancel
            } else {
                Control::Abort
            };
            let mut result = 0;
            let pids = task_ids(&value)?;
            let outcomes = match crate::queue::control_pids(&pids, action) {
                Ok(outcomes) => outcomes,
                Err(error) => {
                    eprintln!("swarmterm-task: {}", crate::display(&error.to_string()));
                    return Ok(error.exit());
                }
            };
            for (pid, outcome) in pids.into_iter().zip(outcomes) {
                match outcome {
                    Ok(()) => println!("{pid} {action:?} confirmed"),
                    Err(error) => {
                        eprintln!("{pid} {}", crate::display(&error.to_string()));
                        result = result.max(error.exit());
                    }
                }
            }
            return Ok(result);
        }
        "-run" => {
            crate::queue::check_console_identity()?;
            if value.trim().is_empty() {
                return Err("-Run requires a command".into());
            }
            let kind = match options
                .remove("-kind")
                .unwrap_or_default()
                .to_ascii_lowercase()
                .as_str()
            {
                "build" => Kind::Build,
                "test" => Kind::Test,
                _ => return Err("expected -Kind build or test".into()),
            };
            let max = options
                .remove("-maxrunminutes")
                .and_then(|v| v.parse().ok())
                .filter(|n| (1..=120).contains(n))
                .ok_or("-MaxRunMinutes must be 1..120")?;
            let wait = options
                .remove("-waitminutes")
                .unwrap_or_else(|| "180".into())
                .parse()
                .ok()
                .filter(|n| (1..=360).contains(n))
                .ok_or("-WaitMinutes must be 1..360")?;
            let priority = match options
                .remove("-priority")
                .unwrap_or_else(|| "Idle".into())
                .to_ascii_lowercase()
                .as_str()
            {
                "idle" => Priority::Idle,
                "belownormal" => Priority::BelowNormal,
                _ => return Err("expected -Priority Idle or BelowNormal".into()),
            };
            if let Some(mem) = options.remove("-memgb") {
                if !mem.parse::<f64>().is_ok_and(f64::is_finite) {
                    return Err("invalid -MemGB".into());
                }
                eprintln!("-MemGB ignored, RAM is not limited");
            }
            let cwd = dunce::canonicalize(options.remove("-cwd").unwrap_or_else(|| ".".into()))
                .map_err(|_| "invalid -Cwd")?;
            if !cwd.is_dir() || cwd.as_os_str().to_string_lossy().starts_with('\\') {
                return Err("-Cwd must be a local directory".into());
            }
            let title = options.remove("-title");
            if title
                .as_deref()
                .is_some_and(|s| !crate::capture::valid_title(s))
            {
                return Err("invalid task title".into());
            }
            let min_cores = options
                .remove("-mincores")
                .map(|s| {
                    s.parse::<usize>()
                        .ok()
                        .filter(|n| *n > 0)
                        .ok_or("invalid -MinCores")
                })
                .transpose()?;
            let log_file = options.remove("-logfile").map(|p| cwd.join(p));
            return crate::queue::run(Request {
                title,
                min_cores,
                restartable: options.contains_key("-restartable"),
                share_command: options.contains_key("-sharecommand"),
                capture_output: options.contains_key("-captureoutput")
                    || std::env::var("SWARMTERM_TASK_CAPTURE_OUTPUT").as_deref() != Ok("0"),
                log_file,
                kind,
                max,
                wait,
                priority,
                cwd,
                run: value,
                no_rebalance: options.contains_key("-norebalance"),
                urgent: options.contains_key("-urgent"),
            });
        }
        _ => unreachable!(),
    }
    Ok(0)
}

pub fn run_cli() -> i32 {
    parse(std::env::args().skip(1)).unwrap_or_else(|e| {
        eprintln!("swarmterm-task: {}", crate::display(&e));
        1
    })
}

fn task_ids(value: &str) -> Result<Vec<u32>, String> {
    let mut ids = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for token in value
        .split(|c: char| c == ',' || c.is_whitespace())
        .filter(|s| !s.is_empty())
    {
        let pid = token
            .parse::<u32>()
            .ok()
            .filter(|n| *n != 0)
            .ok_or("expected positive task PIDs")?;
        if seen.insert(pid) {
            ids.push(pid);
        }
    }
    if ids.is_empty() {
        return Err("provide a task PID".into());
    }
    Ok(ids)
}

fn print_status(status: &crate::Snapshot) {
    fn gib(value: Option<u64>) -> String {
        value.map_or_else(
            || "n/a".to_owned(),
            |n| format!("{:.2} GiB", n as f64 / 1073741824.0),
        )
    }
    if let Some(p) = &status.pool {
        println!(
            "Pool {}/{} cores free, share {}, RAM available {} (measured only)",
            p.free,
            p.total,
            p.share,
            gib(p.available_bytes)
        );
        println!(
            "Reserved CPUs {:?}, excluded CPUs {:?}, excluded groups {:?}",
            p.reserved_cpus, p.excluded_cpus, p.excluded_groups
        );
        if p.recovering {
            println!("Waiting for queue recovery");
        }
    }
    if status.entries.is_empty() {
        println!("task queue empty");
    }
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;
    let mut waiting = 0;
    for row in &status.entries {
        let elapsed = now.saturating_sub(row.started_ms.unwrap_or(row.queued_ms)) / 1000;
        let position = if row.state == crate::State::Waiting {
            waiting += 1;
            format!(
                "waiting #{waiting} for {}",
                crate::display(row.wait_reason.as_deref().unwrap_or("queue"))
            )
        } else {
            "running".into()
        };
        println!(
            "PID {} {:?} {}{}{} {:?} {}:{:02} / {} min · CPUs {:?} ({} of {} cores), {} threads",
            row.pid,
            row.kind,
            position,
            if row.urgent { " urgent" } else { "" },
            if row.no_rebalance { " fixed" } else { "" },
            row.priority,
            elapsed / 60,
            elapsed % 60,
            row.max_run_minutes,
            row.cpus,
            row.physical_cores,
            row.demand,
            row.threads
        );
        println!(
            "  RAM est {:.2} GiB now {} peak {} · {} {}",
            row.estimate_gb,
            gib(row.private_bytes),
            gib(row.peak_bytes),
            crate::display(&row.cwd),
            crate::display(&row.label)
        );
        if let Some(action) = row.pending {
            println!("  {action:?} pending");
        }
        if row.tuning_failures > 0 {
            println!("  {} tuning warnings", row.tuning_failures);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_restart_with_single_use_log() {
        let args = [
            "-Kind",
            "test",
            "-Restartable",
            "-LogFile",
            "result.log",
            "-Run",
            "echo test",
        ];
        assert_eq!(
            parse(args.map(String::from)).unwrap_err(),
            "-Restartable cannot use a single-use -LogFile"
        );
    }
    #[test]
    fn validates_all_ids_before_control_and_preserves_input_order() {
        assert_eq!(task_ids("432, 123 432").unwrap(), vec![432, 123]);
        for s in ["", " ,", "1,no", "0", "99999999999"] {
            assert!(task_ids(s).is_err());
        }
    }
}
