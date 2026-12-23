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
        let mut write = 0;
        let mut sites = offsets.iter_mut().peekable();
        for read in 0..code.len() {
            if self.removed(read) {
                continue;
            }
            while let Some(site) = sites.next_if(|site| **site as usize == read) {
                *site = write as u32;
            }
            code[write] = code[read];
            write += 1;
        }
        Some(write)
    }
}
