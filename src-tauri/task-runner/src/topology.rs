//! Whole physical units only. A partial SMT pair inherited from a parent
//! cannot be granted as a complete core.
use crate::Entry;
use std::io;
use windows_sys::Win32::{
    Foundation::ERROR_INSUFFICIENT_BUFFER,
    System::{
        SystemInformation::{
            GetLogicalProcessorInformationEx, RelationProcessorCore, PROCESSOR_RELATIONSHIP,
        },
        Threading::{GetActiveProcessorGroupCount, GetCurrentProcess},
    },
};

#[derive(Debug, Copy, Clone, PartialEq, Eq)]
pub(crate) struct Core {
    pub mask: usize,
    class: u8,
}

#[derive(Debug)]
pub(crate) struct Pool {
    pub units: Vec<Core>,
    pub reserved: Vec<u8>,
    pub max: usize,
    pub lone: usize,
    p_count: usize,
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
    let mut seen = 0;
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
        if core.GroupCount != 1 || group.Group != 0 || group.Mask == 0 || seen & group.Mask != 0 {
            return Err("unsupported or overlapping CPU groups".into());
        }
        seen |= group.Mask;
        result.push(Core {
            mask: group.Mask,
            class: core.EfficiencyClass,
        });
        records = &records[size..];
    }
    Ok(result)
}

pub(crate) fn detect() -> Result<Pool, String> {
    // The feasibility build deliberately refuses unverified cross-group
    // containment. A bare process affinity mask has no group identifier.
    if usize::BITS != 64 || unsafe { GetActiveProcessorGroupCount() } != 1 {
        return Err("this runner currently requires one Windows x64 processor group".into());
    }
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
            return Pool::from_cores(
                parse(records)?,
                crate::process::affinity(unsafe { GetCurrentProcess() })?,
            );
        }
        let err = io::Error::last_os_error();
        if err.raw_os_error() != Some(ERROR_INSUFFICIENT_BUFFER as i32) {
            return Err(err.to_string());
        }
    }
    Err("CPU topology changed during detection".into())
}

impl Pool {
    fn from_cores(mut cores: Vec<Core>, allowed: usize) -> Result<Self, String> {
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
        let mut reserved = 0;
        let mut units = Vec::new();
        for (i, u) in cores.into_iter().enumerate() {
            if i < reserve_p || (p_count..p_count + reserve_e).contains(&i) {
                reserved |= u.mask;
            } else {
                units.push(u);
            }
        }
        let p_count = p_count - reserve_p;
        #[cfg(debug_assertions)]
        let p_count = if std::env::var_os("SWARMTERM_TASK_TEST_DIR").is_some()
            && std::env::var_os("SWARMTERM_TASK_TEST_SINGLE_CORE").is_some()
        {
            units.truncate(1);
            p_count.min(1)
        } else {
            p_count
        };
        let max = (2 * units.len()).div_ceil(5);
        let lone = (4 * units.len() / 5).max(max);
        Ok(Self {
            units,
            reserved: cpus(reserved),
            max,
            lone,
            p_count,
        })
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
