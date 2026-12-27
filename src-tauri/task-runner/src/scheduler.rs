//! All previews and commits use the same locked native ledger.
use super::*;

#[derive(Debug, Default, Serialize, Deserialize)]
pub(super) struct Intent {
    pub rank: Option<u64>,
    serial: u64,
    #[serde(default)]
    wait_seconds: u64,
    #[serde(default)]
    stop_by: u64,
    rollback: Option<Rollback>,
}
#[derive(Debug, Serialize, Deserialize)]
struct Rollback {
    #[serde(default)]
    donor: bool,
    #[serde(default)]
    donor_count: usize,
    expires: u64,
    target: String,
    cores: usize,
    manual: Option<usize>,
    rank: Option<u64>,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SchedulePreview {
    pub revision: String,
    pub waiting: Vec<(String, bool)>,
    pub running: Vec<(String, usize, Option<usize>)>,
    pub changes: Vec<GrantChange>,
    pub position: Option<usize>,
    pub minimum: usize,
    pub maximum: usize,
    pub warnings: Vec<String>,
}
#[derive(Debug, Serialize)]
pub struct GrantChange {
    pub id: String,
    pub cores: usize,
}

fn floor(r: &Entry) -> usize {
    if r.no_rebalance {
        r.physical_cores
    } else {
        1.max(r.min_cores)
            .max(r.threads.div_ceil(4).min(r.physical_cores))
    }
}
fn intent(t: &mut Ticket) -> &mut Intent {
    t.scheduling.get_or_insert_with(Default::default)
}

// Once a band has an explicit order, append arrivals independent of clock changes.
pub(super) fn append(entries: &[Ticket], new: &mut Ticket) {
    if new.row.state != State::Waiting {
        return;
    }
    let band = entries.iter().filter(|t| {
        (t.row.state == State::Waiting || t.row.requeue_pending) && t.row.urgent == new.row.urgent
    });
    if let Some(last) = band.filter_map(|t| t.scheduling.as_ref()?.rank).max() {
        intent(new).rank = Some(last.saturating_add(1));
    }
}

pub(super) fn insert_successor(tickets: &mut [Ticket], id: &str, rank: u64, urgent: bool) {
    for t in tickets
        .iter_mut()
        .filter(|t| t.row.state == State::Waiting && t.row.urgent == urgent)
    {
        let i = intent(t);
        if i.rank.is_some_and(|v| v >= rank) {
            i.rank = i.rank.map(|v| v.saturating_add(1))
        }
    }
    if let Some(t) = tickets.iter_mut().find(|t| t.row.id == id) {
        intent(t).rank = Some(rank)
    }
    order(tickets);
}
pub(super) fn start_revision(tickets: &[Ticket], id: &str) -> Option<u64> {
    let i = tickets
        .iter()
        .find(|t| t.row.id == id)?
        .scheduling
        .as_ref()?;
    (i.rollback.as_ref()?.target == id).then_some(i.serial)
}
pub(super) fn record_wait(tickets: &mut [Ticket], id: &str, seconds: u64) {
    if let Some(t) = tickets.iter_mut().find(|t| t.row.id == id) {
        intent(t).wait_seconds = seconds;
    }
}

pub(super) fn reconcile(tickets: &mut [Ticket]) {
    for t in tickets.iter_mut() {
        if t.row.requeue_pending && t.scheduling.as_ref().is_none_or(|i| i.stop_by < now()) {
            t.row.requeue_pending = false;
        }
    }
    let Some(plan) = tickets
        .iter()
        .find_map(|t| t.scheduling.as_ref()?.rollback.as_ref())
    else {
        return;
    };
    let target = tickets.iter().find(|t| t.row.id == plan.target);
    let donors = tickets.iter().filter(|t| {
        t.scheduling
            .as_ref()
            .and_then(|i| i.rollback.as_ref())
            .is_some_and(|r| r.donor)
    });
    let intact = donors.clone().count() == plan.donor_count;
    let complete = intact
        && donors
            .into_iter()
            .all(|t| t.row.manual_cores.is_none_or(|n| n == t.row.physical_cores))
        && target.is_some_and(|t| {
            t.row.state == State::Running
                && t.row.wait_reason.as_deref() != Some("starting")
                && t.row.physical_cores == plan.cores
        });
    if !complete && intact && target.is_some() && now() < plan.expires {
        return;
    }
    for t in tickets.iter_mut() {
        if let Some(i) = t.scheduling.as_mut() {
            if let Some(old) = i.rollback.take() {
                if complete && t.row.id != old.target && old.manual.is_none() {
                    t.row.manual_cores = None;
                }
                if !complete {
                    t.row.manual_cores = old.manual;
                    i.rank = old.rank;
                }
            }
        }
    }
    order(tickets);
}
pub(super) fn sync(tickets: &mut [Ticket], row: &mut Entry) {
    reconcile(tickets);
    if let Some(t) = tickets.iter().find(|t| t.row.id == row.id) {
        row.manual_cores = t.row.manual_cores;
        row.urgent = t.row.urgent;
        row.requeue_pending = t.row.requeue_pending;
    }
}

fn plan(
    tickets: &mut [Ticket],
    pool: &Pool,
    id: &str,
    action: &str,
    value: Option<usize>,
    revision: String,
) -> Result<SchedulePreview, String> {
    let idx = tickets
        .iter()
        .position(|t| t.row.id == id)
        .ok_or("Task has ended")?;
    let row = tickets[idx].row.clone();
    let waiting = row.state == State::Waiting;
    if row.wait_reason.as_deref() == Some("starting") && action != "abort" {
        return Err("Task is starting".into());
    }
    let cap = if tickets.len() == 1 {
        pool.lone
    } else {
        pool.max
    };
    let donors: Vec<_> = tickets
        .iter()
        .enumerate()
        .filter(|(_, t)| t.row.id != id && t.row.state == State::Running)
        .map(|(i, _)| i)
        .collect();
    let minimum = if row.no_rebalance && waiting {
        pool.share(tickets.len()).min(pool.eligible(true).len())
    } else {
        floor(&row)
    };
    let available = pool
        .units
        .len()
        .saturating_sub(donors.iter().map(|&i| floor(&tickets[i].row)).sum());
    let maximum = if row.no_rebalance {
        minimum
    } else {
        cap.min(available)
    };
    let mut p = SchedulePreview {
        revision,
        running: tickets
            .iter()
            .filter(|t| t.row.state == State::Running)
            .map(|t| (t.row.id.clone(), t.row.physical_cores, t.row.manual_cores))
            .collect(),
        waiting: tickets
            .iter()
            .filter(|t| t.row.state == State::Waiting)
            .map(|t| (t.row.id.clone(), t.row.urgent))
            .collect(),
        changes: vec![],
        position: None,
        minimum,
        maximum,
        warnings: vec![],
    };
    if action == "range" {
        return Ok(p);
    }
    if tickets.iter().any(|t| {
        t.row.requeue_pending || t.scheduling.as_ref().is_some_and(|i| i.rollback.is_some())
    }) && !matches!(action, "abort" | "cancel")
    {
        return Err("Another operation is pending".into());
    }
    let serial = tickets
        .iter()
        .filter_map(|t| Some(t.scheduling.as_ref()?.serial))
        .max()
        .unwrap_or(0)
        .checked_add(1)
        .ok_or("Revision exhausted")?;
    intent(&mut tickets[idx]).serial = serial;
    let mut grants = Vec::new();
    match action {
        "abort" if !waiting && !row.requeue_pending => return Ok(p),
        "cancel" if waiting => return Ok(p),
        "requeue" if !waiting && row.restartable => {
            let started = row.started_ms.ok_or("Task has not launched")?;
            let elapsed = now().saturating_sub(started) / 1000;
            let run = (u64::from(row.max_run_minutes) * 60).saturating_sub(elapsed);
            let remaining = intent(&mut tickets[idx])
                .wait_seconds
                .saturating_sub(started.saturating_sub(row.queued_ms) / 1000);
            if run == 0 || remaining == 0 {
                return Err("Restart budget exhausted".into());
            }
            p.warnings.push(format!("At preview, about {run}s run and {remaining}s wait remain. Time spent stopping also counts."));
            let mut rank = 0;
            for t in tickets
                .iter_mut()
                .filter(|t| t.row.state == State::Waiting && t.row.urgent == row.urgent)
            {
                intent(t).rank = Some(rank);
                rank += 1;
            }
            intent(&mut tickets[idx]).rank = Some(rank);
            intent(&mut tickets[idx]).stop_by = now() + 15000;
            tickets[idx].row.requeue_pending = true;
            p.position = Some(
                1 + tickets
                    .iter()
                    .filter(|t| t.row.state == State::Waiting && (t.row.urgent || !row.urgent))
                    .count(),
            );
            p.warnings.push(
                "Stops the entire process tree. Progress is lost and side effects may repeat."
                    .into(),
            );
            return Ok(p);
        }
        "auto" if !row.no_rebalance => {
            tickets[idx].row.manual_cores = None;
            return Ok(p);
        }
        "manual" | "start" => {
            if action == "manual" && value.is_none() {
                return Err("Specify a physical core count".into());
            }
            if action == "start" && !waiting {
                return Err("Task already running".into());
            }
            if row.no_rebalance && (action == "manual" || value.is_some_and(|v| v != minimum)) {
                return Err("Fixed P-core grant".into());
            }
            let n = value
                .or(row.manual_cores)
                .unwrap_or(pool.share(tickets.len()).min(maximum).max(minimum));
            if n < minimum || n > maximum || n > available || n == 0 {
                return Err(format!(
                    "Insufficient capacity within protected grants ({minimum}–{maximum} cores)"
                ));
            }
            if row.no_rebalance {
                let occupied = donors
                    .iter()
                    .filter(|&&i| tickets[i].row.no_rebalance)
                    .try_fold(0usize, |m, &i| pool.owned(&tickets[i].row).map(|b| b | m))?;
                if pool
                    .eligible(true)
                    .iter()
                    .filter(|u| u.mask & occupied == 0)
                    .count()
                    < n
                {
                    return Err("Fixed tasks occupy required P cores".into());
                }
            }
            if action == "start" || !waiting {
                let mut sizes: Vec<_> = donors
                    .iter()
                    .map(|&i| {
                        let r = &tickets[i].row;
                        (i, r.manual_cores.unwrap_or(r.physical_cores))
                    })
                    .collect();
                let mut excess = (sizes.iter().map(|(_, n)| *n).sum::<usize>() + n)
                    .saturating_sub(pool.units.len());
                while excess > 0 {
                    let (_, size) = sizes
                        .iter_mut()
                        .filter(|(i, v)| *v > floor(&tickets[*i].row))
                        .max_by_key(|(i, v)| (tickets[*i].row.manual_cores.is_none(), *v))
                        .ok_or("Protected grants prevent allocation")?;
                    *size -= 1;
                    excess -= 1;
                }
                if row.no_rebalance {
                    let p = pool.eligible(true);
                    let mut free = p.len();
                    for &(i, size) in &sizes {
                        let donor = &tickets[i].row;
                        let mask = pool.owned(donor)?;
                        let held = p.iter().filter(|u| u.mask & mask != 0).count();
                        let release = donor.physical_cores.saturating_sub(size);
                        free = free.saturating_sub(held.saturating_sub(release));
                    }
                    if free < n {
                        return Err("Pinned grants occupy required P cores".into());
                    }
                }
                for (i, size) in sizes {
                    let r = &tickets[i].row;
                    if size != r.manual_cores.unwrap_or(r.physical_cores) {
                        if r.manual_cores.is_some() {
                            p.warnings
                                .push(format!("Replace a manual grant with {size} cores"))
                        }
                        grants.push((i, size));
                    }
                }
                if tickets
                    .iter()
                    .any(|t| t.row.state == State::Waiting && t.row.id != id)
                {
                    p.warnings
                        .push("Other queued tasks may wait until grants are released".into())
                }
                let expires = now() + 30000;
                // Give every old waiter a stable rollback position before newcomers append.
                for urgent in [true, false] {
                    for (rank, t) in tickets
                        .iter_mut()
                        .filter(|t| t.row.state == State::Waiting && t.row.urgent == urgent)
                        .enumerate()
                    {
                        intent(t).rank = Some(rank as u64);
                    }
                }
                for (index, t) in tickets.iter_mut().enumerate() {
                    let manual = t.row.manual_cores;
                    let i = intent(t);
                    i.rollback = Some(Rollback {
                        donor: grants.iter().any(|(i, _)| *i == index),
                        donor_count: grants.len(),
                        expires,
                        target: id.into(),
                        cores: n,
                        manual,
                        rank: i.rank,
                    });
                }
            } else {
                p.warnings
                    .push("Admission waits for sufficient free cores".into())
            }
            grants.push((idx, n));
        }
        "next" | "move" | "urgent" | "normal" if waiting => {}
        _ => return Err("Action unavailable for this task or state".into()),
    }
    for (i, n) in grants {
        let r = &mut tickets[i].row;
        // Fixed Start pins the reviewed demand only through admission.
        // Later arrivals can change the fair share while donors shrink.
        if !r.no_rebalance || (i == idx && action == "start") {
            r.manual_cores = Some(n)
        }
        p.changes.push(GrantChange {
            id: r.id.clone(),
            cores: n,
        });
    }
    if waiting && action != "manual" {
        let urgent = match action {
            "urgent" => true,
            "normal" => false,
            _ => row.urgent,
        };
        let mut band: Vec<_> = tickets
            .iter()
            .enumerate()
            .filter(|(i, t)| *i != idx && t.row.state == State::Waiting && t.row.urgent == urgent)
            .map(|(i, _)| i)
            .collect();
        let offset = if urgent {
            0
        } else {
            tickets
                .iter()
                .filter(|t| t.row.state == State::Waiting && t.row.id != id && t.row.urgent)
                .count()
        };
        let pos = match action {
            "urgent" | "normal" => offset + band.len() + 1,
            "move" => value.ok_or("Position required")?,
            _ => 1,
        };
        if pos <= offset || pos > offset + band.len() + 1 {
            return Err("Position outside urgency band".into());
        }
        tickets[idx].row.urgent = urgent;
        band.insert(pos - offset - 1, idx);
        for (rank, i) in band.into_iter().enumerate() {
            intent(&mut tickets[i]).rank = Some(rank as u64)
        }
        p.position = Some(pos);
    }
    Ok(p)
}

pub fn schedule(
    id: &str,
    action: &str,
    value: Option<usize>,
    expected: Option<&str>,
) -> Result<SchedulePreview, String> {
    let q = Queue::locate()?;
    if q.legacy.is_some() {
        return Err("Disable legacy sharing first".into());
    }
    let deadline = Instant::now() + Duration::from_secs(5);
    let lock = q.lock(deadline)?;
    let mut state = q.live()?;
    let rows = &mut state.entries;
    reconcile(rows);
    let pool = crate::topology::detect_with(&policy()?)?;
    if q.recovering()? || !q.waiters_present(rows)? {
        return Err("Queue recovering".into());
    }
    let mut hash = Sha256::new();
    hash.update(format!(
        "{:?}",
        (
            &q.id,
            id,
            action,
            value,
            pool.identity(),
            pool.max,
            pool.lone
        )
    ));
    let mut occupied = 0;
    for t in rows.iter() {
        let r = &t.row;
        if r.scheduler_version != 1
            || r.topology != pool.identity()
            || process::alive(r.pid, t.birth) != Some(true)
        {
            return Err("Incompatible owner or topology".into());
        }
        if q.action(&r.id)?.is_some() {
            return Err("Control pending".into());
        }
        if r.state == State::Running {
            occupied |= pool.owned(r)?;
        }
        hash.update(format!(
            "{:?}",
            (
                &r.id,
                r.state,
                r.urgent,
                &r.cpus,
                r.threads,
                r.min_cores,
                r.manual_cores,
                r.restartable,
                r.requeue_pending,
                &t.scheduling
            )
        ));
    }
    if q.claim(pool.all() & !occupied)?.is_none() {
        return Err("CPU cleanup pending".into());
    }
    let rev = format!("{:x}", hash.finalize());
    if expected.is_some_and(|s| s != rev) {
        return Err("Queue changed. Preview again.".into());
    }
    let p = plan(rows, &pool, id, action, value, rev)?;
    if expected.is_some() {
        if matches!(action, "abort" | "cancel") {
            let control = if action == "abort" {
                Control::Abort
            } else {
                Control::Cancel
            };
            let ack =
                mark(&q, rows, Target::Ticket(id), control, deadline).map_err(|e| e.to_string())?;
            drop(lock);
            while !ack.poll(control).map_err(|e| e.to_string())? {
                if Instant::now() >= deadline {
                    return Err("Control requested, outcome unconfirmed".into());
                }
                thread::sleep(Duration::from_millis(100));
            }
        } else if action != "range" {
            q.save(&mut state)?;
        }
    }
    Ok(p)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn studio() -> (Pool, Vec<Ticket>) {
        let mut pool = Pool::from_cores(
            (0..22)
                .map(|i| crate::topology::Core {
                    mask: 1usize << i,
                    class: 1,
                })
                .collect(),
            usize::MAX,
        )
        .unwrap();
        pool.max = 12;
        let mut tickets = vec![];
        for i in 0..4 {
            let mut row: Entry = serde_json::from_value(serde_json::json!({
 "id":format!("job{i}"),"pid":i+1,"kind":"test","state":"waiting","cwd":"c:/",
 "maxRunMinutes":30,"queuedMs":1,"startedMs":null,"cpus":[],"threads":0,
 "priority":"Idle","urgent":false,"noRebalance":i==2}))
            .unwrap();
            if i < 2 {
                row.state = State::Running;
                row.min_cores = 8;
                row.threads = 22;
                row.manual_cores = Some(10);
                row.physical_cores = 10;
                row.cpus = cpus(
                    pool.units[i * 10..i * 10 + 10]
                        .iter()
                        .fold(0, |mask, u| mask | u.mask),
                );
            }
            tickets.push(Ticket {
                row,
                birth: 1,
                seen_ms: 1,
                action: None,
                queued_ticks: i as u64 + 1,
                scheduling: None,
            });
        }
        (pool, tickets)
    }
    #[test]
    fn protected_minimum_and_exact_manual_split() {
        let (pool, mut rows) = studio();
        assert!(plan(&mut rows, &pool, "job2", "start", None, String::new()).is_err());
        let p = plan(&mut rows, &pool, "job0", "manual", Some(12), String::new()).unwrap();
        assert_eq!((p.minimum, p.maximum), (8, 12));
        assert_eq!(rows[1].row.manual_cores, Some(8));
        assert_eq!(rows[0].row.manual_cores, Some(12));
        assert_eq!(p.changes.len(), 2);
        for t in &mut rows {
            intent(t).rollback.as_mut().unwrap().expires = 0
        }
        reconcile(&mut rows);
        assert!(rows[..2].iter().all(|t| t.row.manual_cores == Some(10)));
    }
    #[test]
    fn promote_only_after_both_verified_releases() {
        let (pool, mut rows) = studio();
        let p = plan(&mut rows, &pool, "job3", "start", Some(4), String::new()).unwrap();
        order(&mut rows);
        assert_eq!(p.changes.len(), 3);
        assert_eq!(rows[2].row.id, "job3");
        for i in 0..2 {
            let entries: Vec<_> = rows.iter().map(|t| &t.row).collect();
            assert!(matches!(
                reducer::admit(&pool, &entries, entries[2], 0, false).unwrap(),
                Admission::Wait(_)
            ));
            let bits = reducer::resize(&pool, &entries, entries[i], 0, false)
                .unwrap()
                .unwrap()
                .bits();
            assert_eq!(pool.count(bits), 8);
            rows[i].row.cpus = cpus(bits);
            rows[i].row.physical_cores = 8;
        }
        let e: Vec<_> = rows.iter().map(|t| &t.row).collect();
        let Admission::Start { bits, .. } = reducer::admit(&pool, &e, e[2], 0, false).unwrap()
        else {
            panic!()
        };
        assert_eq!(pool.count(bits), 4);
        assert_eq!(
            bits & (pool.owned(e[0]).unwrap() | pool.owned(e[1]).unwrap()),
            0
        );
    }
    #[test]
    fn start_needs_launch_ack_and_compensates_on_disappearance() {
        let (pool, mut rows) = studio();
        plan(&mut rows, &pool, "job3", "start", Some(4), String::new()).unwrap();
        rows[0].row.physical_cores = 8;
        rows[1].row.physical_cores = 8;
        rows[3].row.state = State::Running;
        rows[3].row.physical_cores = 4;
        rows[3].row.wait_reason = Some("starting".into());
        reconcile(&mut rows);
        assert!(start_revision(&rows, "job3").is_some());
        rows.retain(|t| t.row.id != "job3");
        reconcile(&mut rows);
        assert!(rows[..2].iter().all(|t| t.row.manual_cores == Some(10)));
    }

    #[test]
    fn donor_loss_restores_queue_ahead_of_new_arrivals() {
        let (pool, mut rows) = studio();
        plan(&mut rows, &pool, "job3", "start", Some(4), String::new()).unwrap();
        order(&mut rows);
        let mut new = studio().1.pop().unwrap();
        new.row.id = "late".into();
        new.queued_ticks = 1;
        append(&rows, &mut new);
        rows.push(new);
        rows.remove(0);
        reconcile(&mut rows);
        assert_eq!(rows[0].row.manual_cores, Some(10));
        assert_eq!(rows[1].row.id, "job2");
        assert_eq!(rows[2].row.id, "job3");
        assert_eq!(rows[3].row.id, "late");
    }

    #[test]
    fn fixed_start_preserves_reviewed_grant_after_arrival() {
        let pool = Pool::from_cores(
            (0..10)
                .map(|i| crate::topology::Core {
                    mask: 1usize << i,
                    class: 1,
                })
                .collect(),
            usize::MAX,
        )
        .unwrap();
        let mut rows = studio().1.split_off(2);
        let preview = plan(&mut rows, &pool, "job2", "start", None, String::new()).unwrap();
        assert_eq!(preview.changes[0].cores, 4);
        let mut new = studio().1.pop().unwrap();
        new.row.id = "late".into();
        append(&rows, &mut new);
        rows.push(new);
        order(&mut rows);
        assert_eq!(pool.share(rows.len()), 2);
        let e: Vec<_> = rows.iter().map(|t| &t.row).collect();
        let Admission::Start { bits, demand, .. } =
            reducer::admit(&pool, &e, e[0], 0, false).unwrap()
        else {
            panic!()
        };
        assert_eq!((pool.count(bits), demand), (4, 4));
        let blocked = pool.units[..5].iter().fold(0, |bits, u| bits | u.mask);
        assert!(matches!(
            reducer::admit(&pool, &e, e[0], blocked, false).unwrap(),
            Admission::Wait("pcores")
        ));
    }
    #[test]
    fn fixed_start_refuses_pinned_performance_cores() {
        let pool = Pool::from_cores(
            (0..12)
                .map(|i| crate::topology::Core {
                    mask: 1usize << i,
                    class: if i < 6 { 2 } else { 1 },
                })
                .collect(),
            usize::MAX,
        )
        .unwrap();
        let mut rows = studio().1;
        rows.remove(1);
        rows.pop();
        rows[0].row.cpus = cpus(pool.eligible(true).iter().fold(0, |bits, c| bits | c.mask));
        rows[0].row.physical_cores = 4;
        rows[0].row.min_cores = 1;
        rows[0].row.threads = 4;
        rows[0].row.manual_cores = Some(4);
        assert!(plan(&mut rows, &pool, "job2", "start", None, String::new())
            .unwrap_err()
            .contains("Pinned"));
    }

    #[test]
    fn reserved_position_survives_arrivals() {
        let (pool, mut rows) = studio();
        rows[0].row.restartable = true;
        rows[0].row.started_ms = Some(now());
        rows[0].row.queued_ms = now();
        rows[0].row.urgent = true;
        rows[2].row.urgent = true;
        record_wait(&mut rows, "job0", 300);
        let preview = plan(&mut rows, &pool, "job0", "requeue", None, String::new()).unwrap();
        assert_eq!(preview.position, Some(2));
        let rank = intent(&mut rows[0]).rank.unwrap();
        for id in ["arrival", "successor"] {
            let mut t = studio().1.pop().unwrap();
            t.row.id = id.into();
            t.row.urgent = true;
            append(&rows, &mut t);
            rows.push(t);
        }
        rows.remove(0);
        insert_successor(&mut rows, "successor", rank, true);
        assert_eq!(rows[2].row.id, "successor");
        assert_eq!(rows[3].row.id, "arrival");
    }

    #[test]
    fn ordering_preserves_urgency_and_timestamps() {
        let (pool, mut rows) = studio();
        rows[2].row.urgent = true;
        assert!(plan(&mut rows, &pool, "job3", "next", None, String::new()).is_err());
        plan(&mut rows, &pool, "job2", "normal", None, String::new()).unwrap();
        order(&mut rows);
        assert_eq!(rows[2].row.id, "job3");
        assert_eq!(rows[2].queued_ticks, 4);
    }
}
