// SPDX-License-Identifier: GPL-2.0-or-later
//! Compile a guarded restore inside one entry of a multi-entry dispatch.

use dolphin_web_compiler::CapacityError;
use powerpc_ir::{RestoreOp, RestoreTarget};
use region_optimizer::RegisterRestore;

use crate::body::Body;
use crate::fragment::{CR, slot};
use crate::paired_guard::GQR0;
use crate::word_state::{EXCEPTIONS, LR, MSR, PAD, guards, interpret, load, swap_word};

#[cfg(test)]
#[path = "register_restore_tests.rs"]
mod tests;

type Result = core::result::Result<(), CapacityError>;

const MEM1_BYTES: u32 = 24 << 20;
const CTR: u32 = LR + 4;
const BASE: u8 = 1;
const RAW: u8 = 2;
const VALUE: u8 = 3;
const VECTOR: u8 = 59;

/// Offsets relative to the prefix preceding the original expression.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct RegisterRestoreCode {
    /// Number of initialized bytes in scratch.
    pub length: usize,
    /// First byte of the padded signed immediate for the RAM base.
    pub heap: usize,
    /// Start of the fast path after all admission checks.
    pub hot: usize,
    /// First instruction after the inner block, including the privilege check.
    pub fallback: usize,
    /// Number of interpreter import offsets initialized in the call buffer.
    pub calls: usize,
}

/// Restore registers under one cached MEM1 guard, preserving guest read order.
///
/// The host must verify the entry, all operations and the charge against
/// Dolphin's original and lowered bodies. Require the pinned state layout,
/// standard MEM1 mapping, and private CPU state disjoint from guest RAM.
/// Scratch locals 1–3 and 59 must be dead on entry and at the join. No
/// successor may rely on GPR locals surviving the original publication.
///
/// Append the original balanced expression through its dirty GPR stores,
/// then an `end` closing the outer block. Keep the original NPC assignment,
/// cycle charge and dispatch after that join. Bind every returned call to
/// Dolphin's interpreter. Discard partial output on refusal.
pub fn emit_register_restore(
    words: &[u32],
    pc: u32,
    cycles: u32,
    simd: bool,
    scratch: &mut [u8],
    calls: &mut [u32],
) -> Option<RegisterRestoreCode> {
    let path = RegisterRestore::plan(words)?;
    pc.checked_add(4 * words.len() as u32)?;
    if !pc.is_multiple_of(4) || path.cycles() != cycles {
        return None;
    }
    let calls = calls.get_mut(..path.interpreter_count())?;
    let mut body = Body::new(scratch);
    body.bytes(&[2, 0x40, 2, 0x40]).ok()?; // block $done, block $original
    admission(&mut body, &path).ok()?;
    let hot = body.len();
    body.bytes(&[0x41]).ok()?;
    let heap = body.len();
    body.bytes(PAD).ok()?;
    body.bytes(&[0x20, BASE, 0x6a, 0x21, BASE]).ok()?;
    restore(&mut body, &path, simd).ok()?;
    body.bytes(&[0x0c, 1, 0x0b]).ok()?; // br $done, end $original
    let fallback = body.len();
    user_mode(&mut body, &path, words, pc, calls).ok()?;
    Some(RegisterRestoreCode {
        length: body.len(),
        heap,
        hot,
        fallback,
        calls: calls.len(),
    })
}

fn admission(body: &mut Body<'_>, path: &RegisterRestore) -> Result {
    guards(body)?;
    load(body, MSR)?;
    body.constant(1 << 14)?; // MSR.PR
    body.bytes(&[0x71, 0x0d, 0])?;

    // Add modulo 2^32 and bias the lowest EA into the cached view. Rotate
    // misalignment into the high bits so the unsigned range check fails.
    load(body, slot(path.base()))?;
    body.constant(path.minimum() ^ i32::MIN)?;
    body.bytes(&[0x6a, 0x22, BASE, 0x41, 2, 0x78])?;
    body.constant(((MEM1_BYTES - path.span()) / 4) as i32)?;
    body.bytes(&[0x4b, 0x0d, 0])
}

fn restore(body: &mut Body<'_>, path: &RegisterRestore, simd: bool) -> Result {
    // No helper, branch or fault can observe an intermediate GPR. Keep
    // the temporary live through each consumer, publishing its final load.
    for &op in path.operations() {
        match op {
            RestoreOp::Load {
                destination,
                displacement,
                multiple,
                ..
            } => {
                let offset = (i32::from(displacement) - path.minimum()) as u32;
                if multiple {
                    let count = 32 - u32::from(destination.index());
                    load_multiple(body, slot(destination), offset, count, simd)?;
                } else {
                    read_word(body, offset)?;
                    body.bytes(&[0x21, VALUE])?;
                }
            }
            RestoreOp::Write { target, .. } => match target {
                RestoreTarget::Cr(mask) => write_cr(body, mask)?,
                RestoreTarget::Lr => publish(body, LR)?,
                RestoreTarget::Ctr => publish(body, CTR)?,
                RestoreTarget::Gqr(index) => publish(body, GQR0 + 4 * u32::from(index))?,
            },
        }
    }
    publish(body, slot(path.temporary()))
}

