//! Resolve only live native owners. Neither a shell environment variable
//! nor a PID alone establishes which terminal launched a task.
use std::{
    collections::{HashMap, HashSet},
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
};
use windows_sys::Win32::{
    Foundation::*,
    System::{Diagnostics::ToolHelp::*, Threading::*},
};
type Pane = (String, String);

fn ticket(s: &str) -> Option<(u32, u64)> {
    let mut fields = s.split('-');
    let pid = fields.next()?.parse().ok()?;
    let born = fields.next()?.parse().ok()?;
    if !matches!(fields.next(), None | Some("2"))
        || fields.next().is_some()
        || pid == 0
        || born == 0
    {
        return None;
    }
    Some((pid, born))
}
fn parents() -> Option<HashMap<u32, u32>> {
    // SAFETY: ToolHelp writes a single initialized, correctly sized entry.
    unsafe {
        let raw = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if raw == INVALID_HANDLE_VALUE {
            return None;
        }
        let snap = OwnedHandle::from_raw_handle(raw);
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of_val(&entry) as u32;
        let mut more = Process32FirstW(snap.as_raw_handle(), &mut entry);
        let mut map = HashMap::new();
        while more != 0 {
            map.insert(entry.th32ProcessID, entry.th32ParentProcessID);
            more = Process32NextW(snap.as_raw_handle(), &mut entry)
        }
        Some(map)
    }
}
pub(crate) fn creation(pid: u32) -> Option<u64> {
    unsafe {
        let raw = OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
            0,
            pid,
        );
        if raw.is_null() {
            return None;
        }
        let h = OwnedHandle::from_raw_handle(raw);
        let mut ts: [FILETIME; 4] = std::mem::zeroed();
        if GetProcessTimes(
            h.as_raw_handle(),
            &mut ts[0],
            &mut ts[1],
            &mut ts[2],
            &mut ts[3],
        ) == 0
            || WaitForSingleObject(h.as_raw_handle(), 0) != WAIT_TIMEOUT
        {
            return None;
        }
        Some((u64::from(ts[0].dwHighDateTime) << 32) | u64::from(ts[0].dwLowDateTime))
    }
}
fn ancestor(
    (mut pid, mut birth): (u32, u64),
    parents: &HashMap<u32, u32>,
    panes: &HashMap<u32, Pane>,
    mut lookup: impl FnMut(u32) -> Option<u64>,
) -> Option<Pane> {
    if lookup(pid)? != birth {
        return None;
    }
    let mut visited = HashSet::new();
    for _ in 0..64 {
        if !visited.insert(pid) {
            return None;
        }
        pid = *parents.get(&pid)?;
        let time = lookup(pid)?;
        if time > birth {
            return None;
        }
        if let Some(pane) = panes.get(&pid) {
            return Some(pane.clone());
        }
        birth = time;
    }
    None
}
pub(crate) fn owners(
    state: &crate::pty::AppState,
    tickets: &[String],
) -> HashMap<String, (String, String, Option<u64>)> {
    let mut out = HashMap::new();
    if tickets.is_empty() {
        return out;
    }
    let Ok(queue) = swarmterm_task::queue_id() else {
        return out;
    };
    let registered = crate::task_api::registered_owners(&queue);
    let panes: HashMap<_, _> = {
        let Ok(live) = state.terminals.lock() else {
            return out;
        };
        live.iter()
            .filter_map(|(id, t)| Some((t.pid?, (id.clone(), t.spawn_id.clone()))))
            .collect()
    };
    let tree = parents().unwrap_or_default();
    let mut cache = HashMap::new();
    for id in tickets {
        let Some(key) = ticket(id) else { continue };
        if let Some((pane, spawn, submitted_ms)) = registered.get(id) {
            if creation(key.0) == Some(key.1) {
                out.insert(
                    id.clone(),
                    (pane.clone(), spawn.clone(), Some(*submitted_ms)),
                );
            }
            continue;
        }
        let Some((generation, _)) = swarmterm_task::capture::origin(id) else {
            continue;
        };
        if let Some(pane) = ancestor(key, &tree, &panes, |pid| {
            *cache.entry(pid).or_insert_with(|| creation(pid))
        })
        .filter(|(_, spawn)| *spawn == generation)
        {
            out.insert(id.clone(), (pane.0, pane.1, None));
        }
    }
    let Ok(live) = state.terminals.lock() else {
        return HashMap::new();
    };
    out.retain(|_, (id, spawn, _)| live.get(id).is_some_and(|t| t.spawn_id == *spawn));
    out
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn task_origin_requires_continuous_older_chain() {
        let tree = HashMap::from([(9, 7), (7, 3)]);
        let panes = HashMap::from([(3, ("pane".into(), "spawn".into()))]);
        assert!(ancestor((9, 9), &tree, &panes, |pid| Some(pid.into())).is_some());
        assert!(ancestor((9, 8), &tree, &panes, |pid| Some(pid.into())).is_none());
        assert!(ancestor((9, 9), &tree, &panes, |pid| Some(if pid == 7 {
            11
        } else {
            pid.into()
        }))
        .is_none());
        assert!(
            ancestor((9, 9), &HashMap::from([(9, 7), (7, 9)]), &panes, |_| Some(
                9
            ))
            .is_none()
        );
        assert_eq!(ticket("9-8-2"), Some((9, 8)));
        assert_eq!(ticket("9-8-2-2"), None);
    }
}
