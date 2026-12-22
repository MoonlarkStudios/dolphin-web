// SPDX-License-Identifier: GPL-2.0-or-later
//! A two-entry integer function with a private original C++ implementation.

use dolphin_web_compiler::CapacityError;
use powerpc_ir::{LoadWord, Register, WordReturn};

use crate::body::Body;
use crate::fragment::slot;
use crate::word_state::{
    CALL_DEPTH, DOWNCOUNT, LR, NPC, PAD, PC, guards, lazy_cr, load, swap_word,
};

#[cfg(test)]
#[path = "word_return_tests.rs"]
mod tests;

type Result<T = ()> = core::result::Result<T, CapacityError>;

// Local zero is the state pointer. Both checked offsets become the
// corresponding loaded values after the last possible memory refusal.
const NEXT: u8 = 1;
const BUDGET: u8 = 2;
const RETURN: u8 = 3;
const RAM: u8 = 4;
const FIRST: u8 = 5;
const SECOND: u8 = 6;
const RAW: u8 = 7;
const REPEATED: u8 = 8;
const DIFF: u8 = 9;

/// Offsets in a complete unassembled Wasm function body.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct WordReturnCode {
    /// Number of bytes in the output.
    pub length: usize,
    /// First byte of the padded signed RAM base immediate.
    pub heap: usize,
    /// First byte of the padded tail call to the private original.
    pub delegate: usize,
    /// First block, after entry and memory guards.
    pub hot: usize,
    /// Second block, on either direct entry or fallthrough.
    pub second: usize,
    /// Entry refusal only. A completed depth-zero return skips this site.
    pub fallback: usize,
}

/// Emit a public `(state: i32) -> i32` fragment. The host verifies the
/// pinned layout and two-entry dispatch map, then links RAM and the intact
/// private C++ body. The enclosing region runtime owns mode admission,
/// standard MEM1 mappings and invalidation. No FPU is needed.
///
/// Returns `None` for invalid code addresses or insufficient space.
/// Discard any partial output on refusal.
pub fn emit_word_return(path: &WordReturn, pc: u32, scratch: &mut [u8]) -> Option<WordReturnCode> {
    if pc & 3 != 0 {
        return None;
    }
    pc.checked_add(24)?;
    write(&mut Body::new(scratch), path, pc).ok()
}

fn write(body: &mut Body<'_>, path: &WordReturn, pc: u32) -> Result<WordReturnCode> {
    let next = (pc + 16) as i32;
    body.bytes(&[2, 8, 0x7f, 1, 0x7e])?; // eight i32s and one i64
    body.bytes(&[2, 0x40, 2, 0x40])?; // $delegate, $fallback
    guards(body)?;
    load(body, PC)?;
    body.bytes(&[0x21, NEXT])?;
    load(body, DOWNCOUNT)?;
    body.bytes(&[0x21, BUDGET])?;
    load(body, LR)?;
    body.bytes(&[0x41, 0x7c, 0x71, 0x21, RETURN])?; // LR & ~3
    body.bytes(&[0x41])?;
    let heap = body.len();
    body.bytes(PAD)?;
    body.bytes(&[0x21, RAM])?;
    body.bytes(&[2, 0x40, 2, 0x40, 3, 0x40])?; // $memory_miss, $done, loop $repeat
    body.bytes(&[2, 0x40, 2, 0x40])?; // $return, $second

    // Both direct entries are valid. A return to the first block may
    // see updated bases, so retry both guards on every iteration.
    body.bytes(&[0x20, NEXT])?;
    body.constant(next)?;
    body.bytes(&[0x46, 0x0d, 0])?; // br_if $second
    body.bytes(&[0x20, NEXT])?;
    body.constant(pc as i32)?;
    body.bytes(&[0x47, 0x0d, 5])?; // unknown PC to $fallback
    let [a, b] = path.loads();
    address(body, a, FIRST)?;
    address(body, b, SECOND)?;
    let hot = body.len();
    read(body, a, FIRST)?;
    read(body, b, SECOND)?;
    compare(body, path)?;
    charge(body, 4)?;
    body.bytes(&[0x20, DIFF, 0x50])?; // i64.eqz
    if !path.return_on_equal() {
        body.bytes(&[0x45])?;
    }
    body.bytes(&[0x0d, 1])?; // taken to $return

    // Fall straight through on a positive budget. Only expiry here
    // publishes the second entry without executing its add.
    body.constant(next)?;
    body.bytes(&[0x21, NEXT])?;
    exhausted(body)?;
    body.bytes(&[0x0d, 3, 0x0b])?; // br_if $done, end $second
    let second = body.len();
    let add = path.add();
    body.bytes(&[0x20, 0])?;
    sum(body, add.source, i32::from(add.immediate))?;
    body.memory(0x36, 2, slot(add.destination))?;
    charge(body, 2)?;
    body.bytes(&[0x0b, 0x20, RETURN, 0x21, NEXT])?; // end $return

    // Only a return to a local entry with time left can run more guest
    // code. Test depth after checking for those internal returns.
    for target in [pc as i32, next] {
        body.bytes(&[0x20, NEXT])?;
        body.constant(target)?;
        body.bytes(&[0x47])?;
    }
    body.bytes(&[0x71, 0x0d, 1])?; // external to $done
    exhausted(body)?;
    body.bytes(&[0x0d, 1, 0x41, 1, 0x21, REPEATED, 0x0c, 0])?;
    body.bytes(&[0x0b, 0x0b])?; // end $repeat, end $done
    publish(body)?;
    exhausted(body)?;
    body.bytes(&[4, 0x40, 0x41, 0, 0x0f, 0x0b])?;
    load(body, CALL_DEPTH)?;
    body.bytes(&[4, 0x40, 0x41, 3, 0x0f, 0x0b])?; // nested external return
    body.bytes(&[0x0c, 2, 0x0b])?; // br $delegate, end $memory_miss

    // A failed guard on re-entry must commit earlier work. On initial
    // refusal preserve even an incoming NPC different from the PC.
    body.bytes(&[0x20, REPEATED, 4, 0x40])?;
    publish(body)?;
    body.bytes(&[0x0b, 0x0b])?; // end if, end $fallback
    let fallback = body.len();
    // At depth zero an external PC misses both private entries. The
    // original dispatch tail therefore continues without replaying a load.
    body.bytes(&[0x0b, 0x20, 0, 0x12])?;
    let delegate = body.len();
    body.bytes(PAD)?;
    body.bytes(&[0x0b])?;
    Ok(WordReturnCode {
        length: body.len(),
        heap,
        delegate,
        hot,
        second,
        fallback,
    })
}

