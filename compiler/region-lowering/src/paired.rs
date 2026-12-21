// SPDX-License-Identifier: GPL-2.0-or-later
//! Confirm the outer control flow for a direct paired return.

use crate::decode::instructions;
use crate::dispatch::Dispatch;

const JUMP: &[u8] = &[0x20, 0, 0x12, 0x80, 0x80, 0x80, 0x80, 0];
// flush_frame on wasm32: pc, npc and downcount.
const FLUSH: &[u8] = &[
    0x20, 0, 0x20, 56, 0x36, 2, 0, 0x20, 0, 0x20, 56, 0x36, 2, 4, 0x20, 0, 0x20, 58, 0x36, 2, 0xf0,
    5,
];

// The standalone direct function reads the same region_call_depth
// field as the incoming body. Reject any change to the return protocol.
fn return_protocol(tail: &[u8]) -> Option<()> {
    let tail = tail.strip_prefix(FLUSH)?;
    let tail = tail.strip_prefix(&[
        0x20, 63, 0x20, 0, 0x28, 2, 0xa0, 0x91, 5, // returning, load depth at 84128
        0x41, 0, 0x47, 0x71, 4, 0x40, 0x41, 3, 0x0f, 0x0b,
    ])?;
    let tail = tail.strip_prefix(JUMP)?.strip_prefix(&[0x0b, 0x0b])?;
    (tail.strip_prefix(FLUSH)? == [0x41, 0, 0x0b]).then_some(())
}

/// Publish two pairs: (sole PC, start) and (charge, original charge site).
/// A direct prefix will sit inside $D, $L and $X with no intervening label.
/// All original instructions, including the fallback, stay in place.
pub fn paired_slot(code: &[u8], out: &mut [u32]) -> Option<usize> {
    let head = Dispatch::parse(code)?;
    // The generic dispatch reader permits aligned state offsets for multiple
    // builds. The generated prefix addresses one exact PowerPCState layout.
    const FRAME: &[u8] = &[
        2, 0x7f, // returning and FP off, no saved MSR
        0x20, 0, 0x2d, 0, 0xf5, 5, 0x41, 2, 0x71, 4, 0x40, 0x41, 1, 0x0f, 0x0b, // SO
        0x20, 0, 0x28, 2, 0, 0x21, 56, 0x20, 0, 0x28, 2, 0, 0x21, 57, // PC and NPC
        0x20, 0, 0x28, 2, 0xf0, 5, 0x21, 58, // downcount
        0x20, 0, 0x28, 2, 0xe0, 5, // MSR at 736
    ];
    if head.len() != 1 || !head.requires_fp(0) || !code.get(17..)?.starts_with(FRAME) {
        return None;
    }
    let mut depth = 1usize;
    let mut charge = None;
    let mut at_entry = false;
    let mut ops = instructions(code)?;
    while let Some(op) = ops.next() {
        let op = op.ok()?;
        if op.start == head.body_start() {
            at_entry = depth == 4;
        }
        if at_entry
            && depth == 4
            && op.opcode == 0x20
            && op.argument == 57
            && code[op.end..].starts_with(&[0x21, 56, 0x20, 58, 0x41])
        {
            let cycles = ops.clone().nth(2)?.ok()?;
            if cycles.opcode != 0x41
                || !(1..=256).contains(&cycles.argument)
                || !code[cycles.end..].starts_with(&[
                    0x6b, 0x22, 58, 0x41, 0, 0x4c, 0x0d, 2, // budget, br_if $X
                    0x41, 1, 0x21, 63, 0x0c, 1, 0x0b, // returning, br $L, end $D
                ])
                || charge.is_some()
            {
                return None;
            }
            return_protocol(code.get(cycles.end + 15..)?)?;
            charge = Some((cycles.argument, op.start as u32));
        }
        match op.opcode {
            2..=4 => depth += 1,
            0x0b => depth = depth.checked_sub(1)?,
            _ => {}
        }
    }
    let (cycles, end) = charge?;
    if depth != 0 || !at_entry || end as usize <= head.body_start() {
        return None;
    }
    out.get_mut(..4)?
        .copy_from_slice(&[head.entries()[0], head.body_start() as u32, cycles, end]);
    Some(2)
}
