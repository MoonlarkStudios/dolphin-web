// SPDX-License-Identifier: GPL-2.0-or-later
//! Instruction boundaries in the pinned region translator's Wasm dialect.
//! Installation still validates operand types and function signatures.

// A fragment has at most 64 dispatch blocks plus the surrounding control
// flow. The current frame uses at most 66 slots including its state pointer.
const MAX_BYTES: usize = 1 << 20;
const MAX_DEPTH: usize = 128;
const MAX_LOCALS: u32 = 128;

/// One complete instruction at byte range `start..end` in fragment.code.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct Op {
    pub(crate) start: usize,
    pub(crate) end: usize,
    pub(crate) opcode: u8,
    /// Local index, scalar memory offset or i32.const bits when applicable.
    pub(crate) argument: u32,
}

/// Walk the function expression, including its final end. Consumers must
/// reach the end successfully before publishing any edits.
#[derive(Clone)]
pub(crate) struct Instructions<'a> {
    input: Reader<'a>,
    locals: u32,
    depth: usize,
    // Only if can have an else, and at most one at this depth.
    can_else: [bool; MAX_DEPTH],
}

/// Read the local groups preceding a region function's expression.
pub(crate) fn instructions(code: &[u8]) -> Option<Instructions<'_>> {
    if code.len() > MAX_BYTES {
        return None;
    }
    let mut input = Reader { code, at: 0 };
    let groups = input.unsigned()?;
    if groups > MAX_LOCALS {
        return None;
    }
    let mut locals = 1u32; // argument 0 is the PowerPCState pointer
    for _ in 0..groups {
        locals = locals.checked_add(input.unsigned()?)?;
        if locals > MAX_LOCALS || !matches!(input.byte()?, 0x7b..=0x7f) {
            return None;
        }
    }
    Some(Instructions {
        input,
        locals,
        depth: 1,
        can_else: [false; MAX_DEPTH],
    })
}

/// Start at the verified entry of a dispatch block. The caller must have
/// decoded the entire body with `paths::analyze` and must stop before the
/// closing end. The fresh decoder cannot resolve outer branch depths.
#[cfg(feature = "research")]
pub(crate) fn block_instructions(code: &[u8], start: usize) -> Option<Instructions<'_>> {
    let mut ops = instructions(code)?;
    if !(ops.input.at..code.len()).contains(&start) {
        return None;
    }
    ops.input.at = start;
    Some(ops)
}

impl Iterator for Instructions<'_> {
    type Item = Result<Op, ()>;

    // In the Wasm worker an out-of-line step spills the entire Op to
    // linear memory. Keep the result and reader cursor in the scan loop.
    #[cfg_attr(target_arch = "wasm32", inline(always))]
    fn next(&mut self) -> Option<Self::Item> {
        if self.depth == 0 {
            return None;
        }
        let op = self.read();
        if op.is_none() {
            self.depth = 0;
        }
        Some(op.ok_or(()))
    }
}

impl Instructions<'_> {
    #[cfg_attr(target_arch = "wasm32", inline(always))]
    fn read(&mut self) -> Option<Op> {
        let input = &mut self.input;
        let start = input.at;
        let opcode = input.byte()?;
        let mut argument = 0;
        match opcode {
            // unreachable, nop, return, drop, select and scalar numeric ops
            0x00 | 0x01 | 0x0f | 0x1a | 0x1b | 0x45..=0xc4 => {}
            0x02..=0x04 => {
                if !matches!(input.byte()?, 0x40 | 0x7b..=0x7f) {
                    return None;
                }
                *self.can_else.get_mut(self.depth)? = opcode == 0x04;
                self.depth += 1;
            }
            0x05 => {
                let allowed = self.can_else.get_mut(self.depth - 1)?;
                if !*allowed {
                    return None;
                }
                *allowed = false;
            }
            0x0b => {
                self.depth -= 1;
                if self.depth == 0 && input.at != input.code.len() {
                    return None;
                }
            }
            0x0c..=0x0e => {
                // br_table has a vector of targets followed by its default.
                // Each target consumes at least one byte of the bounded input.
                let count = if opcode == 0x0e { input.unsigned()? } else { 0 };
                if count as usize >= input.code.len() - input.at {
                    return None;
                }
                for _ in 0..=count {
                    if input.unsigned()? as usize >= self.depth {
                        return None;
                    }
                }
            }
            0x10 | 0x12 => argument = input.unsigned()?, // call, return_call
            0x20..=0x22 => {
                argument = input.unsigned()?;
                if argument >= self.locals {
                    return None;
                }
            }
            // Maximum log2 alignment is determined by the memory access
            // width, including for loads that extend to a wider integer.
            0x2c | 0x2d | 0x30 | 0x31 | 0x3a | 0x3c => argument = input.memory(0)?,
            0x2e | 0x2f | 0x32 | 0x33 | 0x3b | 0x3d => argument = input.memory(1)?,
            0x28 | 0x2a | 0x34..=0x36 | 0x38 | 0x3e => argument = input.memory(2)?,
            0x29 | 0x2b | 0x37 | 0x39 => argument = input.memory(3)?,
            0x41 => argument = input.signed(32)? as u32,
            0x42 => {
                input.signed(64)?;
            }
            0x43 => {
                input.take(4)?;
            }
            0x44 => {
                input.take(8)?;
            }
            0xfc if input.unsigned()? <= 7 => {} // saturating conversions
            0xfd => input.simd()?,
            _ => return None,
        }
        Some(Op {
            start,
            end: input.at,
            opcode,
            argument,
        })
    }
}

