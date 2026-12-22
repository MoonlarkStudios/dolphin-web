// SPDX-License-Identifier: GPL-2.0-or-later
//! A single checked cached MEM1 interval for a straight-line register save.

use dolphin_web_compiler::CapacityError;
use powerpc_ir::{SaveOp, SaveSource};
use region_optimizer::RegisterSave;

use crate::body::Body;
use crate::fragment::{CR, slot};
use crate::paired_guard::GQR0;
use crate::word_state::{LR, MSR, PAD, XER_SO_OV, finish_return, guards, load, swap_word};

#[cfg(test)]
#[path = "register_save_tests.rs"]
mod tests;

type Result = core::result::Result<(), CapacityError>;

const MEM1_BYTES: u32 = 24 << 20;
const CTR: u32 = LR + 4;
const XER_CA: u32 = XER_SO_OV - 1;
const XER_STRING: u32 = XER_SO_OV + 1;

// The verified frame supplies the i64 scratch and the 32 i32 GPR locals.
// Only the two new locals may change before the last refusal branch.
const FIELD: u8 = 4;
const GPR: u8 = 8;
const BASE: u8 = 65;
const RAW: u8 = 66;

/// Offsets relative to the prefix inserted before the original expression.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct RegisterSaveCode {
    /// Number of initialized bytes in scratch.
    pub length: usize,
    /// First byte of the padded signed immediate for Dolphin's RAM base.
    pub heap: usize,
    /// First instruction after all entry predicates.
    pub hot: usize,
    /// Start of the refusal path, before any helper or guest effect.
    pub fallback: usize,
    /// Number of i32 locals to append to the original frame.
    pub locals: u32,
    /// Initialized relocation offsets for the Dolphin interpreter import.
    pub calls: usize,
}

/// Emit a guarded save at the sole body entry inside Dolphin's dispatch loop.
///
/// The host must verify the pinned frame (locals 0 through 64), unlinked
/// return shell, complete source and analyzer charge. The runtime owns the
/// standard MEM1 mapping and invalidation. Leave the original code after
/// this prefix and bind the returned call offsets to Dolphin's interpreter.
///
/// Returns `None` on an unsupported block, invalid address or charge, or
/// insufficient space. Discard any partial output on failure.
pub fn emit_register_save(
    words: &[u32],
    pc: u32,
    cycles: u32,
    scratch: &mut [u8],
    calls: &mut [u32],
) -> Option<RegisterSaveCode> {
    let path = RegisterSave::plan(words)?;
    pc.checked_add(4 * words.len() as u32)?;
    let cost = |word: &u32| if word >> 26 == 47 { 11 } else { 1 };
    if !pc.is_multiple_of(4) || words.iter().map(cost).sum::<u32>() != cycles {
        return None;
    }
    let mut code = fast_path(&path, cycles, scratch)?;
    // Dolphin's current direct GQR read lacks the interpreter's user-mode
    // check. An earlier mfmsr already enforces it. Otherwise let Dolphin
    // execute exactly the prefix through the first privileged read. No
    // preceding op can change MSR.PR. Stop at any earlier store fault.
    let mut count = 0;
    for (i, op) in path.operations().iter().enumerate() {
        match op {
            SaveOp::Read {
                source: SaveSource::Msr,
                ..
            } => break,
            SaveOp::Read {
                source: SaveSource::Gqr(_),
                ..
            } => {
                count = i + 1;
                break;
            }
            _ => {}
        }
    }
    if count == 0 {
        return Some(code);
    }
    let mut body = Body::new(scratch.get_mut(code.length..)?);
    load(&mut body, MSR).ok()?;
    body.constant(1 << 14).ok()?;
    body.bytes(&[0x71, 0x45, 0x45]).ok()?; // user mode
    // A forced call with a pre-existing fault must retain the original
    // path. A new helper could consume it at an earlier instruction.
    load(&mut body, crate::word_state::EXCEPTIONS).ok()?;
    body.constant(0xa8).ok()?;
    body.bytes(&[0x71, 0x45, 0x71, 4, 0x40]).ok()?;
    let mut charged = 0;
    for (i, call) in calls.get_mut(..count)?.iter_mut().enumerate() {
        charged += cost(&words[i]);
        crate::word_state::interpret(&mut body, pc + i as u32 * 4, words[i], charged as i32, call)
            .ok()?;
        *call += code.length as u32;
    }
    // The interpreter always takes a program exception on this GQR
    // read. Never restart a partially executed prefix in the original.
    body.bytes(&[0x00, 0x0b]).ok()?;
    code.length += body.len();
    code.calls = count;
    Some(code)
}

fn fast_path(path: &RegisterSave, cycles: u32, scratch: &mut [u8]) -> Option<RegisterSaveCode> {
    if !(1..=4096).contains(&cycles) {
        return None;
    }
    let mut body = Body::new(scratch);
    body.bytes(&[2, 0x40]).ok()?; // block $original
    admission(&mut body, path).ok()?;
    let hot = body.len();
    body.bytes(&[0x41]).ok()?;
    let heap = body.len();
    body.bytes(PAD).ok()?;
    body.bytes(&[0x20, BASE, 0x6a, 0x21, BASE]).ok()?;
    save(&mut body, path).ok()?;
    finish_return(&mut body, cycles as i32).ok()?;
    Some(RegisterSaveCode {
        length: body.len(),
        heap,
        hot,
        fallback: body.len(),
        locals: 2,
        calls: 0,
    })
}

