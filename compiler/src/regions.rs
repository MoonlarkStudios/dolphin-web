// SPDX-License-Identifier: GPL-2.0-or-later
//! Admission for the direct host's session-local region compiler.
//! These bounds apply to queued payloads, not the VM's executable code.
const MODULES: u32 = 256;
const ENTRIES: u32 = 512 * 1024;
const SESSION_BYTES: u32 = 192 << 20;
const JOB_BYTES: u32 = 16 << 20;

#[derive(Clone, Copy, Default)]
pub struct Usage {
    pub modules: u32,
    pub entries: u32,
    pub bytes: u32,
}

pub struct Region {
    pub code_bytes: u32,
    pub entries: u32,
    pub ranges: u32,
    pub members: u32,
}

impl Usage {
    /// Size one transfer, including the queue's entry PCs, range pairs and
    /// (range count, hash low, hash high) triples. Charge for the entire
    /// session even when Dolphin subsequently drops or refuses the module.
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
    use super::*;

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
