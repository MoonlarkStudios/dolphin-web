// SPDX-License-Identifier: GPL-2.0-or-later
//! Bind grouped load prefixes to their original guarded accesses.

use powerpc_ir::LoadGroup;

use super::{AnalysisRequest, Block, DIRECT, END_BLOCK, OP_WORDS, operation};

#[cfg(test)]
mod tests;

const TAG: u32 = u32::from_le_bytes(*b"EXL1");
const RECORD: usize = 16;
const MAX_CODE: u32 = 262_144;
const CAN_CAUSE_EXCEPTION: u32 = 1 << 2;
const USES_FPU: u32 = 1 << 10;
const RETURNS: u32 = 1 << 2;
const FPU_GUARD: u32 = 1 << 3;
const BLR: u32 = 0x4e80_0020;

impl AnalysisRequest {
    /// PC, interval, count, four instructions and four heap/read pairs.
    pub const LOAD_SLOT_WORDS: usize = 16;

    /// Compile prefixes for consecutive loads at original block entries.
    ///
    /// The EXL1 header holds tag, byte length, edit count and zero. Each
    /// record holds index, absolute payload offset, byte length and relative
    /// hot-arm offset. All fields are little-endian u32s. Discard scratch
    /// on refusal.
    ///
    /// The host must verify the original frame, prologue, access templates
    /// and all relocation identities. Append the original interval and an
    /// end opcode after each prefix to preserve the entire slow path.
    pub fn compile_expression_loads(
        &self,
        packet: &[u32],
        rows: &[u32],
        snapshot: &[u32],
        scratch: &mut [u8],
    ) -> Option<usize> {
        let prepared = self.prepare(packet, Some(snapshot))?;
        if rows.len() != prepared.count * Self::LOAD_SLOT_WORDS {
            return None;
        }
        let mut edits = [(0, 0); Self::MAX_SLOTS];
        let mut previous = 0;
        let mut count = 0;
        let mut bytes = 0;
        for (index, row) in rows.chunks_exact(Self::LOAD_SLOT_WORDS).enumerate() {
            let block = &prepared.blocks[index];
            if row[0] != block.pc {
                return None;
            }
            if row[1..].iter().all(|&field| field == 0) {
                continue;
            }
            let words = interval(row, previous)?;
            previous = row[2];
            let ops = block.ops.get(..words.len() * OP_WORDS)?;
            if !ops
                .chunks_exact(OP_WORDS)
                .map(|op| op[1])
                .eq(words.iter().copied())
            {
                return None;
            }
            let Some(group) = verify(block, words) else {
                continue;
            };
            let limit = scratch
                .len()
                .min(Self::MAX_BATCH_BYTES)
                .min(bytes + Self::MAX_EXPRESSION_BYTES);
            let (length, hot) =
                wasm_emitter::emit_load_group(&group, scratch.get_mut(bytes..limit)?)?;
            edits[index] = (length, hot);
            bytes += length;
            count += 1;
        }

        let directory = RECORD * (1 + count);
        let total = directory + bytes;
        if count == 0 || total > scratch.len() || total > Self::MAX_BATCH_BYTES {
            return None;
        }
        scratch.copy_within(..bytes, directory);
        let mut records = scratch[..directory].chunks_exact_mut(RECORD);
        write(records.next()?, [TAG, total as u32, count as u32, 0]);
        let mut offset = directory;
        for (index, (length, hot)) in edits.into_iter().enumerate() {
            if length != 0 {
                write(
                    records.next()?,
                    [index as u32, offset as u32, length as u32, hot as u32],
                );
                offset += length;
            }
        }
        Some(total)
    }
}

// The scanner returns absolute offsets of five-byte padded immediates.
// Every immediate has a preceding opcode within the original interval.
fn interval(row: &[u32], previous: u32) -> Option<&[u32]> {
    let start = row[1];
    let end = row[2];
    let count = row[3] as usize;
    if start <= previous || start >= end || end >= MAX_CODE || !(2..=4).contains(&count) {
        return None;
    }
    if row[4 + count..8]
        .iter()
        .chain(&row[8 + 2 * count..])
        .any(|&n| n != 0)
    {
        return None;
    }
    let mut after = start;
    for &offset in &row[8..8 + 2 * count] {
        if offset <= after || offset.checked_add(5)? > end {
            return None;
        }
        after = offset + 5;
    }
    Some(&row[4..4 + count])
}

fn verify(block: &Block<'_>, words: &[u32]) -> Option<LoadGroup> {
    let group = LoadGroup::decode(words)?;
    let mut cycles = 0u32;
    let mut fpu = false;
    for op in block.ops.chunks_exact(OP_WORDS) {
        cycles = cycles.checked_add(op[2])?;
        fpu |= op[3] & USES_FPU != 0;
    }
    let end = block
        .pc
        .checked_add(4 * (block.ops.len() / OP_WORDS) as u32)?;
    if block.cycles != cycles || block.resume != end {
        return None;
    }

    // Dolphin also marks conditional bclr as returning. Admit only the
    // pinned, one-cycle blr. The suffix, cycle charge and return protocol
    // all remain in Dolphin's original body.
    let (before, last) = block.ops.split_last_chunk::<OP_WORDS>()?;
    let guards = if last[1] == BLR {
        // The terminal analyzer record wants CA and FPRF and marks CR0
        // as an input even though this branch is unconditional.
        const FLAGS: u32 = DIRECT | END_BLOCK | (1 << 6) | (1 << 8);
        let &[pc, BLR, 1, FLAGS, u32::MAX, 0, 0, _, _, 0, 0, 1] = last else {
            return None;
        };
        if fpu
            || pc.checked_add(4) != Some(end)
            || before
                .chunks_exact(OP_WORDS)
                .any(|op| op[3] & END_BLOCK != 0)
        {
            return None;
        }
        RETURNS
    } else if fpu {
        FPU_GUARD
    } else {
        0
    };
    if block.guards != guards {
        return None;
    }

    // PPCTables marks lwz as FL_LOADSTORE. PPCAnalyst therefore always
    // marks it exception-capable, even for a later successful RAM guard.
    // The original helper still handles faults when that guard fails.
    for (i, load) in group.loads().iter().enumerate() {
        let raw = &block.ops[i * OP_WORDS..(i + 1) * OP_WORDS];
        let op = operation(raw, block.pc + 4 * i as u32, DIRECT | CAN_CAUSE_EXCEPTION)?;
        if op.target != u32::MAX
            || raw[5] != 1 << group.base().index()
            || raw[6] != 1 << load.destination.index()
            || raw[11] & 0xffff != 0
        {
            return None;
        }
    }
    Some(group)
}

fn write(record: &mut [u8], fields: [u32; 4]) {
    for (bytes, value) in record.chunks_exact_mut(4).zip(fields) {
        bytes.copy_from_slice(&value.to_le_bytes());
    }
}
