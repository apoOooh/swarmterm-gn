//! Trusted desktop bridge. The phone never receives native job or PTY identities.
use serde_json::Value;

#[tauri::command]
pub async fn remote_task_control(webview: tauri::Webview, request: Value) -> Result<Value, String> {
    if webview.label() != "main" {
        return Err("unavailable".into());
    }
    #[cfg(windows)]
    {
        tauri::async_runtime::spawn_blocking(move || run(webview, request))
            .await
            .map_err(|_| "unavailable".to_owned())?
    }
    #[cfg(not(windows))]
    {
        let _ = request;
        Err("unavailable".into())
    }
}

#[cfg(windows)]
fn run(webview: tauri::Webview, q: Value) -> Result<Value, String> {
    use serde_json::json;
    use std::{
        collections::HashMap,
        sync::{LazyLock, Mutex},
        time::{Duration, Instant},
    };
    use swarmterm_task::capture;
    use tauri::Manager;
    type Held = HashMap<String, (Instant, capture::Retention)>;
    static HELD: LazyLock<Mutex<Held>> = LazyLock::new(Default::default);
    let state = webview.state::<crate::pty::AppState>();
    state
        .admin_policy
        .check(crate::policy::Lock::RemoteControl)?;
    let id = q["id"].as_str().unwrap_or_default();
    let flag = |name: &str| q[name].as_bool() == Some(true);
    match q["op"].as_str() {
        Some("history") => {
            swarmterm_task::archive::list(q["offset"].as_u64().unwrap_or_default() as usize)
        }
        Some("retention") => {
            swarmterm_task::archive::configure(q["days"].as_u64().ok_or("invalid")?)?;
            swarmterm_task::archive::list(0)
        }
        Some("archive") => Ok(json!(swarmterm_task::archive::page(
            id,
            flag("command"),
            flag("output"),
            q["after"].as_u64(),
            q["before"].as_u64()
        ))),
        Some("list") => {
            let drives = crate::task_metrics::windows::drives(&q["projects"]);
            let mut data = crate::task_metrics::windows::read(1024, |e, row| {
                row["queuedMs"] = json!(e.queued_ms);
                row["cores"] = json!(e.physical_cores);
                row["threads"] = json!(e.threads);
                row["runLimitMinutes"] = json!(e.max_run_minutes);
                row["minimum"] = json!(1
                    .max(e.min_cores)
                    .max(e.threads.div_ceil(4).min(e.physical_cores)));
                row["target"] = json!(e.manual_cores);
                row["mode"] = json!(if e.scheduler_version != 1 {
                    "legacy"
                } else if e.no_rebalance {
                    "fixed"
                } else if e.manual_cores.is_some() {
                    "manual"
                } else {
                    "auto"
                });
                row["restart"] = json!(e.restartable);
                row["pending"] = json!(e.pending.is_some() || e.requeue_pending);
                row["reason"] = json!(e.wait_reason);
                if flag("titles") {
                    row["title"] =
                        json!(capture::read(&e.id, false, false, None).and_then(|d| d.title));
                }
            })?;
            data["drives"] = drives;
            if let Ok(pool) = swarmterm_task::pool_report() {
                data["physicalCapacity"] = json!(pool.total);
                data["shared"] = json!(pool.max_share);
                data["solo"] = json!(pool.lone_share);
            }
            if flag("origins") {
                let keys = serde_json::from_value::<Vec<String>>(data["liveKeys"].take())
                    .unwrap_or_default();
                data["owners"] = json!(crate::task_origins::owners(&state, &keys));
            }
            Ok(data)
        }
        Some("branches") => {
            let tickets = serde_json::from_value::<Vec<String>>(q["tickets"].clone())
                .map_err(|_| "invalid")?;
            Ok(json!(crate::remote::agents::task_branches(
                &webview,
                q["agent"].as_str().ok_or("invalid")?,
                q["session"].as_str().ok_or("invalid")?,
                q["account"].as_str(),
                &tickets
            )))
        }
        Some("completion") => Ok(json!(swarmterm_task::completion(id))),
        Some("detail") => {
            if flag("retain") {
                let mut held = HELD.lock().map_err(|_| "busy")?;
                if let Some((ts, _)) = held.get_mut(id) {
                    *ts = Instant::now();
                } else if held.len() < 32 {
                    if let Some(h) = capture::retain(id) {
                        let ts = Instant::now();
                        held.insert(id.to_owned(), (ts, h));
                        let key = id.to_owned();
                        tauri::async_runtime::spawn(async move {
                            let ttl = Duration::from_secs(900);
                            let mut delay = ttl;
                            loop {
                                tokio::time::sleep(delay).await;
                                let Ok(mut map) = HELD.lock() else { break };
                                let Some((last, _)) = map.get(&key) else {
                                    break;
                                };
                                delay = ttl.saturating_sub(last.elapsed());
                                if delay.is_zero() {
                                    map.remove(&key);
                                    break;
                                }
                            }
                        });
                    }
                }
            }
            Ok(json!(capture::page(
                id,
                flag("command"),
                flag("output"),
                q["after"].as_u64(),
                q["before"].as_u64()
            )))
        }
        Some("schedule") => {
            let n = q["value"].as_u64().and_then(|n| usize::try_from(n).ok());
            let expected = if flag("commit") {
                Some(q["expected"].as_str().ok_or("invalid")?)
            } else {
                None
            };
            match swarmterm_task::schedule(id, q["action"].as_str().ok_or("invalid")?, n, expected)
            {
                Ok(p) => Ok(json!(p)),
                Err(e) => Ok(json!({"blocked":match e.as_str(){
                "Disable legacy sharing first"|"Queue recovering"|"Incompatible owner or topology"|"Control pending"|"CPU cleanup pending"|"Queue changed. Preview again."|"Control requested, outcome unconfirmed"|"Another operation is pending"|"Fixed tasks occupy required P cores"|"Position outside urgency band"=>e.as_str(),
                _=>"This change is unavailable. Refresh the queue and check core limits."
                }})),
            }
        }
        _ => Err("invalid".into()),
    }
}
