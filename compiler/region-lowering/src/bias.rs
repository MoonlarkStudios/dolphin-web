// SPDX-License-Identifier: GPL-2.0-or-later
//! Fold the MEM1 sign bit into the constant part of a word address.

use crate::Summary;
use crate::decode::{Instructions, Op, instructions};
use crate::dispatch::Dispatch;
use crate::labels::relocatable;
use crate::writer::MAX_SITES;

#[cfg(test)]
#[path = "bias_tests.rs"]
mod tests;

// ((EA ^ 0x80000000) & 0xbfffffff) <=u 24 MiB - 4, with offset in local 3.
const ORIGINAL: &[u8; 24] = &[
    0x20, 1, 0x41, 0x80, 0x80, 0x80, 0x80, 0x78, 0x73, 0x41, 0xff, 0xff, 0xff, 0xff, 0x7b, 0x71,
    0x22, 3, 0x41, 0xfc, 0xff, 0xff, 0x0b, 0x4d,
];
// Flip the sign bit of both operands to compare signed instead. The mask
// preserves that bit, leaving (EA & 0xbfffffff) <=s 0x817ffffc.
const SIGNED: &[u8; 18] = &[
    0x20, 1, 0x41, 0xff, 0xff, 0xff, 0xff, 0x7b, 0x71, 0x22, 3, 0x41, 0xfc, 0xff, 0xff, 0x8b, 0x78,
    0x4c,
];
// Addition modulo 2^32 of 1 << 31 flips bit 31. Apply it to the relocated
// heap constant instead of the address. The expression fits the saved bytes.
const BIAS: &[u8; 6] = &[0x41, 1, 0x41, 31, 0x74, 0x6a];
const STORE_SWAP: &[u8; 25] = &[
    0x20, 2, 0x41, 8, 0x77, 0x41, 0xff, 0x81, 0xfc, 7, 0x71, 0x20, 2, 0x41, 8, 0x78, 0x41, 0x80,
    0xfe, 0x83, 0x78, 0x71, 0x72, 0x21, 2,
];

/// Bias the heap base of exact top-level MEM1 word loads and stores.
///
/// The contract of [`crate::lower`] applies. The host must verify each
/// relocation kind and the pinned layout. Discard output on refusal.
/// Input and offsets are unchanged on refusal. Run before SIMD lowering.
pub fn lower_bias(code: &[u8], offsets: &mut [u32], output: &mut [u8]) -> Option<Summary> {
    if !offsets.is_sorted() {
        return None;
    }
    let head = Dispatch::parse(code)?;
    let mut staged = [0; MAX_SITES];
    let mapped = staged.get_mut(..offsets.len())?;
    mapped.copy_from_slice(offsets);
    let output = output.get_mut(..code.len())?;
    output.copy_from_slice(code);

    // Each dispatch entry has to define its own offset before any read.
    // This includes alternate entry, fallthrough and the loop backedge.
    let mut scope = Scope::new(0);
    let mut blocks = 0;
    let mut summary = Summary::default();
    let mut site = 0;
    let mut ops = instructions(code)?;
    while let Some(item) = ops.next() {
        let op = item.ok()?;
        while let Some(&at) = offsets.get(site).filter(|&&at| (at as usize) < op.end) {
            if !relocatable(op, at as usize) || (op.start < head.body_start() && op.opcode != 4) {
                return None;
            }
            site += 1;
        }
        if op.start < head.body_start() || blocks == head.len() {
            if (op.opcode, op.argument) == (0x20, 3) {
                return None;
            }
            continue;
        }
        if scope.depth == 0
            && op.opcode == 0x20
            && let Some(edit) = Edit::read(code, op.start)
            && edit.dead_after(ops.clone())
        {
            edit.apply(code, output, offsets, mapped)?;
            if summary.biases == 0 {
                summary.probe_offset = op.start;
            }
            summary.biases += 1;
        }
        if scope.visit(op)? {
            blocks += 1;
            scope = Scope::new(0);
        }
    }
    if summary.biases == 0 || blocks != head.len() || site != offsets.len() {
        return None;
    }
    offsets.copy_from_slice(mapped);
    summary.output_bytes = output.len();
    Some(summary)
}

