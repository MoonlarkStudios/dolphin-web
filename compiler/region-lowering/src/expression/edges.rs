// SPDX-License-Identifier: GPL-2.0-or-later
//! Register overlap at the original branch sites of candidate expressions.

use super::{ROW, Shape, visit};
use crate::decode::instructions;

/// Return the number of ungated forward branches between integer templates.
/// Each row contains source and target dispatch indices, the byte offset of
/// the original `br_if`, then three GPR masks in register-number order:
///
/// * locals available at the source and read before assignment at the target,
/// * registers written by both blocks, and
/// * registers in both masks.
///
/// Include zero-overlap edges. The caller must intersect both endpoints with
/// actual compiler selections, rebase the offset and count only taken edges.
/// This measures opportunities and does not authorize omitting any stores.
/// On malformed framing or short output, discard partial rows and return
/// `None`. A valid fragment with no eligible edges returns `Some(0)`.
pub fn expression_edges(code: &[u8], out: &mut [u32]) -> Option<usize> {
    let mut blocks = [None; 64];
    let mut eligible = 0u64;
    let len = visit(code, |i, site| {
        if let Shape::Integer(expr) = site.shape {
            blocks[i] = Some(expr);
            eligible |= 1 << i;
        }
        Some(())
    })?;

    // The tail proves each direct label occurs just once between the
    // budget exit and the return to dispatch. Walk instruction boundaries
    // in emission order, which may differ from target index order.
    let mut ops = instructions(code)?;
    let mut rows = out.chunks_exact_mut(ROW);
    let mut count = 0;
    for (i, source) in blocks[..len].iter().enumerate() {
        let Some(source) = source else { continue };
        let tail = source.tail;
        let mut targets = tail.direct & !tail.gated & eligible;
        while targets != 0 {
            let op = ops.next()?.ok()?;
            if op.start >= tail.resume {
                return None;
            }
            if op.start <= tail.budget || op.opcode != 0x0d {
                continue;
            }
            let [depth] = code[op.start + 1..op.end] else {
                return None;
            };
            let j = i + 1 + usize::from(depth);
            let bit = 1u64.checked_shl(j as u32)?;
            if targets & bit == 0 {
                continue;
            }
            targets ^= bit;
            let target = blocks[j]?;
            let reloads = (source.live | source.dirty) & target.live;
            let stores = source.dirty & target.dirty;
            rows.next()?.copy_from_slice(&[
                i as u32,
                j as u32,
                op.start as u32,
                reloads,
                stores,
                reloads & stores,
            ]);
            count += 1;
        }
    }
    Some(count)
}
