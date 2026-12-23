//! Whole physical units only. A partial SMT pair inherited from a parent
//! cannot be granted as a complete core.
use crate::{Entry, Policy, PoolReport};
use sha2::{Digest, Sha256};
use std::io;
use windows_sys::Win32::{
    Foundation::ERROR_INSUFFICIENT_BUFFER,
    System::{
        SystemInformation::*,
        Threading::{
            GetActiveProcessorGroupCount, GetCurrentProcess, GetCurrentThread,
            GetProcessDefaultCpuSets, GetThreadGroupAffinity,
        },
    },
};

#[derive(Debug, Copy, Clone, PartialEq, Eq)]
pub(crate) struct Core {
    pub mask: usize,
    pub class: u8,
}

#[derive(Debug)]
pub(crate) struct Pool {
    pub units: Vec<Core>,
    pub reserved: Vec<u8>,
    pub max: usize,
    pub lone: usize,
    p_count: usize,
    pub fingerprint: String,
    pub excluded: Vec<u8>,
    groups: u16,
    reference: bool,
}

pub(crate) fn cpus(mask: usize) -> Vec<u8> {
    (0..usize::BITS as u8)
        .filter(|b| mask & (1usize << b) != 0)
        .collect()
}

pub(crate) fn mask(bits: &[u8]) -> Result<usize, String> {
    bits.iter().try_fold(0usize, |acc, &b| {
        let bit = 1usize.checked_shl(b.into()).ok_or("invalid CPU index")?;
        if acc & bit != 0 {
            return Err("duplicate CPU".into());
        }
        Ok(acc | bit)
    })
}

fn parse(bytes: &[u8]) -> Result<Vec<Core>, String> {
    let mut records = bytes;
    let mut result = Vec::new();
    let mut seen = std::collections::BTreeMap::new();
    while !records.is_empty() {
        let bad = "invalid processor record";
        if records.len() < 8 {
            return Err(bad.into());
        }
        let relation = i32::from_ne_bytes(records[..4].try_into().unwrap());
        let size = u32::from_ne_bytes(records[4..8].try_into().unwrap()) as usize;
        if relation != RelationProcessorCore
            || size < 8 + size_of::<PROCESSOR_RELATIONSHIP>()
            || size > records.len()
        {
            return Err(bad.into());
        }
        // SAFETY: the header above validates type and record bounds. The
        // relationship contains only integers. The variable-sized series
        // may not be aligned like an array of the largest union member.
        let core = unsafe {
            records[8..]
                .as_ptr()
                .cast::<PROCESSOR_RELATIONSHIP>()
                .read_unaligned()
        };
        let group = core.GroupMask[0];
        let covered = seen.entry(group.Group).or_insert(0usize);
        if core.GroupCount != 1 || group.Mask == 0 || *covered & group.Mask != 0 {
            return Err("unsupported or overlapping CPU groups".into());
        }
        *covered |= group.Mask;
        if group.Group == 0 {
            result.push(Core {
                mask: group.Mask,
                class: core.EfficiencyClass,
            });
        }
        records = &records[size..];
    }
    Ok(result)
}