fn admission(body: &mut Body<'_>, path: &RegisterSave) -> Result {
    guards(body)?;
    load(body, MSR)?;
    body.constant(1 << 14)?; // MSR.PR: mfmsr can trap in user mode.
    body.bytes(&[0x71, 0x0d, 0])?;

    // The guest addition wraps. Bias it by -0x80000000 to select only
    // cached MEM1. Rotating a misaligned offset right by two puts a one
    // above bit 29, so the unsigned bound rejects it as well.
    load(body, slot(path.base()))?;
    body.bytes(&[0x22, RAW])?;
    body.constant(path.minimum() ^ i32::MIN)?;
    body.bytes(&[0x6a, 0x22, BASE, 0x41, 2, 0x78])?;
    body.constant(((MEM1_BYTES - path.span()) / 4) as i32)?;
    body.bytes(&[0x4b, 0x0d, 0]) // i32.gt_u, br_if $original
}

fn registers(mask: u32) -> impl Iterator<Item = u8> {
    (0..32).filter(move |&r| mask & (1 << r) != 0)
}

fn save(body: &mut Body<'_>, path: &RegisterSave) -> Result {
    for reg in registers(path.gpr_inputs()) {
        if reg == path.base().index() {
            body.bytes(&[0x20, RAW])?; // already loaded by the guard
        } else {
            load(body, 20 + 4 * u32::from(reg))?;
        }
        body.bytes(&[0x21, GPR + reg])?;
    }
    for &op in path.operations() {
        match op {
            SaveOp::Store {
                source,
                displacement,
                multiple,
                ..
            } => {
                let first = source.index();
                let end = if multiple { 32 } else { first + 1 };
                // The plan proves all displacements relative to BASE lie
                // inside the checked span, including the last stmw word.
                let start = (i32::from(displacement) - path.minimum()) as u32;
                for reg in first..end {
                    body.bytes(&[0x20, BASE, 0x20, GPR + reg])?;
                    swap_word(body, RAW)?;
                    body.memory(0x36, 2, start + 4 * u32::from(reg - first))?;
                }
            }
            SaveOp::Read {
                destination,
                source,
            } => {
                match source {
                    SaveSource::Cr => pack_cr(body)?,
                    SaveSource::Xer => pack_xer(body)?,
                    SaveSource::Lr => load(body, LR)?,
                    SaveSource::Ctr => load(body, CTR)?,
                    SaveSource::Msr => load(body, MSR)?,
                    SaveSource::Gqr(i) => load(body, GQR0 + 4 * u32::from(i))?,
                }
                body.bytes(&[0x21, GPR + destination.index()])?;
            }
            SaveOp::AddImmediate(add) => {
                body.constant(i32::from(add.immediate))?;
                if let Some(source) = add.source {
                    body.bytes(&[0x20, GPR + source.index(), 0x6a])?;
                }
                body.bytes(&[0x21, GPR + add.destination.index()])?;
            }
            SaveOp::Return => break,
        }
    }
    for reg in registers(path.gpr_outputs()) {
        body.bytes(&[0x20, 0, 0x20, GPR + reg])?;
        body.memory(0x36, 2, 20 + 4 * u32::from(reg))?;
    }
    Ok(())
}

// PowerPC::ConditionRegister::GetField reads the lazy i64 directly.
// LT and SO are bits 62 and 59, EQ tests the low word only, and GT
// compares the entire signed value. Field zero is the highest nibble.
fn pack_cr(body: &mut Body<'_>) -> Result {
    for i in 0..8 {
        if i != 0 {
            body.bytes(&[0x41, 4, 0x74])?; // shift previous nibbles
        }
        body.bytes(&[0x20, 0])?;
        body.memory(0x29, 3, CR + 8 * i)?;
        body.bytes(&[0x22, FIELD, 0x42, 59, 0x88, 0xa7, 0x41, 9, 0x71])?;
        body.bytes(&[0x20, FIELD, 0xa7, 0x45, 0x41, 1, 0x74, 0x72])?;
        body.bytes(&[0x20, FIELD, 0x42, 0, 0x55, 0x41, 2, 0x74, 0x72])?;
        if i != 0 {
            body.bytes(&[0x72])?;
        }
    }
    Ok(())
}

fn pack_xer(body: &mut Body<'_>) -> Result {
    body.bytes(&[0x20, 0])?;
    body.memory(0x2f, 1, XER_STRING)?; // i32.load16_u
    for (offset, shift) in [(XER_CA, 29), (XER_SO_OV, 30)] {
        body.bytes(&[0x20, 0])?;
        body.memory(0x2d, 0, offset)?;
        body.bytes(&[0x41, shift, 0x74, 0x72])?;
    }
    Ok(())
}