#[derive(Clone)]
struct Reader<'a> {
    code: &'a [u8],
    at: usize,
}

impl Reader<'_> {
    fn byte(&mut self) -> Option<u8> {
        let value = *self.code.get(self.at)?;
        self.at += 1;
        Some(value)
    }

    fn take(&mut self, count: usize) -> Option<&[u8]> {
        let end = self.at.checked_add(count)?;
        let bytes = self.code.get(self.at..end)?;
        self.at = end;
        Some(bytes)
    }

    // Relocations use padded five-byte encodings. Unused bits in the last
    // byte must still be zero for u32, or copies of the sign bit for i32/i64.
    #[cfg_attr(target_arch = "wasm32", inline(always))]
    fn unsigned(&mut self) -> Option<u32> {
        let mut value = 0;
        for shift in (0..32).step_by(7) {
            let byte = self.byte()?;
            if shift == 28 && byte > 0x0f {
                return None;
            }
            value |= u32::from(byte & 0x7f) << shift;
            if byte < 0x80 {
                return Some(value);
            }
        }
        None
    }

    #[cfg_attr(target_arch = "wasm32", inline(always))]
    fn signed(&mut self, bits: u32) -> Option<u64> {
        let mut value = 0;
        for shift in (0..bits).step_by(7) {
            let byte = self.byte()?;
            value |= u64::from(byte & 0x7f) << shift;
            if byte < 0x80 {
                let remaining = bits - shift;
                if remaining < 7 {
                    let sign = 1 << (remaining - 1);
                    if (sign..0x80 - sign).contains(&byte) {
                        return None;
                    }
                }
                if byte & 0x40 != 0 && shift + 7 < 64 {
                    value |= u64::MAX << (shift + 7);
                }
                return Some(value);
            }
        }
        None
    }

    #[cfg_attr(target_arch = "wasm32", inline(always))]
    fn memory(&mut self, max_alignment: u32) -> Option<u32> {
        if self.unsigned()? > max_alignment {
            return None;
        }
        self.unsigned()
    }

    // Paired-single arithmetic and quantized loads and stores emitted by
    // Dolphin. Unknown subopcodes may carry immediates, so stop on them.
    fn simd(&mut self) -> Option<()> {
        match self.unsigned()? {
            0x00 | 0x0b => {
                self.memory(4)?;
            }
            0x0c => {
                self.take(16)?;
            }
            0x0d => {
                if self.take(16)?.iter().any(|&lane| lane >= 32) {
                    return None;
                }
            }
            0x1b => return (self.byte()? < 4).then_some(()),
            0x21 => return (self.byte()? < 2).then_some(()),
            0x5b => {
                self.memory(3)?;
                return (self.byte()? < 2).then_some(());
            }
            0x5c => {
                self.memory(2)?;
            }
            0x5d => {
                self.memory(3)?;
            }
            0x11
            | 0x12
            | 0x14
            | 0x3b
            | 0x47..=0x50
            | 0x52
            | 0x53
            | 0x5e
            | 0x5f
            | 0xc3
            | 0xcd
            | 0xce
            | 0xd6
            | 0xd9
            | 0xec
            | 0xed
            | 0xf0..=0xf2
            | 0x100
            | 0x107 => {}
            _ => return None,
        }
        Some(())
    }
}

#[cfg(test)]
#[path = "decode_tests.rs"]
mod tests;