struct Edit {
    start: usize,
    heap: usize,
    end: usize,
}

impl Edit {
    fn read(code: &[u8], start: usize) -> Option<Self> {
        let arm = code.get(start..)?.strip_prefix(ORIGINAL)?;
        let (address, access): (_, &[u8]) = if let Some(load) = arm.strip_prefix(&[4, 0x7f]) {
            (load, &[0x28, 0, 0])
        } else {
            let store = arm.strip_prefix(&[4, 0x40])?.strip_prefix(STORE_SWAP)?;
            (store, &[0x20, 2, 0x36, 0, 0])
        };
        // The full decoder validates the sign extension of the fifth byte.
        let [0x41, a, b, c, d, 0..=127, 0x20, 3, 0x6a, rest @ ..] = address else {
            return None;
        };
        if a & b & c & d & 0x80 == 0 {
            return None;
        }
        let heap = code.len() - address.len() + 1;
        let end = code.len() - rest.strip_prefix(access)?.len();
        Some(Self { start, heap, end })
    }

    fn dead_after(&self, rest: Instructions<'_>) -> bool {
        // The matched prefix defines local 3 and consumes it exactly once
        // inside the fast arm. No later read in either arm or after the
        // join may observe this changed value. A later candidate keeps
        // its own unconditional local.tee 3, so scans cannot overlap.
        let mut scope = Scope::new(1);
        for item in rest {
            let Ok(op) = item else { return false };
            if op.start < self.end {
                continue;
            }
            match scope.visit(op) {
                None => return false,
                Some(true) => return true,
                Some(false) if scope.defined_at == Some(0) => return true,
                _ => {}
            }
        }
        false
    }

    fn apply(
        &self,
        code: &[u8],
        output: &mut [u8],
        sites: &[u32],
        mapped: &mut [u32],
    ) -> Option<()> {
        let branch = self.start + ORIGINAL.len();
        let first = sites.partition_point(|&at| (at as usize) < self.start);
        let after = sites.partition_point(|&at| (at as usize) < self.end);
        match &sites[first..after] {
            [base] if *base as usize == self.heap => {}
            [hint, base] if *hint as usize == branch && *base as usize == self.heap => {}
            _ => return None,
        }
        for site in &mut mapped[first..after] {
            *site -= BIAS.len() as u32;
        }
        let tail = self.heap + 5;
        let split = tail - BIAS.len();
        output[self.start..self.start + SIGNED.len()].copy_from_slice(SIGNED);
        output[self.start + SIGNED.len()..split].copy_from_slice(&code[branch..tail]);
        output[split..tail].copy_from_slice(BIAS);
        Some(())
    }
}

// A definition dominates following instructions in its own arm and all
// nested controls. Forget a nested definition at else or end: a branch
// can skip it. An enclosing definition survives, even across a loop.
// Checking from each loop's first instruction also covers later iterations.
struct Scope {
    depth: usize,
    defined_at: Option<usize>,
}

impl Scope {
    fn new(depth: usize) -> Self {
        Self {
            depth,
            defined_at: None,
        }
    }

    // None refuses an undominated read. True marks the end of a body.
    fn visit(&mut self, op: Op) -> Option<bool> {
        match op.opcode {
            2..=4 => self.depth += 1,
            0x0b if self.depth == 0 => return Some(true),
            0x05 | 0x0b => {
                if self.defined_at == Some(self.depth) {
                    self.defined_at = None;
                }
                if op.opcode == 0x0b {
                    self.depth -= 1;
                }
            }
            0x20 if op.argument == 3 => {
                self.defined_at?;
            }
            0x21 | 0x22 if op.argument == 3 => {
                self.defined_at.get_or_insert(self.depth);
            }
            _ => {}
        }
        Some(false)
    }
}
