// SPDX-License-Identifier: GPL-2.0-or-later
//! Serialize an unassembled region for the pinned Dolphin test host.
use powerpc_ir::Region;
use region_optimizer::Plan;
use wasm_emitter::emit_fragment;

// Layout hashes for the pinned core with FPRF off and on respectively.
// The host also checks the compiler version, mode and separate PC, NPC
// and downcount offsets before requesting a fragment.
const STATE_LAYOUT: u32 = 86_467_364;
const FPRF_LAYOUT: u32 = 2_527_247_686;

const TAG: u32 = u32::from_le_bytes(*b"DRF1");
const HEADER: usize = 6 * size_of::<u32>();

/// Four instruction values copied across the boundary, never guest pointers.
pub struct FragmentRequest {
    /// Word-aligned guest byte address of the first instruction.
    pub entry: u32,
    /// Two arithmetic operations and their terminating branches.
    pub words: [u32; 4],
    /// Hash supplied by the same core that accepted the source range.
    pub layout: u32,
    /// Allow forwarding and deferring a store along the internal edge.
    pub optimize: bool,
}

impl FragmentRequest {
    /// Maximum publication size, including relocation metadata.
    pub const MAX_BYTES: usize = HEADER + 512;

    /// Return a complete packet or decline. Discard all scratch on refusal.
    ///
    /// The six little-endian header words give the version tag, state
    /// layout, entry PC, final jump target and two body-relative offsets.
    /// The first offset names the dispatch immediate, the second the jump.
    /// The body follows immediately. Its length is the remaining byte count.
    pub fn compile<'a>(&self, scratch: &'a mut [u8]) -> Option<&'a [u8]> {
        if !matches!(self.layout, STATE_LAYOUT | FPRF_LAYOUT) {
            return None;
        }
        let region = Region::decode(self.entry, self.words).ok()?;
        encode(region, self.layout, self.optimize, scratch)
    }
}

pub(super) fn encode(
    region: Region,
    layout: u32,
    optimize: bool,
    scratch: &mut [u8],
) -> Option<&[u8]> {
    let plan = if optimize {
        Plan::optimized(region)
    } else {
        Plan::baseline(region)
    };
    let (header, body) = scratch.split_at_mut_checked(HEADER)?;
    let fragment = emit_fragment(plan, body)?;
    let fields = [
        TAG,
        layout,
        region.entry().get(),
        region.exit().get(),
        u32::try_from(fragment.dispatch).ok()?,
        u32::try_from(fragment.jump).ok()?,
    ];
    for (slot, value) in header.chunks_exact_mut(4).zip(fields) {
        slot.copy_from_slice(&value.to_le_bytes());
    }
    scratch.get(..HEADER.checked_add(fragment.length)?)
}

#[cfg(test)]
mod tests {
    use super::{FragmentRequest, HEADER, STATE_LAYOUT, TAG};

    fn request() -> FragmentRequest {
        FragmentRequest {
            entry: 0x1000,
            words: [0x3863_0001, 0x4182_000c, 0x3863_ffff, 0x4800_0010],
            layout: STATE_LAYOUT,
            optimize: true,
        }
    }

    #[test]
    fn packet_has_two_distinct_padded_tail_calls_with_body_relative_offsets() {
        let mut storage = [0; FragmentRequest::MAX_BYTES];
        for optimize in [false, true] {
            let job = FragmentRequest {
                optimize,
                ..request()
            };
            let packet = job.compile(&mut storage).unwrap();
            let (header, body) = packet.split_at(HEADER);
            let field = |i: usize| u32::from_le_bytes(header[4 * i..][..4].try_into().unwrap());
            assert_eq!(
                [field(0), field(1), field(2), field(3)],
                [TAG, STATE_LAYOUT, 0x1000, 0x101c]
            );
            assert_ne!(field(4), field(5));
            for site in [field(4), field(5)] {
                let at = site as usize;
                assert_eq!(&body[at - 1..at + 5], &[0x12, 0x80, 0x80, 0x80, 0x80, 0]);
            }
            let length = packet.len();
            for size in 0..length {
                assert!(job.compile(&mut storage[..size]).is_none());
            }
            assert_eq!(job.compile(&mut storage[..length]).unwrap().len(), length);
        }
    }

    #[test]
    fn reject_layout_drift_unsupported_memory_and_stale_input() {
        let mut storage = [0; FragmentRequest::MAX_BYTES];
        let mut job = request();
        assert!(job.compile(&mut storage).is_some());
        job.layout ^= 1;
        assert!(job.compile(&mut storage).is_none());
        job.layout = STATE_LAYOUT;
        job.words[2] = 0x8063_0004;
        assert!(job.compile(&mut storage).is_none());
        job.words[2] = 0;
        assert!(job.compile(&mut storage).is_none());
        job = request();
        job.entry += 1;
        assert!(job.compile(&mut storage).is_none());
    }
}
