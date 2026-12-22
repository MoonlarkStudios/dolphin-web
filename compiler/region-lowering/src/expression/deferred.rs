// SPDX-License-Identifier: GPL-2.0-or-later
//! Prove a fused condition can execute without reading its stored CR field
//! and that a successor overwrites the field before observing it.

use super::{GPR, Reader};
use crate::decode::block_instructions;
use crate::paths::Block;

fn entry(code: &[u8], block: Block) -> Option<Reader<'_>> {
    if block.start >= block.end || block.end > code.len() {
        return None;
    }
    Some(Reader {
        code,
        ops: block_instructions(code, block.start)?,
        at: block.start,
    })
}

/// Return the byte range of the entire comparison and its CR byte offset.
/// The store must immediately precede a top-level branch comparing the
/// same operands. Earlier instructions, including helpers, stay in place.
/// Both recognizers require a block from `paths::analyze` of this body.
/// The caller must check relocations and preserve the original operands
/// until the point where the store is emitted or proven dead.
pub(crate) fn fused_store(code: &[u8], block: Block) -> Option<(usize, usize, u32)> {
    let tail = block.tail?;
    tail.second?;
    if tail.first.at > block.end {
        return None;
    }
    let mut reader = entry(code, block)?;
    let mut depth = 0usize;
    while reader.at < tail.first.at {
        if depth == 0 && reader.starts_comparison() {
            let mut trial = Reader {
                code,
                ops: reader.ops.clone(),
                at: reader.at,
            };
            if let Some(test) = trial.comparison() {
                let end = trial.at;
                if trial.fused_condition(&test).is_some() && trial.at == tail.first.at {
                    return Some((reader.at, end, test.offset));
                }
            }
        }
        match reader.next()?.opcode {
            0x02..=0x04 => depth += 1,
            0x0b => depth = depth.checked_sub(1)?,
            _ => {}
        }
    }
    None
}

/// Return the first comparison's CR byte offset and the absolute end of
/// its store. The accepted prefix cannot branch, trap, call helpers, read
/// CR or touch the i64 scratch local 4. The comparison itself defines 4
/// before its first use. Keep this store intact when deferring another.
pub(crate) fn first_overwrite(code: &[u8], block: Block) -> Option<(u32, usize)> {
    let mut reader = entry(code, block)?;
    while reader.at < block.end {
        if reader.starts_comparison() {
            let test = reader.comparison()?;
            return (reader.at <= block.end).then_some((test.offset, reader.at));
        }
        // Only a direct aligned read of a known PowerPCState GPR is
        // allowed. Match the entire sequence so no computed address,
        // even one derived from local 0, can alias CR.
        if reader.starts(&[0x20, 0, 0x28]) {
            reader.exact(&[0x20, 0])?;
            let offset = reader.memory(0x28)?;
            let target = reader.register(0x21)?;
            if offset != GPR + 4 * target.trailing_zeros() {
                return None;
            }
            continue;
        }
        // Original cached assignments drop an unused state pointer.
        // Folded assignments can omit it. Both leave visible state alone.
        let op = reader.next()?;
        match op.opcode {
            0x20 if op.argument == 0 => {}
            0x20..=0x22 if matches!(op.argument, 3 | 8..=39) => {}
            0x1a | 0x41 | 0x6a | 0x6b | 0x71..=0x73 | 0x77 => {}
            _ => return None,
        }
    }
    None
}

#[cfg(test)]
mod tests {
    extern crate alloc;

    use self::alloc::vec::Vec;
    use super::{Block, first_overwrite, fused_store};
    use crate::dispatch::Dispatch;
    use crate::paths;

    const HEAD: &[u8] = &[
        9, 3, 0x7f, 2, 0x7e, 1, 0x7c, 1, 0x7f, 32, 0x7f, 16, 0x7c, 3, 0x7f, 4, 0x7b, 2, 0x7f, 0x20,
        0, 0x2d, 0, 0xf5, 5, 0x41, 2, 0x71, 4, 0x40, 0x41, 1, 0x0f, 0x0b, 0x20, 0, 0x28, 2, 0,
        0x21, 56, 0x20, 0, 0x28, 2, 0, 0x21, 57, 0x20, 0, 0x28, 2, 0xf0, 5, 0x21, 58, 2, 0x40, 3,
        0x40, 2, 0x40, 2, 0x40, 0x20, 56, 0x41, 4, 0x6b, 0x41, 2, 0x78, 0x0e, 1, 0, 1, 0x0b,
    ];
    const TAIL: &[u8] = &[
        0x41, 0, 0x46, 0x71, 4, 0x40, 0x20, 0, 0x41, 4, 0x21, 57, 0x1a, 5, 0x20, 0, 0x41, 12, 0x21,
        57, 0x1a, 0x0b, 0x20, 57, 0x21, 56, 0x20, 58, 0x41, 2, 0x6b, 0x22, 58, 0x41, 0, 0x4c, 0x0d,
        2, 0x41, 0, 0x21, 63, 0x0c, 1, 0x0b, 0x0b, 0x0b, 0x41, 0, 0x0b,
    ];
    const CMP: &[u8] = &[0x20, 0, 0x20, 11, 0xac, 0x42, 0x7f];
    const CR7: &[u8] = &[
        0x7d, 0x42, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x77, 0x83, 0x22, 4, 0x20, 4,
        0x50, 0xad, 0x42, 63, 0x86, 0x84, 0x37, 3, 0xd8, 5,
    ];
    const LT: &[u8] = &[0x41, 1, 0x20, 11, 0x41, 0x7f, 0x48];