fn publish(body: &mut Body<'_>, offset: u32) -> Result {
    body.bytes(&[0x20, 0, 0x20, VALUE])?;
    body.memory(0x36, 2, offset)
}

fn read_word(body: &mut Body<'_>, offset: u32) -> Result {
    body.bytes(&[0x20, BASE])?;
    body.load_word(offset)?;
    swap_word(body, RAW)
}

fn load_multiple(body: &mut Body<'_>, slot: u32, offset: u32, count: u32, simd: bool) -> Result {
    let packed = if simd { count / 4 * 4 } else { 0 };
    for i in (0..packed).step_by(4) {
        load_four(body, slot + 4 * i, offset + 4 * i)?;
    }
    for i in packed..count {
        body.bytes(&[0x20, 0])?;
        read_word(body, offset + 4 * i)?;
        body.memory(0x36, 2, slot + 4 * i)?;
    }
    Ok(())
}

// Keep four independent guest word reads, even when aligned. Only the
// destination in the private GPR array uses a 16-byte memory operation.
fn load_four(body: &mut Body<'_>, slot: u32, offset: u32) -> Result {
    body.bytes(&[0x20, 0])?;
    for _ in 0..4 {
        body.bytes(&[0x20, BASE])?;
    }
    body.bytes(&[0xfd])?;
    body.memory(0x5c, 2, offset)?; // v128.load32_zero
    for lane in 1..4 {
        body.bytes(&[0xfd])?;
        body.memory(0x56, 2, offset + 4 * u32::from(lane))?; // v128.load32_lane
        body.bytes(&[lane])?;
    }
    body.bytes(&[0x22, VECTOR, 0x20, VECTOR])?;
    body.bytes(&[
        0xfd, 0x0d, 3, 2, 1, 0, 7, 6, 5, 4, 11, 10, 9, 8, 15, 14, 13, 12,
    ])?;
    body.bytes(&[0xfd])?;
    body.memory(0x0b, 2, slot)
}

// Match ConditionRegister::PPCToInternal exactly. The low word is !EQ.
// The high word has bit zero set, SO at 27, LT at 30 and !GT at 31.
// Each mask below selects only its own nibble, even without truncating RAW.
fn write_cr(body: &mut Body<'_>, mask: u8) -> Result {
    for field in 0..8 {
        if mask & (0x80 >> field) == 0 {
            continue;
        }
        let slot = CR + 8 * field;
        body.bytes(&[0x20, 0, 0x20, VALUE])?;
        if field != 7 {
            body.bytes(&[0x41, 28 - 4 * field as u8, 0x76])?;
        }
        body.bytes(&[0x22, RAW, 0x41, 2, 0x71, 0x45])?;
        body.memory(0x36, 2, slot)?;
        body.bytes(&[0x20, 0, 0x20, RAW, 0x41, 9, 0x71, 0x41, 27, 0x74])?;
        body.bytes(&[0x20, RAW, 0x41, 4, 0x71, 0x41, 29, 0x74, 0x72])?;
        body.constant(i32::MIN | 1)?;
        body.bytes(&[0x73])?;
        body.memory(0x36, 2, slot + 4)?;
    }
    Ok(())
}

// The C++ direct GQR write omits its privilege check. Interpret through
// the first such write so an earlier fault wins and downcount is precise.
// A pending exception still belongs to the original expression.
fn user_mode(
    body: &mut Body<'_>,
    path: &RegisterRestore,
    words: &[u32],
    pc: u32,
    calls: &mut [u32],
) -> Result {
    load(body, MSR)?;
    body.constant(1 << 14)?;
    body.bytes(&[0x71, 0x45, 0x45])?; // normalize PR to a boolean
    load(body, EXCEPTIONS)?;
    body.constant(0xa8)?;
    body.bytes(&[0x71, 0x45, 0x71, 4, 0x40])?;
    let mut charged = 0;
    for (i, call) in calls.iter_mut().enumerate() {
        charged += path.operations()[i].cycles();
        interpret(body, pc + 4 * i as u32, words[i], charged as i32, call)?;
    }
    // The GQR write always halts in user mode. Never replay a partial restore.
    body.bytes(&[0x00, 0x0b])
}
