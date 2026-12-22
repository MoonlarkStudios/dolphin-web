// SPDX-License-Identifier: GPL-2.0-or-later
//! Fixed combined-body wire format consumed by the lab's paired binder.

use powerpc_ir::PairedRegion;
use region_optimizer::PairedPath;

/// All sites are byte offsets relative to the body following this header.
/// On refusal, discard the entire output, including any partial code.
pub(crate) fn encode(words: &[u32], pc: u32, output: &mut [u8]) -> Option<usize> {
    let path = PairedPath::plan(words)?;
    // One interpreter call per non-return instruction, then one FP call
    // per arithmetic instruction. The emitter writes both lists in order.
    let count = words.len() - 1 + path.region().arithmetic_count();
    let mut calls = [0; 2 * PairedRegion::MAX_WORDS];
    let calls = calls.get_mut(..count)?;
    let (header, bytes) = output.split_at_mut_checked(4 * (5 + count))?;
    let code = wasm_emitter::emit_paired_body(&path, pc, bytes, calls)?;
    let fields = [count, code.heap, code.hot, code.cold, code.interpreted];
    let offsets = fields
        .into_iter()
        .map(|n| n as u32)
        .chain(calls.iter().copied());
    for (slot, offset) in header.chunks_exact_mut(4).zip(offsets) {
        slot.copy_from_slice(&offset.to_le_bytes());
    }
    Some(header.len() + code.length)
}

#[cfg(test)]
mod tests {
    use super::encode;

    const PROGRAM: &[u32] = &[0xe023_0000, 0x1021_0058, 0xf024_0000, 0x4e80_0020];
    const PC: u32 = 0x8000_0000;

    #[test]
    fn helper_and_heap_offsets_are_relative_to_the_emitted_body() {
        let mut out = [0xa5; 4096];
        let n = encode(PROGRAM, PC, &mut out).unwrap();
        let mut fields = [0; 9];
        for (field, bytes) in fields.iter_mut().zip(out.chunks_exact(4)) {
            *field = u32::from_le_bytes(bytes.try_into().unwrap()) as usize;
        }
        let [
            count,
            heap,
            hot,
            cold,
            interpreted,
            first,
            second,
            third,
            fp,
        ] = fields;
        assert_eq!(count, 4);
        let body = &out[4 * fields.len()..n];
        assert!(interpreted < first && first < second && second < third && third < heap);
        assert!(heap < fp && fp < cold && cold < hot);
        assert_eq!(body[heap - 1], 0x41);
        assert_eq!(body[hot], 0x0b);
        assert_eq!(body[cold], 0x05);
        for site in [first, second, third, fp] {
            assert_eq!(&body[site - 1..site + 5], &[0x10, 128, 128, 128, 128, 0]);
        }
        assert!(out[n..].iter().all(|&byte| byte == 0xa5));
    }

    #[test]
    fn reject_unproven_source_and_short_output() {
        let mut out = [0; 4096];
        let size = encode(PROGRAM, PC, &mut out).unwrap();
        for capacity in [0, 19, 35, 36, size - 1] {
            assert_eq!(encode(PROGRAM, PC, &mut out[..capacity]), None);
        }
        assert_eq!(encode(PROGRAM, PC, &mut out[..size]), Some(size));
        for words in [&[][..], &PROGRAM[1..], &PROGRAM[..3]] {
            assert_eq!(encode(words, PC, &mut out), None);
        }
        for pc in [PC + 1, 0xffff_fff0] {
            assert_eq!(encode(PROGRAM, pc, &mut out), None);
        }
    }
}
