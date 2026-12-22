// SPDX-License-Identifier: GPL-2.0-or-later
//! Recognize one cached D-form word access in a pinned, unassembled fragment.
//! The caller groups adjacent intervals with the same base. These offsets
//! describe candidate sites, not proof of which memory arm ran.

use crate::decode::{Instructions, Op};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct Access {
    pub(crate) start: usize,
    pub(crate) end: usize,
    pub(crate) base: u32,
    pub(crate) displacement: i32,
    pub(crate) register: u32,
    pub(crate) load: bool,
    pub(crate) guard: usize,
    pub(crate) memarg: usize,
    /// First byte of the padded helper call immediate.
    pub(crate) helper: usize,
}

/// Match the address calculation, direct path and helper fallback. Both
/// register numbers are Wasm locals. A load must leave the base unchanged.
pub(crate) fn access(code: &[u8], first: Op, rest: Instructions<'_>) -> Option<Access> {
    let base = first.argument;
    if first.opcode != 0x20 || !(9..40).contains(&base) {
        return None;
    }
    let mut input = Input {
        code,
        ops: rest,
        at: first.end,
    };
    let displacement = input.take(0x41)?.argument as i32;
    i16::try_from(displacement).ok()?;
    input.exact(&[0x6a, 0x21, 1])?; // EA = base + displacement
    let source = input.take(0x20)?.argument;
    let load = source == 0; // state pointer for the destination's store prefix
    if !load {
        input.exact(&[0x21, 2])?;
    }
    let guard = input.guard(load)?;
    if !load {
        input.swap()?;
        input.exact(&[0x21, 2])?;
    }
    // The assembler relocates the five-byte heap base. Offset alone
    // cannot identify its relocation kind or the imported helper's name.
    let heap = input.take(0x41)?;
    if heap.end - heap.start != 6 {
        return None;
    }
    input.exact(&[0x20, 3, 0x6a])?;
    if !load {
        input.exact(&[0x20, 2])?;
    }
    let memarg = input.at;
    if load {
        input.exact(&[0x28, 0, 0, 0x21, 2])?;
        input.swap()?;
    } else {
        input.exact(&[0x36, 0, 0])?;
    }
    let helper = input.fallback(load)?;
    let register = if load {
        let destination = input.take(0x21)?.argument;
        input.exact(&[0x1a])?; // discard the original state pointer
        if destination == base {
            return None;
        }
        destination
    } else {
        source
    };
    // lwzu has the same prefix, followed by an assignment of EA to RA.
    // stwu instead reads the store operand before computing the address.
    if !(8..40).contains(&register)
        || code
            .get(input.at..)?
            .starts_with(&[0x20, 0, 0x20, 1, 0x21, base as u8, 0x1a])
    {
        return None;
    }
    Some(Access {
        start: first.start,
        end: input.at,
        base,
        displacement,
        register,
        load,
        guard,
        memarg,
        helper,
    })
}

struct Input<'a> {
    code: &'a [u8],
    ops: Instructions<'a>,
    at: usize,
}

impl Input<'_> {
    fn take(&mut self, opcode: u8) -> Option<Op> {
        let op = self.ops.next()?.ok()?;
        if op.start != self.at || op.opcode != opcode {
            return None;
        }
        self.at = op.end;
        Some(op)
    }

    fn exact(&mut self, bytes: &[u8]) -> Option<()> {
        if !self.code.get(self.at..)?.starts_with(bytes) {
            return None;
        }
        let end = self.at + bytes.len();
        while self.at < end {
            self.at = self.ops.next()?.ok()?.end;
        }
        (self.at == end).then_some(())
    }

    fn guard(&mut self, load: bool) -> Option<usize> {
        // ((EA ^ 0x80000000) & 0xbfffffff) <= 24 MiB - 4, offset in local 3.
        self.exact(&[
            0x20, 1, 0x41, 0x80, 0x80, 0x80, 0x80, 0x78, 0x73, 0x41, 0xff, 0xff, 0xff, 0xff, 0x7b,
            0x71, 0x22, 3, 0x41, 0xfc, 0xff, 0xff, 0x0b, 0x4d,
        ])?;
        let guard = self.at;
        self.exact(&[0x04, if load { 0x7f } else { 0x40 }])?;
        Some(guard)
    }

    fn swap(&mut self) -> Option<()> {
        // Rotate local 2 both ways, mask alternate bytes and combine.
        self.exact(&[
            0x20, 2, 0x41, 8, 0x77, 0x41, 0xff, 0x81, 0xfc, 7, 0x71, 0x20, 2, 0x41, 8, 0x78, 0x41,
            0x80, 0xfe, 0x83, 0x78, 0x71, 0x72,
        ])
    }

    fn fallback(&mut self, load: bool) -> Option<usize> {
        self.exact(&[0x05, 0x20, 0, 0x20, 1])?;
        if !load {
            self.exact(&[0x20, 2])?;
        }
        // These integer helpers preserve GPRs. The fragment synchronizes
        // downcount around the call. Dirty GPRs flush at the block boundary.
        self.exact(&[0x20, 0, 0x20, 58])?;
        let store = self.take(0x36)?;
        self.exact(&[0x10, 0x80, 0x80, 0x80, 0x80, 0, 0x20, 0])?;
        let reload = self.take(0x28)?;
        if store.argument & 3 != 0
            || store.argument != reload.argument
            || self.code.get(store.start + 1) != Some(&2)
            || self.code.get(reload.start + 1) != Some(&2)
        {
            return None;
        }
        self.exact(&[0x21, 58, 0x0b])?;
        Some(store.end + 1) // skip the call opcode
    }
}

