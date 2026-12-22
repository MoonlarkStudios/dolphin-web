// SPDX-License-Identifier: GPL-2.0-or-later
//! Check whether a D-form access may stop publishing its effective
//! address to Wasm local 1. Both proofs apply to the original fragment.

use crate::decode::{Instructions, Op, instructions};
use crate::dispatch::Dispatch;

#[cfg(test)]
#[path = "scratch_tests.rs"]
mod tests;

/// No entry can observe the previous block's address, including direct
/// jumps into an interior block and backedges through the dispatch loop.
/// The head and exit epilogues must never read the address at all.
pub(crate) fn independent(code: &[u8], head: &Dispatch) -> Option<()> {
    let mut blocks = 0;
    let mut depth = 0;
    let mut defined = false;
    for item in instructions(code)? {
        let op = item.ok()?;
        if op.start < head.body_start() || blocks == head.len() {
            if reads_address(op) {
                return None;
            }
            continue;
        }
        match event(op, &mut depth) {
            Event::Read if !defined => return None,
            Event::Write => defined = true,
            Event::End => {
                blocks += 1;
                defined = false;
            }
            _ => {}
        }
    }
    (blocks == head.len()).then_some(())
}

/// Start immediately after a matched top-level access, once `independent`
/// has succeeded. A transfer leaving this body cannot observe the old
/// address. Any continuing path must overwrite it before the next read.
/// Each later matched access starts with an unconditional address write,
/// so scans from successive matches do not overlap.
pub(crate) fn dead(rest: Instructions<'_>) -> bool {
    let mut depth = 0;
    for item in rest {
        let Ok(op) = item else {
            return false;
        };
        match event(op, &mut depth) {
            Event::Read => return false,
            Event::Write | Event::End => return true,
            Event::Other => {}
        }
    }
    false
}

enum Event {
    Read,
    Write,
    End,
    Other,
}

fn reads_address(op: Op) -> bool {
    op.opcode == 0x20 && op.argument == 1
}

// Only a write outside nested controls is known to dominate all later
// reads in this body. Count reads at *any* depth, even in a helper arm.
fn event(op: Op, depth: &mut usize) -> Event {
    match op.opcode {
        2..=4 => *depth += 1,
        0x0b if *depth == 0 => return Event::End,
        0x0b => *depth -= 1,
        0x21 | 0x22 if *depth == 0 && op.argument == 1 => return Event::Write,
        _ if reads_address(op) => return Event::Read,
        _ => {}
    }
    Event::Other
}