fn available_sets() -> Result<usize, String> {
    let mut length = 0;
    let current = unsafe { GetCurrentProcess() };
    let mut defaults = [0u32; 4096];
    let mut count = 0;
    if unsafe {
        GetProcessDefaultCpuSets(
            current,
            defaults.as_mut_ptr(),
            defaults.len() as u32,
            &mut count,
        )
    } == 0
        || count as usize > defaults.len()
    {
        return Err("cannot verify inherited CPU sets".into());
    }
    let defaults = &defaults[..count as usize];
    for _ in 0..4 {
        if length > 4 * 1024 * 1024 {
            return Err("CPU set table too large".into());
        }
        let mut buf = vec![0u64; (length as usize).div_ceil(8)];
        let data = if length == 0 {
            std::ptr::null_mut()
        } else {
            buf.as_mut_ptr().cast()
        };
        // SAFETY: size query followed by a bounded, aligned output buffer.
        if unsafe { GetSystemCpuSetInformation(data, length, &mut length, current, 0) } == 0 {
            if io::Error::last_os_error().raw_os_error() == Some(ERROR_INSUFFICIENT_BUFFER as i32) {
                continue;
            }
            return Err("cannot read CPU allocation constraints".into());
        }
        if length == 0 || length as usize > buf.len() * 8 {
            return Err("invalid CPU set table".into());
        }
        let mut bytes =
            unsafe { std::slice::from_raw_parts(buf.as_ptr().cast::<u8>(), length as usize) };
        let (mut allowed, mut known) = (0, 0);
        while !bytes.is_empty() {
            let bad = "invalid CPU set record";
            if bytes.len() < 8 {
                return Err(bad.into());
            }
            let size = u32::from_ne_bytes(bytes[..4].try_into().unwrap()) as usize;
            if size < 8 || size > bytes.len() {
                return Err(bad.into());
            }
            if i32::from_ne_bytes(bytes[4..8].try_into().unwrap()) == CpuSetInformation {
                if size < size_of::<SYSTEM_CPU_SET_INFORMATION>() {
                    return Err(bad.into());
                }
                // SAFETY: type and size validated above. The union contains only integers.
                let set = unsafe {
                    bytes
                        .as_ptr()
                        .cast::<SYSTEM_CPU_SET_INFORMATION>()
                        .read_unaligned()
                        .Anonymous
                        .CpuSet
                };
                if set.Group == 0 {
                    let bit = 1usize
                        .checked_shl(set.LogicalProcessorIndex.into())
                        .ok_or(bad)?;
                    if known & bit != 0 {
                        return Err(bad.into());
                    }
                    known |= bit;
                    let flags = unsafe { set.Anonymous1.AllFlags } as u32;
                    if (defaults.is_empty() || defaults.contains(&set.Id)) && usable(flags) {
                        allowed |= bit;
                    }
                }
            }
            bytes = &bytes[size..];
        }
        return Ok(allowed);
    }
    Err("CPU allocation changed during detection".into())
}
fn usable(flags: u32) -> bool {
    flags & SYSTEM_CPU_SET_INFORMATION_ALLOCATED == 0
        || flags & SYSTEM_CPU_SET_INFORMATION_ALLOCATED_TO_TARGET_PROCESS != 0
}

pub(crate) fn detect() -> Result<Pool, String> {
    detect_with(&crate::policy()?)
}
pub(crate) fn detect_with(settings: &Policy) -> Result<Pool, String> {
    let groups = unsafe { GetActiveProcessorGroupCount() };
    if usize::BITS != 64 || groups == 0 {
        return Err("Windows x64 CPU topology required".into());
    }
    let mut thread: GROUP_AFFINITY = unsafe { std::mem::zeroed() };
    if unsafe { GetThreadGroupAffinity(GetCurrentThread(), &mut thread) } == 0 || thread.Group != 0
    {
        return Err("cannot verify inherited affinity for processor group 0".into());
    }
    let allowed = crate::process::affinity(unsafe { GetCurrentProcess() })? & available_sets()?;
    let mut size = 0;
    for _ in 0..4 {
        if size > 1024 * 1024 {
            return Err("CPU topology is too large".into());
        }
        let mut data = vec![0usize; (size as usize).div_ceil(size_of::<usize>())];
        let ptr = if size == 0 {
            std::ptr::null_mut()
        } else {
            data.as_mut_ptr().cast()
        };
        // SAFETY: Windows first reports the required byte length. Subsequent
        // calls receive an aligned buffer of at least that many bytes.
        if unsafe { GetLogicalProcessorInformationEx(RelationProcessorCore, ptr, &mut size) } != 0 {
            if size as usize > std::mem::size_of_val(data.as_slice()) {
                return Err("invalid CPU topology size".into());
            }
            let records =
                unsafe { std::slice::from_raw_parts(data.as_ptr().cast::<u8>(), size as usize) };
            return Pool::build(parse(records)?, allowed, groups, settings);
        }
        let err = io::Error::last_os_error();
        if err.raw_os_error() != Some(ERROR_INSUFFICIENT_BUFFER as i32) {
            return Err(err.to_string());
        }
    }
    Err("CPU topology changed during detection".into())
}