#[cfg(test)]
mod tests {
    use super::{Access, access};
    use crate::decode::instructions;

    const HEADER: &[u8] = &[1, 58, 0x7f];
    const ADDRESS: &[u8] = &[0x20, 9, 0x41, 0x7c, 0x6a, 0x21, 1]; // -4(r1)
    const VIEW: &[u8] = &[
        0x20, 1, 0x41, 0x80, 0x80, 0x80, 0x80, 0x78, 0x73, 0x41, 0xff, 0xff, 0xff, 0xff, 0x7b,
        0x71, 0x22, 3, 0x41, 0xfc, 0xff, 0xff, 0x0b, 0x4d,
    ];
    const HEAP: &[u8] = &[0x41, 0x80, 0x80, 0x80, 0x90, 0, 0x20, 3, 0x6a];
    const SWAP: &[u8] = &[
        0x20, 2, 0x41, 8, 0x77, 0x41, 0xff, 0x81, 0xfc, 7, 0x71, 0x20, 2, 0x41, 8, 0x78, 0x41,
        0x80, 0xfe, 0x83, 0x78, 0x71, 0x72,
    ];
    const CALL: &[u8] = &[
        0x20, 0, 0x20, 58, 0x36, 2, 0xf0, 5, 0x10, 0x80, 0x80, 0x80, 0x80, 0, 0x20, 0, 0x28, 2,
        0xf0, 5, 0x21, 58, 0x0b,
    ];

    fn first(code: &[u8]) -> Option<Access> {
        let mut ops = instructions(code)?;
        access(code, ops.next()?.ok()?, ops)
    }

    #[test]
    fn adjacent_load_and_store_exclude_the_final_dirty_flush() {
        let read = [
            ADDRESS,
            &[0x20, 0],
            VIEW,
            &[4, 0x7f],
            HEAP,
            &[0x28, 0, 0, 0x21, 2],
            SWAP,
            &[5, 0x20, 0, 0x20, 1],
            CALL,
            &[0x21, 8, 0x1a],
        ]
        .concat();
        let write = [
            ADDRESS,
            &[0x20, 9, 0x21, 2],
            VIEW,
            &[4, 0x40],
            SWAP,
            &[0x21, 2],
            HEAP,
            &[0x20, 2, 0x36, 0, 0, 5, 0x20, 0, 0x20, 1, 0x20, 2],
            CALL,
        ]
        .concat();
        let flush = &[0x20, 0, 0x20, 8, 0x36, 2, 20, 0x0b][..];
        let code = [HEADER, &read, &write, flush].concat();
        let load = first(&code).unwrap();
        assert!(load.load);
        assert_eq!((load.base, load.displacement, load.register), (9, -4, 8));
        assert_eq!((code[load.guard], code[load.memarg]), (4, 0x28));
        assert_eq!(load.end, HEADER.len() + read.len());
        let mut ops = instructions(&code).unwrap();
        let start = ops
            .find(|op| op.unwrap().start == load.end)
            .unwrap()
            .unwrap();
        let store = access(&code, start, ops).unwrap();
        assert!(!store.load);
        assert_eq!((store.base, store.displacement, store.register), (9, -4, 9));
        assert_eq!((code[store.guard], code[store.memarg]), (4, 0x36));
        assert_eq!(
            (store.start, store.end),
            (load.end, code.len() - flush.len())
        );
    }

    #[test]
    fn refuse_updates_changed_scratch_registers_and_truncation() {
        let code = [
            HEADER,
            ADDRESS,
            &[0x20, 0],
            VIEW,
            &[4, 0x7f],
            HEAP,
            &[0x28, 0, 0, 0x21, 2],
            SWAP,
            &[5, 0x20, 0, 0x20, 1],
            CALL,
            &[0x21, 10, 0x1a, 0x0b],
        ]
        .concat();
        let found = first(&code).unwrap();
        for end in 0..found.end {
            assert!(first(&code[..end]).is_none());
        }
        let update = [0x20, 0, 0x20, 1, 0x21, 9, 0x1a, 0x0b];
        assert!(first(&[&code[..found.end], &update].concat()).is_none());
        for (at, byte) in [
            (found.start + 1, 8),    // RA=0
            (found.guard - 7, 2),    // changed offset cache
            (found.guard + 1, 0x40), // wrong if result
            (found.memarg, 0x2f),    // halfword
            (found.memarg + 4, 3),   // changed swap input
            (found.end - 7, 6),      // inconsistent downcount slot
            (found.end - 2, 9),      // clobbers the shared base
        ] {
            let mut altered = code.clone();
            altered[at] = byte;
            assert!(first(&altered).is_none());
        }
    }
}
