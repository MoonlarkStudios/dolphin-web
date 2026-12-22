// SPDX-License-Identifier: GPL-2.0-or-later
//! One bounded expression packet per original region.

use super::{AnalysisRequest, ExpressionSlot, Prepared};

mod paths;

const TAG: u32 = u32::from_le_bytes(*b"EXB1");
const HEADER: usize = 16;
const RECORD: usize = 12;
const MAX_CODE: u32 = 262144;

impl AnalysisRequest {
    /// Words per row returned by the original Wasm interval scanner.
    pub const SLOT_WORDS: usize = 6;
    /// Maximum byte length including header and directory.
    pub const MAX_BATCH_BYTES: usize = 32768;

    /// Compile all eligible expressions from one analysis packet.
    ///
    /// Supply one row per block in discovery order. Each row contains PC,
    /// start byte, charge byte, cycles, taken PC and fallthrough PC. Opaque
    /// blocks have five zeros after the PC. The host verifies the exact
    /// body, live instructions, ownership and relocations before use.
    ///
    /// Returns the size of an EXB1 packet. Little-endian u32s encode the
    /// header [tag, bytes, count, zero] and records [index, offset, bytes].
    /// Payloads follow in index order, with offsets from the packet start.
    /// Discard scratch on refusal, including when there are no edits.
    pub fn compile_expressions(
        &self,
        packet: &[u32],
        rows: &[u32],
        scratch: &mut [u8],
    ) -> Option<usize> {
        self.prepare(packet, None)?.emit(rows, scratch)
    }

    /// Emit EXB1 with a complete source snapshot in guest address order.
    ///
    /// This mode also accepts gaps between or after recorded blocks. Every
    /// recorded operation must match the snapshot, and the hash must cover
    /// the whole range starting at the primary entry. The same ownership
    /// and relocation checks as [Self::compile_expressions] apply.
    pub fn compile_source_expressions(
        &self,
        packet: &[u32],
        rows: &[u32],
        snapshot: &[u32],
        scratch: &mut [u8],
    ) -> Option<usize> {
        self.prepare(packet, Some(snapshot))?.emit(rows, scratch)
    }

    /// Differential oracle for one source-backed expression. Check the
    /// entire input but return only the selected expression's raw bytes.
    pub fn compile_source_expression(
        &self,
        packet: &[u32],
        rows: &[u32],
        snapshot: &[u32],
        index: usize,
        scratch: &mut [u8],
    ) -> Option<usize> {
        let prepared = self.prepare(packet, Some(snapshot))?;
        let mut selected = None;
        prepared.visit(rows, |slot| {
            if slot.index == index {
                selected = Some(slot);
            }
            Some(())
        })?;
        wasm_emitter::emit_expression(&prepared.decode(selected?)?, scratch)
    }
}

// All accepted baseline edits are kept in discovery order, without gaps.
// Path planning can spend the remaining capacity on optional inlining.
struct Payload {
    lengths: [usize; AnalysisRequest::MAX_SLOTS],
    count: usize,
    bytes: usize,
}

impl Prepared<'_> {
    fn visit(
        &self,
        rows: &[u32],
        mut accept: impl FnMut(ExpressionSlot) -> Option<()>,
    ) -> Option<()> {
        if rows.len() != self.count * AnalysisRequest::SLOT_WORDS {
            return None;
        }
        let mut previous = 0;
        for (index, row) in rows.chunks_exact(AnalysisRequest::SLOT_WORDS).enumerate() {
            let &[pc, start, charge, cycles, taken, next] = row else {
                return None;
            };
            if pc != self.blocks[index].pc {
                return None;
            }
            if row[1..] == [0; 5] {
                continue;
            }
            if start <= previous
                || start >= charge
                || charge >= MAX_CODE
                || !(2..=64).contains(&cycles)
                || taken & 3 != 0
                || (next != u32::MAX && next != pc.checked_add(cycles * 4)?)
            {
                return None;
            }
            previous = charge;
            accept(ExpressionSlot {
                index,
                start: pc,
                cycles,
                taken,
                fallthrough: (next != u32::MAX).then_some(next),
            })?;
        }
        Some(())
    }

    fn baseline(
        &self,
        rows: &[u32],
        scratch: &mut [u8],
        mut accepted: impl FnMut(ExpressionSlot),
    ) -> Option<Payload> {
        let mut lengths = [0; AnalysisRequest::MAX_SLOTS];
        let mut count = 0;
        let mut bytes = 0;
        self.visit(rows, |slot| {
            // A valid shell may contain an unsupported PowerPC instruction.
            // Only the original per-slot decoder decides eligibility.
            let Some(block) = self.decode(slot) else {
                return Some(());
            };
            let limit = scratch
                .len()
                .min(AnalysisRequest::MAX_BATCH_BYTES)
                .min(bytes + AnalysisRequest::MAX_EXPRESSION_BYTES);
            let length = wasm_emitter::emit_expression(&block, scratch.get_mut(bytes..limit)?)?;
            accepted(slot);
            lengths[slot.index] = length;
            bytes += length;
            count += 1;
            Some(())
        })?;
        (count != 0).then_some(Payload {
            lengths,
            count,
            bytes,
        })
    }

    fn emit(&self, rows: &[u32], scratch: &mut [u8]) -> Option<usize> {
        let Payload {
            lengths,
            count,
            bytes,
        } = self.baseline(rows, scratch, |_| {})?;
        let directory = HEADER + RECORD * count;
        let total = directory + bytes;
        if total > AnalysisRequest::MAX_BATCH_BYTES || total > scratch.len() {
            return None;
        }

        // The number of accepted blocks is known only after decoding.
        // Open exactly enough space, even with a tightly sized buffer.
        scratch.copy_within(..bytes, directory);
        write(
            &mut scratch[..HEADER],
            &[TAG, total as u32, count as u32, 0],
        );
        let mut records = scratch[HEADER..directory].chunks_exact_mut(RECORD);
        let mut offset = directory;
        for (index, length) in lengths.into_iter().enumerate() {
            if length != 0 {
                write(
                    records.next()?,
                    &[index as u32, offset as u32, length as u32],
                );
                offset += length;
            }
        }
        Some(total)
    }
}

fn write(destination: &mut [u8], words: &[u32]) {
    for (bytes, word) in destination.chunks_exact_mut(4).zip(words) {
        bytes.copy_from_slice(&word.to_le_bytes());
    }
}
