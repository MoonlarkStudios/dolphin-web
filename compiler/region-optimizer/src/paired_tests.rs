// SPDX-License-Identifier: GPL-2.0-or-later
use super::PairedPath;

const LOAD: u32 = 0xe023_0000; // psq_l f1,0(r3)
const STORE: u32 = 0xf024_0000; // psq_st f1,0(r4)
const SAVE: u32 = 0xd821_0000; // stfd f1,0(r1)
const RESTORE: u32 = 0xc821_0000; // lfd f1,0(r1)
const MULTIPLY: u32 = 0x1021_0058; // ps_muls0 f1,f1,f1
const RETURN: u32 = 0x4e80_0020;

#[test]
fn preserves_memory_order_and_initializes_outputs_before_exits() {
    let words = [0x9421_fff0, SAVE, LOAD, STORE, RESTORE, 0x3821_0010, RETURN];
    let plan = PairedPath::plan(&words).unwrap();
    assert_eq!(plan.gpr_inputs(), 2);
    assert_eq!(plan.gpr_outputs(), 2);
    assert_eq!(plan.fpr_outputs(), 2);
    let ops = plan.region().accesses().iter().map(|access| access.op);
    assert!(ops.eq([0, 1, 2, 3, 4]));
    let words = [0x3880_0004, 0x9425_0008, LOAD, RETURN];
    let plan = PairedPath::plan(&words).unwrap();
    assert_eq!(plan.gpr_inputs(), 0b11_0010);
    assert_eq!(plan.gpr_outputs(), 0b11_0000);
}

#[test]
fn rejects_unproven_inputs_and_live_in_store_values() {
    assert!(PairedPath::plan(&[LOAD, MULTIPLY, STORE, RETURN]).is_some());
    for op in [
        MULTIPLY | (2 << 6),
        MULTIPLY | (2 << 16),
        MULTIPLY | (2 << 11) | 4,
    ] {
        assert!(PairedPath::plan(&[LOAD, op, RETURN]).is_none());
    }
    assert!(PairedPath::plan(&[STORE, RETURN]).is_none());
    assert!(PairedPath::plan(&[LOAD, SAVE, RESTORE, STORE, RETURN]).is_none());
    assert!(PairedPath::plan(&[LOAD, STORE, 0xe024_0004, RETURN]).is_some());
    assert!(PairedPath::plan(&[LOAD, STORE, 0x4e81_0020]).is_none());
    assert!(PairedPath::plan(&[SAVE, RESTORE, RETURN]).is_none());
}