fn charge(body: &mut Body<'_>, cycles: u8) -> Result {
    body.bytes(&[0x20, BUDGET, 0x41, cycles, 0x6b, 0x21, BUDGET])
}

fn exhausted(body: &mut Body<'_>) -> Result {
    body.bytes(&[0x20, BUDGET, 0x41, 0, 0x4c]) // signed <= 0 after subtraction
}

fn publish(body: &mut Body<'_>) -> Result {
    for (offset, local) in [(PC, NEXT), (NPC, NEXT), (DOWNCOUNT, BUDGET)] {
        body.bytes(&[0x20, 0, 0x20, local])?;
        body.memory(0x36, 2, offset)?;
    }
    Ok(())
}

fn sum(body: &mut Body<'_>, base: Option<Register>, value: i32) -> Result {
    if let Some(base) = base {
        load(body, slot(base))?;
        if value != 0 {
            body.constant(value)?;
            body.bytes(&[0x6a])?;
        }
        Ok(())
    } else {
        body.constant(value)
    }
}

fn address(body: &mut Body<'_>, word: LoadWord, local: u8) -> Result {
    // Adding the sign bit flips it modulo 2^32. Fold the cached and
    // uncached MEM1 views and require the entire (possibly unaligned) word.
    sum(body, word.source, i32::from(word.displacement) ^ i32::MIN)?;
    body.constant(0xbfff_ffff_u32 as i32)?;
    body.bytes(&[0x71, 0x22, local])?;
    body.constant((24 << 20) - 4)?;
    body.bytes(&[0x4b, 0x0d, 4]) // i32.gt_u, br_if $memory_miss
}

fn read(body: &mut Body<'_>, word: LoadWord, local: u8) -> Result {
    body.bytes(&[0x20, 0, 0x20, RAM, 0x20, local, 0x6a])?;
    body.memory(0x28, 0, 0)?;
    swap_word(body, RAW)?;
    body.bytes(&[0x22, local])?;
    body.memory(0x36, 2, slot(word.destination))
}

fn compare(body: &mut Body<'_>, path: &WordReturn) -> Result {
    let [a, b] = path.loads();
    body.bytes(&[0x20, 0])?;
    for reg in path.operands() {
        // The second load wins if the destinations coincide.
        if reg == b.destination {
            body.bytes(&[0x20, SECOND])?;
        } else if reg == a.destination {
            body.bytes(&[0x20, FIRST])?;
        } else {
            load(body, slot(reg))?;
        }
        body.bytes(&[0xad])?; // unsigned word to i64
    }
    lazy_cr(body, DIFF, path.field())
}