impl Pool {
    #[cfg(test)]
    pub fn from_cores(cores: Vec<Core>, allowed: usize) -> Result<Self, String> {
        Self::build(cores, allowed, 1, &Policy::default())
    }
    fn build(
        mut cores: Vec<Core>,
        allowed: usize,
        groups: u16,
        settings: &Policy,
    ) -> Result<Self, String> {
        if settings.version != 1 {
            return Err("unsupported task policy version".into());
        }
        let all = cores.iter().fold(0, |m, c| m | c.mask);
        let top = cores
            .iter()
            .map(|u| u.class)
            .max()
            .ok_or("no processor cores")?;
        cores.retain(|u| u.mask & allowed == u.mask);
        if cores.is_empty() {
            return Err("no complete CPU core within inherited affinity".into());
        }
        cores.sort_by_key(|u| (std::cmp::Reverse(u.class), u.mask.trailing_zeros()));
        let p_count = cores.iter().take_while(|u| u.class == top).count();
        let e_count = cores.len() - p_count;
        let reserve_p = p_count.saturating_sub(1).min(2);
        let reserve_e = if p_count > 0 && e_count == 1 {
            1
        } else {
            e_count.saturating_sub(1).min(2)
        };
        let available = cores.iter().fold(0, |m, c| m | c.mask);
        let reference = groups == 1
            && cores.len() == 24
            && p_count == 8
            && cores
                .iter()
                .enumerate()
                .all(|(i, c)| c.mask == if i < 8 { 3 << (2 * i) } else { 1 << (8 + i) });
        let fingerprint = format!(
            "{:x}",
            Sha256::digest(format!("group0:{groups}:{cores:?}:{all}:{top}").as_bytes())
        );
        if !settings.fingerprint.is_empty() && settings.fingerprint != fingerprint {
            return Err("CPU topology changed. Reset task reservations.".into());
        }
        let custom = settings.reserved_cpus.as_deref().map(mask).transpose()?;
        if custom.is_some_and(|bits| bits & !available != 0) {
            return Err("unknown or unavailable reserved CPU. Reset task reservations.".into());
        }
        let mut reserved = 0;
        let mut units = Vec::new();
        for (i, u) in cores.into_iter().enumerate() {
            if custom.map_or(
                i < reserve_p || (p_count..p_count + reserve_e).contains(&i),
                |m| m & u.mask != 0,
            ) {
                reserved |= u.mask;
            } else {
                units.push(u);
            }
        }
        if units.is_empty() {
            return Err("task reservation would leave no cores".into());
        }
        let p_count = units.iter().take_while(|u| u.class == top).count();
        #[cfg(debug_assertions)]
        let p_count = if std::env::var_os("SWARMTERM_TASK_TEST_DIR").is_some()
            && std::env::var_os("SWARMTERM_TASK_TEST_SINGLE_CORE").is_some()
        {
            units.truncate(1);
            p_count.min(1)
        } else {
            p_count
        };
        let max = settings.max_share.unwrap_or((2 * units.len()).div_ceil(5));
        let lone = settings
            .lone_share
            .unwrap_or((4 * units.len() / 5).max(max));
        if max == 0 || max > lone || lone > units.len() {
            return Err("expected 1 <= maxShare <= loneShare <= pool size".into());
        }
        Ok(Self {
            fingerprint,
            groups,
            reference,
            excluded: cpus(all & !available),
            units,
            reserved: cpus(reserved),
            max,
            lone,
            p_count,
        })
    }

    pub fn count(&self, mask: usize) -> usize {
        self.units.iter().filter(|u| u.mask & mask != 0).count()
    }
    pub fn identity(&self) -> String {
        format!(
            "{:x}",
            Sha256::digest(format!(
                "{}:{}:{}:{}",
                self.fingerprint,
                self.all(),
                self.max,
                self.lone
            ))
        )
    }
    pub fn report(&self, entries: &[Entry], excluded: usize, recovering: bool) -> PoolReport {
        let allocated = entries
            .iter()
            .fold(excluded, |m, e| m | mask(&e.cpus).unwrap_or_default());
        let ram = memory();
        PoolReport {
            total: self.units.len(),
            free: self.units.len() - self.count(allocated),
            share: self.share(entries.len()),
            max_share: self.max,
            lone_share: self.lone,
            reserved_cpus: self.reserved.clone(),
            excluded_cpus: self.excluded.clone(),
            excluded_groups: (1..self.groups).collect(),
            units: self.units.iter().map(|u| cpus(u.mask)).collect(),
            p_cores: self.p_count,
            fingerprint: self.fingerprint.clone(),
            available_bytes: ram.map(|m| m.1),
            total_bytes: ram.map(|m| m.0),
            recovering,
        }
    }

    pub fn all(&self) -> usize {
        self.units.iter().fold(0, |m, u| m | u.mask)
    }

