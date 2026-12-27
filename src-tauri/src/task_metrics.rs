//! Local OS sampling for the authenticated Remote Tasks page.
#[tauri::command]
pub async fn remote_task_sample(webview: tauri::Webview) -> Result<serde_json::Value, String> {
    if webview.label() != "main" {
        return Err("unavailable".into());
    }
    #[cfg(windows)]
    {
        tauri::async_runtime::spawn_blocking(windows::sample)
            .await
            .map_err(|_| "unavailable".to_owned())?
    }
    #[cfg(not(windows))]
    Err("unavailable".into())
}

#[cfg(windows)]
pub(crate) mod windows {
    use serde_json::{json, Value};
    use std::sync::Mutex;
    use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
    use swarmterm_task::{ObservationError, State};
    use windows_sys::Win32::{
        Foundation::FILETIME,
        System::{
            SystemInformation::{GlobalMemoryStatusEx, GROUP_AFFINITY, MEMORYSTATUSEX},
            Threading::{
                GetActiveProcessorCount, GetActiveProcessorGroupCount, GetCurrentThread,
                GetSystemTimes, SetThreadGroupAffinity,
            },
        },
    };

    pub(crate) fn drives(projects: &Value) -> Value {
        use windows_sys::Win32::Storage::FileSystem::{GetDiskFreeSpaceExW, GetDriveTypeW};
        let system = std::env::var("SystemDrive")
            .unwrap_or_else(|_| "C:".to_owned())
            .to_ascii_uppercase();
        let mut rows = vec![];
        for letter in 'A'..='Z' {
            let drive = format!("{letter}:");
            let project = projects
                .as_array()
                .is_some_and(|p| p.iter().any(|v| v == &drive));
            if !project && drive != system {
                continue;
            }
            // Only local drive roots. Never probe arbitrary paths or network shares.
            let root = [letter as u16, 58, 92, 0];
            let mut free = 0u64;
            let available = unsafe {
                matches!(GetDriveTypeW(root.as_ptr()), 2 | 3 | 6)
                    && GetDiskFreeSpaceExW(
                        root.as_ptr(),
                        &mut free,
                        std::ptr::null_mut(),
                        std::ptr::null_mut(),
                    ) != 0
            };
            rows.push(json!({"drive":drive,"system":drive==system,"project":project,"freeBytes":available.then_some(free)}));
        }
        Value::Array(rows)
    }

    type Times = (u32, u64, u64, u64);
    static PREVIOUS: Mutex<Option<(Instant, Vec<Times>)>> = Mutex::new(None);

    fn usage(before: &[Times], after: &[Times]) -> Option<u64> {
        if before.len() != after.len() {
            return None;
        }
        let mut busy = 0u128;
        let mut total = 0u128;
        for (&(count, i, k, u), &(new_count, idle, kernel, user)) in before.iter().zip(after) {
            if count == 0 || count != new_count {
                return None;
            }
            let kernel = kernel.checked_sub(k)?;
            let ticks = kernel.checked_add(user.checked_sub(u)?)?;
            let idle = idle.checked_sub(i)?;
            if ticks == 0 || idle > kernel {
                return None;
            }
            total += u128::from(ticks);
            busy += u128::from(ticks - idle);
        }
        (total > 0).then(|| ((100 * busy + total / 2) / total) as u64)
    }

    fn clock(t: FILETIME) -> u64 {
        (u64::from(t.dwHighDateTime) << 32) | u64::from(t.dwLowDateTime)
    }

    fn group(index: u16, pin: bool) -> Option<Times> {
        // SAFETY: all pointers are writable local structs. Only the disposable
        // sampling thread changes groups. The Tauri worker is never pinned.
        unsafe {
            let count = GetActiveProcessorCount(index);
            if !(1..=usize::BITS).contains(&count) {
                return None;
            }
            if pin {
                let mut affinity: GROUP_AFFINITY = std::mem::zeroed();
                affinity.Group = index;
                affinity.Mask = usize::MAX >> (usize::BITS - count);
                if SetThreadGroupAffinity(GetCurrentThread(), &affinity, std::ptr::null_mut()) == 0
                {
                    return None;
                }
            }
            let mut idle = std::mem::zeroed();
            let mut kernel = std::mem::zeroed();
            let mut user = std::mem::zeroed();
            if GetSystemTimes(&mut idle, &mut kernel, &mut user) == 0 {
                return None;
            }
            Some((count, clock(idle), clock(kernel), clock(user)))
        }
    }

