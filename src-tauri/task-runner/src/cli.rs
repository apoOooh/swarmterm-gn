use crate::{Control, Kind, Priority};
use std::path::PathBuf;

pub(crate) struct Request {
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
    "  -Status [-Json] | -ShowConfig [-Json] | -Cancel pid | -Abort pid"
);

fn parse(args: impl IntoIterator<Item = String>) -> Result<i32, String> {
    let mut args = args.into_iter();
    let mut options = std::collections::BTreeMap::new();
    while let Some(flag) = args.next() {
        let key = flag.to_ascii_lowercase();
        let value = match key.as_str() {
            "-status" | "-json" | "-help" | "--help" | "-version" | "--version" | "-urgent"
            | "-norebalance" | "-showconfig" => String::new(),
            "-kind" | "-maxrunminutes" | "-waitminutes" | "-priority" | "-cwd" | "-run"
            | "-cancel" | "-abort" | "-memgb" => {
                args.next().ok_or("missing value for task option")?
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
    if (mode != "-run" && !options.is_empty())
        || (json && !matches!(mode.as_str(), "-status" | "-showconfig"))
    {
        return Err("conflicting task options".into());
    }
    match mode.as_str() {
        "-help" | "--help" => println!("{USAGE}"),
        "-version" | "--version" => println!("swarmterm-task {}", env!("CARGO_PKG_VERSION")),
        "-showconfig" => {
            crate::queue::check_console_identity()?;
            let pool = crate::topology::detect()?;
            println!(
                "{}",
                serde_json::json!({"queueId":crate::queue_id()?,"reservedCpus":pool.reserved,
                "maxShare":pool.max,"loneShare":pool.lone,"poolCores":pool.units.len(),"pCores":pool.eligible(true).len()})
            );
        }
        "-status" => {
            crate::queue::check_console_identity()?;
            let status = crate::snapshot()?;
            if json {
                println!(
                    "{}",
                    serde_json::to_string(&status).map_err(|e| e.to_string())?
                )
            } else if status.entries.is_empty() {
                println!("task queue empty")
            } else {
                for row in status.entries {
                    println!(
                        "{} {:?} {:?} cpus {:?} threads {} {}",
                        row.pid,
                        row.kind,
                        row.state,
                        row.cpus,
                        row.threads,
                        crate::display(&row.cwd)
                    );
                }
            }
        }
        "-cancel" | "-abort" => {
            let action = if mode == "-cancel" {
                Control::Cancel
            } else {
                Control::Abort
            };
            let pid = value.parse::<u32>().map_err(|_| "expected a task PID")?;
            if let Err(e) = crate::queue::control_pid(pid, action) {
                eprintln!("{}", crate::display(&e.to_string()));
                return Ok(e.exit());
            }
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
            return crate::queue::run(Request {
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
