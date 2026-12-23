// SPDX-License-Identifier: GPL-2.0-or-later
//! Keep original instruction boundaries until the entire pass succeeds.
use core::ops::Range;

// Duplicate sites are valid. Compare adjacent offsets directly because
// slice::is_sorted embeds the build machine's sysroot in wasm32 binaries
// on the pinned toolchain, even with the aborting panic handler.
pub(crate) fn ordered(offsets: &[u32]) -> bool {
    offsets.windows(2).all(|pair| pair[0] <= pair[1])
}

/// One bit per input byte. Rewrites mark the unused bytes for deletion.
pub(crate) struct Edits<'a>(&'a mut [u8]);

impl<'a> Edits<'a> {
    pub(crate) fn new(storage: &'a mut [u8], len: usize) -> Option<Self> {
        let bits = storage.get_mut(..len.div_ceil(8))?;
        bits.fill(0);
        Some(Self(bits))
    }

    pub(crate) fn remove(&mut self, bytes: Range<usize>) {
        for i in bytes {
            self.0[i / 8] |= 1 << (i % 8);
        }
    }

    fn removed(&self, i: usize) -> bool {
        self.0[i / 8] & (1 << (i % 8)) != 0
    }

    pub(crate) fn first(&self) -> Option<usize> {
        let i = self.0.iter().position(|&bits| bits != 0)?;
        Some(i * 8 + self.0[i].trailing_zeros() as usize)
    }

    /// Check all original sites before changing either input. Duplicate
    /// sites move together. A site inside an edit refuses the whole job.
    pub(crate) fn apply(
        &self,
        code: &mut [u8],
        offsets: &mut [u32],
        rewrite: impl FnOnce(&mut [u8]),
    ) -> Option<usize> {
        if !ordered(offsets)
            || offsets.iter().any(|&site| {
                let i = site as usize;
                i >= code.len() || self.removed(i)
            })
        {
            return None;
        }
        rewrite(code);
        Some(self.compact(code, offsets))
    }

    fn compact(&self, code: &mut [u8], offsets: &mut [u32]) -> usize {
        let len = code.len();
        let mut write = 0;
        let mut sites = offsets.iter_mut().peekable();
        let mut keep = |start: usize, end: usize| {
            if start >= end {
                return;
            }
            // Validation rules out sites in the preceding deletion. Every
            // remaining site below end therefore moves by the same amount.
            let shift = start - write;
            while let Some(site) = sites.next_if(|site| (**site as usize) < end) {
                *site -= shift as u32;
            }
            if shift != 0 {
                code.copy_within(start..end, write);
            }
            write += end - start;
        };

        // All-clear bitmap bytes extend the current run without touching
        // code or sites. Widen each mask so shifting by eight is valid.
        let mut start = 0;
        for (i, &mask) in self.0.iter().enumerate() {
            let mut bits = u32::from(mask);
            let mut at = 8 * i;
            while bits != 0 {
                let clear = bits.trailing_zeros();
                let removed = (bits >> clear).trailing_ones();
                at += clear as usize;
                keep(start, at.min(len));
                at += removed as usize;
                start = at;
                bits >>= clear + removed;
            }
        }
        keep(start, len);
        write
    }
}

#[cfg(test)]
mod tests {
    use super::Edits;

    #[test]
    fn matches_bytewise_compaction_including_partial_bytes_and_duplicates() {
        const LEN: usize = 79;
        let input: [u8; LEN] = core::array::from_fn(|i| i as u8);
        for mask in 0..=u8::MAX {
            // Exercise every mask next to its complement. The following
            // clear run is longer than the shift and overlaps its source.
            for len in 0..=LEN {
                let mut bits = [mask, !mask, 0, 0, 0, 0, 0, 0xff, 0xff, mask];
                let mut expected = input;
                let mut sites = [0; LEN * 2];
                let mut moved = sites;
                let mut count = 0;
                for (i, &byte) in input[..len].iter().enumerate() {
                    if bits[i / 8] & (1 << (i % 8)) == 0 {
                        expected[count] = byte;
                        sites[2 * count..2 * count + 2].fill(i as u32);
                        moved[2 * count..2 * count + 2].fill(count as u32);
                        count += 1;
                    }
                }
                let edits = Edits(&mut bits[..len.div_ceil(8)]);
                let mut code = input;
                let mut calls = 0;
                let actual = edits.apply(&mut code[..len], &mut sites[..2 * count], |_| calls += 1);
                assert_eq!(actual, Some(count));
                assert_eq!(calls, 1);
                assert_eq!(code, expected);
                assert_eq!(sites, moved);
            }
        }
    }

    #[test]
    fn rewrites_original_positions_once_before_overlapping_moves() {
        let mut bits = [0xff; 5];
        let mut code: [u8; 35] = core::array::from_fn(|i| i as u8);
        let mut edits = Edits::new(&mut bits, code.len()).unwrap();
        edits.remove(7..10);
        edits.remove(9..12);
        edits.remove(31..35);
        let mut sites = [0, 6, 12, 12, 30];
        let mut expected = code;
        expected[7..26].copy_from_slice(&code[12..31]);
        expected[7] = 99;
        expected[20] = 101;
        let result = edits.apply(&mut code, &mut sites, |original| {
            original[12] = 99;
            original[25] = 101;
        });
        assert_eq!(result, Some(26));
        assert_eq!(sites, [0, 6, 7, 7, 25]);
        assert_eq!(code, expected);
    }

    #[test]
    fn refuses_all_invalid_sites_before_any_write() {
        let mut bits = [0; 4];
        let mut edits = Edits::new(&mut bits, 31).unwrap();
        edits.remove(5..11);
        edits.remove(25..27);
        for invalid in [
            [1, 12, 11],
            [4, 4, 5],
            [11, 11, 26],
            [11, 11, 31],
            [11, 30, u32::MAX],
        ] {
            let mut sites = invalid;
            let mut code = [7; 31];
            assert_eq!(edits.apply(&mut code, &mut sites, |_| panic!()), None);
            assert_eq!(sites, invalid);
            assert_eq!(code, [7; 31]);
        }
    }
}
