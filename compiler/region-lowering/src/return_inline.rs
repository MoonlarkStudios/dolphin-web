// SPDX-License-Identifier: GPL-2.0-or-later
//! Verify integer return frames for direct register calls and saves.

use super::{Protocol, scan};
use crate::decode::instructions;
use crate::paired::return_protocol;
use crate::writer::Writer;

#[cfg(test)]
#[path = "return_inline_tests.rs"]
mod tests;

// The caller and leaf must use the same PowerPCState offsets, including
// XER.SO, downcount and region_call_depth. No MSR save or FP guard.
fn integer_protocol(code: &[u8]) -> Option<Protocol> {
    let protocol = scan(code)?;
    protocol.head.integer_frame(code)?;
    return_protocol(code.get(protocol.miss..)?)?;
    Some(protocol)
}

/// Verify a one-cycle fallthrough in a single-entry integer frame.
///
/// The host authenticates the analyzer packet and the load or store
/// independently. As for the return slot, publish the entry, insertion
/// offset, charge and start of the original charge on success only.
pub fn register_step_slot(code: &[u8], out: &mut [u32]) -> Option<usize> {
    let protocol = integer_protocol(code)?;
    let &[entry] = protocol.head.entries() else {
        return None;
    };
    let block = protocol.blocks[0];
    let tail = block.tail?;
    if entry == 0
        || tail.first.pc != entry.checked_add(4)?
        || tail.second.is_some()
        || tail.cycles != 1
        || tail.direct != 0
        || protocol.exits[0].bin != 2
    {
        return None;
    }
    out.get_mut(..4)?
        .copy_from_slice(&[entry, block.start as u32, 1, tail.charge as u32]);
    Some(2)
}

/// Publish (sole entry PC, body start) and (cycles, start of PC = NPC).
///
/// Both offsets are in the original fragment, before adding locals. The
/// host must separately verify the save instructions, analysis including
/// the cycle total, layout, relocations and entry ownership. Leaves the
/// output unchanged on refusal.
pub fn register_save_slot(code: &[u8], out: &mut [u32]) -> Option<usize> {
    let protocol = integer_protocol(code)?;
    let &[entry] = protocol.head.entries() else {
        return None;
    };
    let block = protocol.blocks[0];
    let exit = protocol.exits[0];
    // Input::indirect proved an unlinked LR target, ordered dirty stores
    // and the signed charge. Only unconditional blr sets returning to 1
    // without comparing NPC against the fallthrough.
    if entry == 0
        || exit.bin != 6
        || code.get(exit.budget..block.end)? != [0x0d, 2, 0x41, 1, 0x21, 63, 0x0c, 1]
    {
        return None;
    }

    // Recover the charge on instruction boundaries. The verified i32.sub,
    // local.tee 58, i32.const 0 and i32.le_s occupy six bytes before br_if.
    let mut ops = instructions(code)?;
    while let Some(op) = ops.next() {
        let op = op.ok()?;
        if op.start >= exit.budget {
            break;
        }
        if op.start < block.start
            || !code[op.start..].starts_with(&[0x20, 57, 0x21, 56, 0x20, 58, 0x41])
        {
            continue;
        }
        let cycles = ops.nth(2)?.ok()?;
        if cycles.end + 6 != exit.budget
            || !(1..=4096).contains(&cycles.argument)
            || cycles.end - cycles.start != 2 + usize::from(cycles.argument >= 64)
        {
            return None;
        }
        out.get_mut(..4)?.copy_from_slice(&[
            entry,
            block.start as u32,
            cycles.argument,
            op.start as u32,
        ]);
        return Some(2);
    }
    None
}

/// Publish one (entry, cycles) pair for an exact standalone blr. The host
/// must also verify the analyzed instruction, relocations and ownership.
pub fn return_leaf(code: &[u8], out: &mut [u32]) -> Option<usize> {
    let protocol = integer_protocol(code)?;
    let head = &protocol.head;
    let &[entry] = head.entries() else {
        return None;
    };
    if entry == 0 || protocol.exits[0].bin != 6 {
        return None;
    }
    // Compare the complete dispatch and body, including the unreachable
    // fallthrough. Even a prefix with no dirty registers could have effects.
    let mut bytes = [0; 80];
    let mut expected = Writer::new(&mut bytes);
    expected.push(&[0x20, 56])?;
    expected.i32_const(entry as i32)?;
    expected.push(&[
        0x6b, 0x41, 2, 0x78, 0x0e, 1, 0, 1, 0x0b, // one dense entry
        0x41, 1, 0x41, 1, 0x71, 4, 0x40, // both conditions true
        0x20, 0, 0x20, 0, 0x28, 2, 0xe0, 6, // load LR
        0x41, 0x7c, 0x71, 0x21, 57, 0x1a, 5, 0x20, 0, // NPC = LR & ~3, else
    ])?;
    expected.i32_const(entry.checked_add(4)? as i32)?;
    expected.push(&[
        0x21, 57, 0x1a, 0x0b, 0x20, 57, 0x21, 56, // PC = NPC
        0x20, 58, 0x41, 1, 0x6b, 0x22, 58, 0x41, 0, 0x4c, 0x0d, 2, // charge, br_if $X
        0x41, 1, 0x21, 63, 0x0c, 1, 0x0b, // returning, br $L, end $D
    ])?;
    if code.get(head.labels_end()..protocol.miss)? != expected.finish() {
        return None;
    }
    out.get_mut(..2)?.copy_from_slice(&[entry, 1]);
    Some(1)
}

