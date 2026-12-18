// SPDX-License-Identifier: GPL-2.0-or-later
//! Transfer limits shared by the EmulatorJS worker and direct host.
//!
//! The browser charges every submitted payload until the session ends,
//! even when the CPU refuses a module. The VM owns executable memory
//! separately. These counts never contain guest addresses or code bytes.
const MODULES: u32 = 256;
const ENTRIES: u32 = 512 * 1024;
const SESSION_BYTES: u32 = 192 << 20;
const JOB_BYTES: u32 = 16 << 20;

/// Cumulative charges before considering the next module.
#[derive(Clone, Copy, Default)]
pub struct Usage {
    /// Modules sent to the CPU, including those since invalidated.
    pub modules: u32,
    /// Entry points across all those modules.
    pub entries: u32,
    /// Total byte length of encoded modules and their installation metadata.
    pub bytes: u32,
}

/// Counts supplied by the translator for a single candidate.
pub struct Region {
    /// Encoded Wasm module length, excluding installation metadata.
    pub code_bytes: u32,
    /// Number of entry program counters.
    pub entries: u32,
    /// Total source ranges across all members.
    pub ranges: u32,
    /// Functions in the region. Each member needs at least one range.
    pub members: u32,
}

impl Usage {
    /// Quotes the transfer size, including entry PCs, range pairs and
    /// member triples (range count and two hash words).
    ///
    /// Returns `None` for invalid counts, overflow or a budget violation.
    /// The caller charges a successful submission exactly once.
    pub fn admit(self, job: Region) -> Option<u32> {
        if self.modules >= MODULES
            || job.code_bytes == 0
            || job.entries == 0
            || job.members == 0
            || job.ranges < job.members
            || self.entries.checked_add(job.entries)? > ENTRIES
        {
            return None;
        }
        let words = job
            .entries
            .checked_add(job.ranges.checked_mul(2)?)?
            .checked_add(job.members.checked_mul(3)?)?;
        let transfer = job.code_bytes.checked_add(words.checked_mul(4)?)?;
        if transfer > JOB_BYTES || self.bytes.checked_add(transfer)? > SESSION_BYTES {
            return None;
        }
        Some(transfer)
    }
}

#[cfg(test)]
mod tests {
    use super::{ENTRIES, JOB_BYTES, MODULES, Region, SESSION_BYTES, Usage};

    fn small() -> Region {
        Region {
            code_bytes: 100,
            entries: 1,
            ranges: 1,
            members: 1,
        }
    }

    #[test]
    fn exact_last_reservation() {
        let last = Usage {
            modules: MODULES - 1,
            entries: ENTRIES - 1,
            bytes: SESSION_BYTES - 124,
        };
        assert_eq!(last.admit(small()), Some(124));
        assert_eq!(
            Usage {
                modules: MODULES,
                ..last
            }
            .admit(small()),
            None
        );
        assert_eq!(
            Usage {
                entries: ENTRIES,
                ..last
            }
            .admit(small()),
            None
        );
        assert_eq!(
            Usage {
                bytes: last.bytes + 1,
                ..last
            }
            .admit(small()),
            None
        );
    }

    #[test]
    fn bounds_include_metadata_and_reject_overflow() {
        let usage = Usage::default();
        assert_eq!(
            usage.admit(Region {
                code_bytes: JOB_BYTES - 24,
                ..small()
            }),
            Some(JOB_BYTES)
        );
        for size in [JOB_BYTES - 23, 0, u32::MAX] {
            assert_eq!(
                usage.admit(Region {
                    code_bytes: size,
                    ..small()
                }),
                None
            );
        }
        for count in [0, u32::MAX] {
            assert_eq!(
                usage.admit(Region {
                    entries: count,
                    ..small()
                }),
                None
            );
            assert_eq!(
                usage.admit(Region {
                    members: count,
                    ..small()
                }),
                None
            );
            assert_eq!(
                usage.admit(Region {
                    ranges: count,
                    ..small()
                }),
                None
            );
        }
        assert_eq!(
            Usage {
                bytes: u32::MAX,
                ..usage
            }
            .admit(small()),
            None
        );
        assert_eq!(
            Usage {
                entries: u32::MAX,
                ..usage
            }
            .admit(small()),
            None
        );
    }
}