    fn cpu() -> Option<u64> {
        static CACHE: Mutex<Option<(Instant, Option<u64>)>> = Mutex::new(None);
        let mut cache = CACHE.lock().ok()?;
        if let Some((at, value)) = *cache {
            if at.elapsed() < Duration::from_secs(1) {
                return value;
            }
        }
        let value = read_cpu();
        *cache = Some((Instant::now(), value));
        value
    }
    fn read_cpu() -> Option<u64> {
        let mut prior = PREVIOUS.lock().ok()?;
        let old = prior.take();
        // SAFETY: system query with no arguments.
        let groups = unsafe { GetActiveProcessorGroupCount() };
        let times = match groups {
            0 => return None,
            1 => vec![group(0, false)?],
            _ => std::thread::Builder::new()
                .spawn(move || {
                    (0..groups)
                        .map(|i| group(i, true))
                        .collect::<Option<Vec<_>>>()
                })
                .ok()?
                .join()
                .ok()??,
        };
        let now = Instant::now();
        *prior = Some((now, times));
        let (last, before) = old?;
        if now.duration_since(last) > Duration::from_secs(10) {
            return None;
        }
        usage(&before, &prior.as_ref()?.1)
    }

    pub fn sample() -> Result<Value, String> {
        read(100, |_, _| {})
    }
    pub fn read(
        limit: usize,
        mut extra: impl FnMut(&swarmterm_task::Entry, &mut Value),
    ) -> Result<Value, String> {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| "unavailable")?
            .as_millis() as u64;
        let (entries, missing) = match swarmterm_task::observe() {
            Ok(s) => (s.entries, false),
            Err(ObservationError::Missing) => (vec![], true),
            Err(ObservationError::Busy) => return Err("busy".into()),
            Err(ObservationError::Invalid) => return Err("invalid".into()),
            Err(_) => return Err("unavailable".into()),
        };
        let running = entries.iter().filter(|e| e.state == State::Running).count();
        let allocated: usize = entries
            .iter()
            .filter(|e| e.state == State::Running)
            .map(|e| e.cpus.len())
            .sum();
        let rows: Vec<_> = entries
            .iter()
            .take(limit)
            .map(|e| {
                let mut row = json!({
                    "key": e.id, "kind": e.kind, "state": e.state, "urgent": e.urgent,
                    "elapsedMs": now.saturating_sub(e.started_ms.unwrap_or(e.queued_ms)),
                    "cpus": e.cpus.len(),
                });
                if let (Some(bytes), Some(age)) = (
                    e.private_bytes,
                    e.private_sampled_ms.and_then(|ts| now.checked_sub(ts)),
                ) {
                    if age < 10_000 && e.state == State::Running {
                        row["privateBytes"] = bytes.into();
                        row["privateAgeMs"] = age.into();
                    }
                }
                extra(e, &mut row);
                row
            })
            .collect();
        let mut result = json!({
            "sampledAtMs": now, "running": running, "waiting": entries.len() - running,
            "allocated": allocated, "truncated": entries.len() > rows.len(),
            "uninitialized": missing, "rows": rows,
            "liveKeys": entries.iter().take(1024).map(|e| &e.id).collect::<Vec<_>>(),
        });
        if let Some(value) = cpu() {
            result["cpuPercent"] = value.into();
        }
        if let Some(value) = swarmterm_task::logical_capacity() {
            result["capacity"] = value.into();
        }
        // SAFETY: dwLength specifies the full, writable MEMORYSTATUSEX buffer.
        unsafe {
            let mut status: MEMORYSTATUSEX = std::mem::zeroed();
            status.dwLength = std::mem::size_of::<MEMORYSTATUSEX>() as u32;
            if GlobalMemoryStatusEx(&mut status) != 0
                && status.ullTotalPhys > 0
                && status.ullAvailPhys <= status.ullTotalPhys
            {
                result["physicalTotalBytes"] = status.ullTotalPhys.into();
                result["physicalAvailableBytes"] = status.ullAvailPhys.into();
            }
        }
        Ok(result)
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        #[test]
        fn system_drive_is_combined_with_the_same_project_drive() {
            let system = std::env::var("SystemDrive")
                .unwrap_or_else(|_| "C:".to_owned())
                .to_ascii_uppercase();
            let rows = drives(&json!([system, system, "invalid"]));
            assert_eq!(rows.as_array().unwrap().len(), 1);
            assert_eq!(rows[0]["project"], true);
            assert_eq!(rows[0]["system"], true);
            assert!(rows[0]["freeBytes"].is_u64());
        }
        #[test]
        fn weights_all_groups_by_ticks_and_counts_idle_once() {
            let a = [(4, 10, 20, 5), (2, 0, 0, 0)];
            let b = [(4, 30, 50, 15), (2, 5, 10, 0)];
            assert_eq!(usage(&a, &b), Some(50));
            assert_eq!(usage(&a, &b[..1]), None);
            assert_eq!(usage(&a, &a), None);
            assert_eq!(usage(&b, &a), None);
            assert_eq!(usage(&a, &[(4, 41, 50, 15), b[1]]), None);
            assert_eq!(usage(&a, &[(8, 30, 50, 15), b[1]]), None);
        }
    }
}