    fn fragment(parts: &[&[u8]]) -> (Vec<u8>, Block) {
        let code = [HEAD, &parts.concat(), TAIL].concat();
        let blocks = paths::analyze(&code, &Dispatch::parse(&code).unwrap()).unwrap();
        (code, blocks[0])
    }

    #[test]
    fn separate_the_first_overwrite_from_the_final_fused_comparison() {
        let load = &[0x20, 0, 0x28, 2, 32, 0x21, 11];
        let add = &[0x20, 11, 0x41, 1, 0x6a, 0x21, 11];
        let mut cr0 = CR7.to_vec();
        cr0[24] = 0xa0;
        let (code, block) = fragment(&[load, add, CMP, &cr0, CMP, CR7, LT]);
        let start = block.start + load.len() + add.len() + CMP.len() + cr0.len();
        assert_eq!(first_overwrite(&code, block), Some((672, start)));
        assert_eq!(
            fused_store(&code, block),
            Some((start, start + CMP.len() + CR7.len(), 728))
        );
    }

    #[test]
    fn accept_matching_registers_after_an_earlier_conditional_halt() {
        let helper = &[0x10, 0, 4, 0x40, 0x41, 2, 0x0f, 0x0b];
        let operands = &[0x20, 0, 0x20, 11, 0xad, 0x20, 39, 0xad];
        let test = &[0x41, 1, 0x20, 11, 0x20, 39, 0x4b];
        let (code, block) = fragment(&[helper, operands, CR7, test]);
        let start = block.start + helper.len();
        assert_eq!(
            fused_store(&code, block),
            Some((start, start + operands.len() + CR7.len(), 728))
        );
        assert_eq!(first_overwrite(&code, block), None);
    }

    #[test]
    fn refuse_changed_operands_stored_conditions_and_partial_proofs() {
        for test in [
            &[0x41, 1, 0x20, 12, 0x41, 0x7f, 0x48][..],
            &[0x41, 1, 0x20, 11, 0x41, 0, 0x48],
            &[0x41, 1, 0x20, 11, 0x41, 0x7f, 0x49],
            &[0x41, 1, 0x20, 0, 0x28, 2, 0xa0, 5, 0x45],
        ] {
            let (code, block) = fragment(&[CMP, CR7, test]);
            assert_eq!(fused_store(&code, block), None);
        }
        let (code, mut block) = fragment(&[CMP, CR7, LT]);
        block.end = block.start + CMP.len() + CR7.len() - 1;
        assert_eq!(first_overwrite(&code, block), None);
        assert_eq!(fused_store(&code, block), None);
    }

    #[test]
    fn refuse_nonlocal_or_trapping_prefixes_and_scratch_reads() {
        for prefix in [
            &[0x10, 0][..],                         // helper
            &[0x20, 4, 0x1a],                       // read old i64 scratch
            &[0x20, 0, 0x28, 2, 0xa0, 5, 0x21, 11], // read CR
            &[0x20, 11, 0x28, 2, 32, 0x21, 11],     // computed address
            &[0x20, 0, 0x20, 11, 0x36, 2, 32],      // GPR flush
            &[0x41, 1, 0x41, 0, 0x6d, 0x1a],        // division
            &[2, 0x40, 0x0c, 0, 0x0b],              // nested branch
        ] {
            let (code, block) = fragment(&[prefix, CMP, CR7, LT]);
            assert_eq!(first_overwrite(&code, block), None);
            assert_eq!(
                fused_store(&code, block).unwrap().0,
                block.start + prefix.len()
            );
        }
        let (code, block) = fragment(&[CMP, CR7, &[0x10, 0], LT]);
        assert_eq!(fused_store(&code, block), None);
    }
}
