// SPDX-License-Identifier: GPL-2.0-or-later
//! Inline at most one independently validated successor per expression.

use super::{AnalysisRequest, ExpressionSlot, HEADER, Prepared, write};

const TAG: u32 = u32::from_le_bytes(*b"EXB2");
const RECORD: usize = 20;
const MAX_INLINE_CYCLES: u32 = 8;

impl AnalysisRequest {
    /// Emit an EXB2 packet from the [Self::compile_source_expressions] inputs.
    ///
    /// The header contains tag, byte length, edit count and path count.
    /// Each five-word record contains index, absolute payload offset, byte
    /// length, successor index and offset of the inlined successor relative
    /// to this edit. Ordinary edits end in [u32::MAX, 0]. All fields are
    /// little-endian u32s. Discard scratch on refusal.
    ///
    /// The host must additionally prove every selected pair has an ungated
    /// direct transfer in the original Wasm before installing any edits.
    pub fn compile_expression_paths(
        &self,
        packet: &[u32],
        rows: &[u32],
        snapshot: &[u32],
        scratch: &mut [u8],
    ) -> Option<usize> {
        let prepared = self.prepare(packet, Some(snapshot))?;
        let mut slots = [None; Self::MAX_SLOTS];
        let payload = prepared.baseline(rows, scratch, |slot| slots[slot.index] = Some(slot))?;
        let capacity = scratch.len().min(Self::MAX_BATCH_BYTES);
        let mut to = HEADER + RECORD * payload.count;
        let mut from = capacity.checked_sub(payload.bytes)?;
        if to > from {
            return None;
        }

        // Keep the original payload at the high end. Each edit can spend
        // its own space and the free gap, never a later edit's reservation.
        scratch.copy_within(..payload.bytes, from);
        let mut candidate = [0; Self::MAX_EXPRESSION_BYTES];
        let mut paths = 0;
        let mut record = HEADER;
        for slot in slots[..prepared.count].iter().flatten() {
            let original = payload.lengths[slot.index];
            let end = from + original;
            let available = (end - to).min(candidate.len());
            let later = &slots[slot.index + 1..prepared.count];
            let (length, successor, inline) =
                if let Some(pair) = prepared.pair(*slot, later, &mut candidate[..available]) {
                    scratch[to..to + pair.length].copy_from_slice(&candidate[..pair.length]);
                    paths += 1;
                    (pair.length, pair.successor as u32, pair.inline as u32)
                } else {
                    scratch.copy_within(from..end, to);
                    (original, u32::MAX, 0)
                };
            write(
                &mut scratch[record..record + RECORD],
                &[
                    slot.index as u32,
                    to as u32,
                    length as u32,
                    successor,
                    inline,
                ],
            );
            record += RECORD;
            from = end;
            to += length;
        }
        write(
            &mut scratch[..HEADER],
            &[TAG, to as u32, payload.count as u32, paths],
        );
        Some(to)
    }
}

struct Pair {
    successor: usize,
    length: usize,
    inline: usize,
}

impl Prepared<'_> {
    fn pair(
        &self,
        slot: ExpressionSlot,
        later: &[Option<ExpressionSlot>],
        scratch: &mut [u8],
    ) -> Option<Pair> {
        let mut destinations = later
            .iter()
            .flatten()
            .filter(|next| {
                next.cycles <= MAX_INLINE_CYCLES
                    && (next.start == slot.taken || Some(next.start) == slot.fallthrough)
            })
            .peekable();
        destinations.peek()?;
        let first = self.decode(slot)?;
        let mut score = 0;
        let mut selected = None;
        for next in destinations {
            let second = self.decode(*next)?;
            let (reuse, overwrite) = wasm_emitter::expression_overlap(&first, &second);
            // Iteration is in discovery order, so ties keep the lower index.
            if reuse + overwrite > score {
                score = reuse + overwrite;
                selected = Some((next.index, second));
            }
        }
        let (successor, second) = selected?;
        let (length, inline) = wasm_emitter::emit_expression_path(&first, &second, scratch)?;
        Some(Pair {
            successor,
            length,
            inline,
        })
    }
}