    pub fn share(&self, n: usize) -> usize {
        if n <= 1 {
            self.lone
        } else {
            (self.units.len() / n).clamp(1, self.max)
        }
    }

    pub fn eligible(&self, fixed: bool) -> &[Core] {
        if fixed {
            &self.units[..self.p_count]
        } else {
            &self.units
        }
    }

    pub fn logical_threads(&self, granted: usize, fixed: bool) -> usize {
        if fixed {
            granted.count_ones() as usize
        } else {
            self.units
                .iter()
                .take(self.lone)
                .map(|u| u.mask.count_ones() as usize)
                .sum()
        }
    }

    pub fn owned(&self, entry: &Entry) -> Result<usize, String> {
        let bits = mask(&entry.cpus)?;
        if bits == 0
            || bits & !self.all() != 0
            || self
                .units
                .iter()
                .any(|u| u.mask & bits != 0 && u.mask & bits != u.mask)
        {
            return Err("active grant conflicts with detected CPU topology".into());
        }
        Ok(bits)
    }
}

pub(crate) fn reference_layout() -> bool {
    detect().is_ok_and(|p| {
        p.reference
            && p.max == 8
            && p.lone == 16
            && p.reserved == [0, 1, 2, 3, 16, 17]
            && p.units.len() == 20
    })
}
pub(crate) fn memory() -> Option<(u64, u64)> {
    let mut status: MEMORYSTATUSEX = unsafe { std::mem::zeroed() };
    status.dwLength = std::mem::size_of_val(&status) as u32;
    (unsafe { GlobalMemoryStatusEx(&mut status) } != 0)
        .then_some((status.ullTotalPhys, status.ullAvailPhys))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn hybrid_reference_and_caps() {
        let mut cores = Vec::new();
        for i in 0..8 {
            cores.push(Core {
                mask: 3 << (i * 2),
                class: 1,
            })
        }
        for i in 16..32 {
            cores.push(Core {
                mask: 1 << i,
                class: 0,
            })
        }
        cores.reverse();
        let pool = Pool::from_cores(cores, usize::MAX).unwrap();
        assert_eq!(pool.reserved, [0, 1, 2, 3, 16, 17]);
        assert_eq!(pool.units.len(), 20);
        assert_eq!(
            (pool.share(1), pool.share(2), pool.share(3), pool.share(40)),
            (16, 8, 6, 1)
        );
        assert_eq!(pool.logical_threads(0, false), 22);
        let fixed = pool.eligible(true).iter().fold(0, |m, u| m | u.mask);
        assert_eq!(fixed, 0xfff0);
        assert_eq!(pool.logical_threads(fixed, true), 12);
    }

    #[test]
    fn explicit_reservations_caps_and_allocations() {
        let cores = vec![
            Core { mask: 5, class: 2 },
            Core { mask: 2, class: 0 },
            Core { mask: 8, class: 0 },
        ];
        let mut policy = Policy {
            reserved_cpus: Some(vec![2]),
            ..Policy::default()
        };
        let p = Pool::build(cores.clone(), 15, 3, &policy).unwrap();
        assert_eq!(p.p_count, 0);
        assert_eq!(p.reserved, [0, 2]);
        assert_eq!(p.report(&[], 0, false).excluded_groups, [1, 2]);
        assert!(usable(SYSTEM_CPU_SET_INFORMATION_PARKED));
        assert!(!usable(SYSTEM_CPU_SET_INFORMATION_ALLOCATED));
        assert!(usable(6));
        policy.fingerprint = p.fingerprint;
        assert!(Pool::build(cores.clone(), 7, 3, &policy).is_err());
        policy.max_share = Some(0);
        assert!(Pool::build(cores, 15, 3, &policy).is_err());
    }
    #[test]
    fn sparse_smt_and_restricted_affinity() {
        let high = 1usize << 63;
        let all = vec![
            Core {
                mask: high | 4,
                class: 0,
            },
            Core { mask: 3, class: 0 },
        ];
        let one = Pool::from_cores(all.clone(), high | 5).unwrap();
        assert_eq!(cpus(one.all()), [2, 63]);
        assert!(one.reserved.is_empty());
        assert_eq!(one.lone, 1);
        assert_eq!(one.eligible(true).len(), 1);
        assert!(Pool::from_cores(all, high | 1).is_err());
        assert!(mask(&[64]).is_err());
        assert!(mask(&[3, 3]).is_err());
        assert!(parse(&[0; 16]).is_err());
    }
}
