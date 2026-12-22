// SPDX-License-Identifier: GPL-2.0-or-later
//! Compare both arm orders of a region call without moving the code after it.

const DEPTH: u32 = 0x148a0;
const RECORD_WORDS: usize = 36;

/// Scan the entire original, unlinked fragment before producing any patches.
/// Each record holds the PC, original cap and invoke opcode offsets, depth
/// field, 121 replacement bytes in little-endian words, and a reserved zero.
/// The host must relocate both calls and both branch hints within this range.
pub(super) fn rewrite(code: &[u8], normal_first: bool, out: &mut [u32]) -> Option<usize> {
    let mut transfers = [0; 64 * 16];
    let pairs = region_lowering::transfers(code, &mut transfers)?;
    let mut records = out.chunks_exact_mut(RECORD_WORDS);
    let mut count = 0;
    for site in transfers.get(..pairs * 2)?.chunks_exact(16) {
        match site[3] {
            1 => {}
            2 => continue, // No direct call in a linked register exit.
            _ => return None,
        }
        let (pc, cap, invoke, depth) = (site[1], site[4], site[6], site[5]);
        if depth != DEPTH || invoke.checked_sub(cap)? != 90 {
            return None;
        }
        let start = (cap as usize).checked_sub(25)?;
        let end = (invoke as usize).checked_add(6)?;
        let bytes = reorder(code.get(start..end)?, normal_first)?;
        let record = records.next()?;
        record[..4].copy_from_slice(&[pc, cap, invoke, depth]);
        for (word, &chunk) in record[4..].iter_mut().zip(bytes.as_chunks::<4>().0) {
            *word = u32::from_le_bytes(chunk);
        }
        count += RECORD_WORDS / 2;
    }
    (count > 0).then_some(count)
}

// The transfer scanner checked all increments, peak tracking, the depth
// decrement and status handling. Pin the byte boundaries of the two arms.
fn reorder(original: &[u8], normal_first: bool) -> Option<[u8; 128]> {
    if original.len() != 121
        || original[..6] != [0x41, 0xc0, 0, 0x4f, 4, 0x40]
        || original[25..32] != [0x12, 0x80, 0x80, 0x80, 0x80, 0, 0x0b]
        || original[115..] != [0x10, 0x80, 0x80, 0x80, 0x80, 0]
    {
        return None;
    }
    let capped = &original[6..31];
    let normal = &original[32..];
    let (comparison, first, second) = if normal_first {
        (0x4d, normal, capped) // depth <= 63 unsigned
    } else {
        (0x4b, capped, normal) // depth > 63 unsigned
    };

    // The shorter signed encoding of 63 pays for the else. Only the normal
    // arm reaches the merge, carrying the original call's i32 result into
    // the untouched depth decrement. The capped arm still tail-calls.
    let mut bytes = [0; 128];
    bytes[..5].copy_from_slice(&[0x41, 63, comparison, 4, 0x7f]);
    let split = 5 + first.len();
    bytes[5..split].copy_from_slice(first);
    bytes[split] = 5;
    bytes[split + 1..120].copy_from_slice(second);
    bytes[120] = 0x0b;
    Some(bytes)
}

#[cfg(test)]
#[path = "call_order_tests.rs"]
mod tests;