/// Emit an insertion before the original loop branch of a blrl or bctrl.
///
/// The host must bind the target verified by [`return_leaf`] and the
/// caller's forward continuation in one jointly invalidated unit, verify
/// source words, analysis, layout and relocations, and keep the original
/// branch. The compiler proves the internal entries and frame protocol.
///
/// Returns a pair count or `None` without publishing. The three header
/// pairs contain (insertion, byte length), (hot, nested), (exhausted, flat).
/// Marker offsets are relative to the insertion bytes, packed little-endian
/// after the header and zero-padded to a whole pair.
pub fn return_inline(
    code: &[u8],
    block_pc: u32,
    target_pc: u32,
    continuation_pc: u32,
    out: &mut [u32],
) -> Option<usize> {
    let protocol = integer_protocol(code)?;
    let head = &protocol.head;
    let i = head.index(block_pc)?;
    let j = head.index(continuation_pc)?;
    let exit = protocol.exits[i];
    if target_pc == 0
        || target_pc & 3 != 0
        || head.index(target_pc).is_some()
        || exit.bin != 5
        || j <= i
    {
        return None;
    }
    // Input::indirect already proved the masked target, unconditional
    // LR store, dirty flush and signed charge. Require its forward br_if
    // for this exact LR and label before the unmarked redispatch.
    let depth = (head.len() - i) as u8;
    let label = (j - i - 1) as u8;
    let mut bytes = [0; 20];
    let mut suffix = Writer::new(&mut bytes);
    suffix.push(&[0x0d, depth + 1, 0x20, 56])?;
    suffix.i32_const(continuation_pc as i32)?;
    suffix.push(&[0x46, 0x0d, label, 0x41, 0, 0x21, 63, 0x0c, depth])?;
    let end = protocol.blocks[i].end;
    if code.get(exit.budget..end)? != suffix.finish() {
        return None;
    }
    let at = u32::try_from(end.checked_sub(2)?).ok()?;
    emit(at, target_pc, continuation_pc, depth, label, out)
}

fn emit(
    at: u32,
    target: u32,
    continuation: u32,
    depth: u8,
    label: u8,
    out: &mut [u32],
) -> Option<usize> {
    let mut bytes = [0; 72];
    let mut body = Writer::new(&mut bytes);
    // XER.SO may have changed since the caller's entry. A mismatch or
    // refusal must run the original br $L without charging the leaf.
    body.push(&[0x20, 56])?;
    body.i32_const(target as i32)?;
    body.push(&[
        0x46, 0x20, 0, 0x2d, 0, 0xf5, 5, 0x41, 2, 0x71, 0x45, 0x71, 4, 0x40,
    ])?;
    let hot = body.len() as u32;
    body.i32_const(continuation as i32)?;
    body.push(&[
        0x22, 56, 0x21, 57, // LR was just set to this aligned PC
        0x20, 58, 0x41, 1, 0x6b, 0x22, 58, 0x41, 0, 0x4c, 4, 0x40, // --downcount <= 0
    ])?;
    let exhausted = body.len() as u32;
    body.push(&[0x0c, depth + 3, 0x0b])?; // $X under two ifs
    body.push(&[0x20, 0, 0x28, 2, 0xa0, 0x91, 5, 4, 0x40])?; // if depth != 0
    let nested = body.len() as u32;
    // The standalone leaf misses on this continuation. Force that same
    // flush and status 3, even though the caller's own head would hit.
    body.push(&[0x41, 1, 0x21, 63, 0x0c, depth + 1, 0x0b])?; // $D under two ifs
    let flat = body.len() as u32;
    body.push(&[0x0c, label + 1, 0x0b])?; // caller continuation under one if
    let body = body.finish();

    let count = 3 + body.len().div_ceil(8);
    let words = out.get_mut(..2 * count)?;
    words[..6].copy_from_slice(&[at, body.len() as u32, hot, nested, exhausted, flat]);
    words[6..].fill(0);
    for (i, &byte) in body.iter().enumerate() {
        words[6 + i / 4] |= u32::from(byte) << (8 * (i % 4));
    }
    Some(count)
}
