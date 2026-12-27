//! Deterministic scheduling. Only the owner applies its own transition.
#[cfg(test)]
use crate::topology::cpus;
use crate::{
    topology::{mask, Pool},
    Entry, State,
};

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Admission {
    Wait(&'static str),
    Start {
        bits: usize,
        demand: usize,
        threads: usize,
    },
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Change {
    Shrink(usize),
    Grow(usize),
    Promote(usize),
}
impl Change {
    pub fn bits(self) -> usize {
        match self {
            Self::Shrink(m) | Self::Grow(m) | Self::Promote(m) => m,
        }
    }
}

fn occupied(pool: &Pool, entries: &[&Entry]) -> Result<usize, String> {
    let mut used = 0;
    for entry in entries.iter().filter(|e| e.state == State::Running) {
        let owned = pool.owned(entry)?;
        if used & owned != 0 {
            return Err("overlapping active grants".into());
        }
        used |= owned;
    }
    Ok(used)
}
fn target(entry: &Entry, share: usize) -> usize {
    entry
        .manual_cores
        .unwrap_or(share.max(entry.threads.div_ceil(4)).max(entry.min_cores))
}

// Hold space for pinned growth and the head's explicit minimum. Distribute
// remaining capacity across automatic jobs without raising a small donor.
fn allocation(pool: &Pool, entries: &[&Entry], row: &Entry) -> usize {
    if let Some(n) = row.manual_cores {
        return n;
    }
    let head = entries.iter().find(|e| e.state == State::Waiting);
    let active = entries.iter().filter(|e| e.state == State::Running);
    let mut desired = target(row, pool.share(entries.len()));
    if head.is_none() {
        desired = desired.max(row.demand)
    }
    if !entries
        .iter()
        .any(|e| e.manual_cores.is_some() || e.min_cores > 0)
    {
        return desired;
    }
    let mut left = pool
        .units
        .len()
        .saturating_sub(head.map_or(0, |h| h.manual_cores.unwrap_or(h.min_cores)));
    let mut auto = Vec::new();
    for e in active {
        if e.no_rebalance {
            left = left.saturating_sub(e.physical_cores)
        } else if let Some(n) = e.manual_cores {
            left = left.saturating_sub(n)
        } else {
            let floor = e
                .min_cores
                .max(1)
                .max(e.threads.div_ceil(4).min(e.physical_cores));
            left = left.saturating_sub(floor);
            auto.push((e.id.as_str(), floor));
        }
    }
    let floor = auto
        .iter()
        .find(|(id, _)| *id == row.id)
        .map_or(1, |(_, n)| *n);
    desired.min(
        floor
            + left / auto.len().max(1)
            + usize::from(
                auto.iter()
                    .take(left % auto.len().max(1))
                    .any(|(id, _)| *id == row.id),
            ),
    )
}

pub(crate) fn admit(
    pool: &Pool,
    entries: &[&Entry],
    row: &Entry,
    excluded: usize,
    recovering: bool,
) -> Result<Admission, String> {
    if recovering {
        return Ok(Admission::Wait("recovery"));
    }
    let head = entries.iter().find(|e| e.state == State::Waiting);
    if !head.is_some_and(|e| e.id == row.id) {
        return Ok(Admission::Wait("queue"));
    }
    let used = occupied(pool, entries)? | excluded;
    let share = pool.share(entries.len());
    let eligible = pool.eligible(row.no_rebalance);
    let demand = target(row, share).min(eligible.len());
    let reserved: usize = entries
        .iter()
        .filter(|e| e.state == State::Running)
        .map(|e| {
            e.manual_cores
                .unwrap_or_default()
                .saturating_sub(e.physical_cores)
        })
        .sum();
    let free = pool
        .units
        .iter()
        .filter(|u| u.mask & used == 0)
        .count()
        .saturating_sub(reserved);
    let bits = eligible
        .iter()
        .filter(|u| u.mask & used == 0)
        .take(demand.min(free))
        .fold(0, |m, u| m | u.mask);
    let count = pool.count(bits);
    if count == 0
        || count < row.manual_cores.unwrap_or(row.min_cores)
        || (count < demand
            && (row.no_rebalance
                || entries.iter().any(|e| {
                    e.state == State::Running
                        && !e.no_rebalance
                        && pool.count(mask(&e.cpus).unwrap_or_default())
                            > allocation(pool, entries, e)
                })))
    {
        return Ok(Admission::Wait(if row.no_rebalance {
            "pcores"
        } else {
            "cores"
        }));
    }
    let threads = pool
        .logical_threads(bits, row.no_rebalance)
        .max(bits.count_ones() as usize + demand - count);
    Ok(Admission::Start {
        bits,
        demand,
        threads,
    })
}

pub(crate) fn resize(
    pool: &Pool,
    entries: &[&Entry],
    row: &Entry,
    excluded: usize,
    recovering: bool,
) -> Result<Option<Change>, String> {
    if row.no_rebalance {
        return Ok(None);
    }
    let used = occupied(pool, entries)? | excluded;
    let old = pool.owned(row)?;
    let count = pool.count(old);
    let goal = allocation(pool, entries, row);
    let p = pool.eligible(true);
    let e = &pool.units[p.len()..];
    let head = entries.iter().find(|e| e.state == State::Waiting);
    let controlled = entries
        .iter()
        .any(|e| e.manual_cores.is_some() || e.min_cores > 0);
    if (count > goal && (controlled || head.is_some()))
        || (head.is_some() && row.manual_cores.is_none())
    {
        let release = count.saturating_sub(goal);
        if release == 0 {
            return Ok(None);
        }
        let (first, next) = if head.is_some_and(|h| h.no_rebalance) {
            (p, e)
        } else {
            (e, p)
        };
        let remove = first
            .iter()
            .rev()
            .chain(next.iter().rev())
            .filter(|u| u.mask & old != 0)
            .take(release)
            .fold(0, |m, u| m | u.mask);
        return Ok(Some(Change::Shrink(old & !remove)));
    }
    if recovering {
        return Ok(None);
    }
    let wanted = goal.saturating_sub(count);
    let add = pool
        .units
        .iter()
        .filter(|u| u.mask & used == 0)
        .take(wanted)
        .fold(0, |m, u| m | u.mask);
    if add != 0 {
        return Ok(Some(Change::Grow(old | add)));
    }
    if head.is_some() {
        return Ok(None);
    }
    let mut movers: Vec<_> = entries.iter().filter(|r| !r.no_rebalance).collect();
    movers.sort_by_key(|r| (r.started_ms, r.pid));
    let mut free = p.iter().filter(|u| u.mask & used == 0);
    for mover in movers {
        let current = pool.owned(mover)?;
        let mut swap = 0;
        for lose in e.iter().rev().filter(|u| u.mask & current != 0) {
            let Some(gain) = free.next() else {
                break;
            };
            swap |= lose.mask | gain.mask;
        }
        if mover.id == row.id {
            return Ok((swap != 0).then_some(Change::Promote(old ^ swap)));
        }
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::topology::Core;
    fn pool() -> Pool {
        let mut units: Vec<_> = (0..8)
            .map(|i| Core {
                mask: 3 << (i * 2),
                class: 2,
            })
            .collect();
        units.extend((16..32).map(|i| Core {
            mask: 1usize << i,
            class: 0,
        }));
        Pool::from_cores(units, usize::MAX).unwrap()
    }
    fn row(n: u32, bits: usize) -> Entry {
        let mut entry: Entry = serde_json::from_value(serde_json::json!({
            "id":format!("{n}-1"),"pid":n,"kind":"test","state":"waiting","cwd":"c:/",
            "maxRunMinutes":1,"queuedMs":1,"startedMs":null,"cpus":[],"threads":0,
            "priority":"Idle","urgent":false,"noRebalance":false
        }))
        .unwrap();
        if bits != 0 {
            entry.cpus = cpus(bits);
            entry.state = State::Running;
            entry.started_ms = Some(n.into());
            entry.threads = 22;
            entry.demand = 8;
        }
        entry
    }
    #[test]
    fn fixed_blocks_until_full_and_drops_fast_cores_first() {
        let p = pool();
        let mut a = row(1, 0x0ffcfff0);
        a.demand = 16;
        let mut b = row(2, 0);
        b.no_rebalance = true;
        let c = row(3, 0);
        let list = [&a, &b, &c];
        assert_eq!(
            admit(&p, &list, &b, 0, false).unwrap(),
            Admission::Wait("pcores")
        );
        assert_eq!(
            admit(&p, &list, &c, 0, false).unwrap(),
            Admission::Wait("queue")
        );
        assert_eq!(
            resize(&p, &list, &a, 0, false).unwrap(),
            Some(Change::Shrink(0x00fc0000))
        );
        a.cpus = cpus(0x00fc0000);
        assert_eq!(
            admit(&p, &[&a, &b, &c], &b, 0, false).unwrap(),
            Admission::Start {
                bits: 0xfff0,
                demand: 6,
                threads: 12
            }
        );
    }
    #[test]
    fn fixed_grants_do_not_move_normal_short_starts_remember_demand() {
        let p = pool();
        let mut a = row(1, 0x0ffcfff0);
        let b = row(2, 0);
        assert_eq!(
            admit(&p, &[&a, &b], &b, 0, false).unwrap(),
            Admission::Wait("cores")
        );
        assert_eq!(
            resize(&p, &[&a, &b], &a, 0, false).unwrap(),
            Some(Change::Shrink(0xcfff0))
        );
        a.cpus = cpus(0xfff0);
        a.no_rebalance = true;
        assert_eq!(resize(&p, &[&a, &b], &a, 0, false).unwrap(), None);
        assert_eq!(
            admit(&p, &[&a, &b], &b, 0x7ffc0000, false).unwrap(),
            Admission::Start {
                bits: 0x80000000,
                demand: 8,
                threads: 22
            }
        );
        assert_eq!(
            admit(&p, &[&a, &b], &b, 0, true).unwrap(),
            Admission::Wait("recovery")
        );
    }
    #[test]
    fn lone_grows_and_oldest_promotes_first() {
        let p = pool();
        let mut a = row(2, 0x03fc0000);
        let b = row(1, 0xfc000000 | 0xf000);
        assert!(
            matches!(resize(&p,&[&a],&a,0,false).unwrap(),Some(Change::Grow(bits)) if p.count(bits)==16)
        );
        assert_eq!(resize(&p, &[&a, &b], &a, 0, false).unwrap(), None);
        assert_eq!(
            resize(&p, &[&a, &b], &b, 0, false).unwrap(),
            Some(Change::Promote(0x0c00fff0))
        );
        a.started_ms = Some(0);
        assert_eq!(
            resize(&p, &[&a, &b], &a, 0, false).unwrap(),
            Some(Change::Promote(0x003c0ff0))
        );
        assert_eq!(resize(&p, &[&a, &b], &a, 0, true).unwrap(), None);
    }
}
