// SPDX-License-Identifier: GPL-2.0-or-later
use super::RegisterRun;

const BLR: u32 = 0x4e80_0020;

// Index by register so each suffix includes its own final return.
fn instructions(opcode: u32) -> [u32; 33] {
    let mut words = [BLR; 33];
    for (index, word) in words[..32].iter_mut().enumerate() {
        let register = index as u32;
        let displacement = 0xff80 + 4 * register;
        *word = (opcode << 26) | (register << 21) | (11 << 16) | displacement;
    }
    words
}

#[test]
fn accepts_every_suffix_and_nonempty_split_in_both_directions() {
    for opcode in [32, 36] {
        let words = instructions(opcode);
        for first in 14..=30 {
            let accesses = 32 - first;
            for singles in 1..accesses {
                let run = RegisterRun::plan(&words[first..], singles).unwrap();
                assert_eq!(run.first(), first as u8);
                assert_eq!(run.words(), accesses as u8);
                assert_eq!(run.displacement(), -4 * accesses as i32);
                assert_eq!(run.stores(), opcode == 36);
                assert_eq!(run.singles(), singles as u8);
                assert_eq!(run.cycles(), accesses as u32 + 1);
            }
        }
    }
}

#[test]
fn requires_at_least_one_prefix_and_one_access_in_the_final_block() {
    let words = instructions(32);
    for first in 0..=13 {
        assert!(RegisterRun::plan(&words[first..], 1).is_none());
    }
    for first in 14..=32 {
        for singles in [0, 32 - first, 33 - first, usize::MAX] {
            assert!(RegisterRun::plan(&words[first..], singles).is_none());
        }
    }
    assert!(RegisterRun::plan(&[], 1).is_none());
    assert!(RegisterRun::plan(&words[31..], 1).is_none());
    assert!(RegisterRun::plan(&words[14..32], 1).is_none());
}

#[test]
fn checks_every_bit_of_each_access_and_the_exact_return() {
    for opcode in [32, 36] {
        let mut words = instructions(opcode);
        for index in 14..=32 {
            for bit in 0..32 {
                words[index] ^= 1 << bit;
                assert!(RegisterRun::plan(&words[14..], 9).is_none());
                words[index] ^= 1 << bit;
            }
        }
    }
}

#[test]
fn rejects_update_forms_even_when_all_accesses_agree() {
    for opcode in [33, 37, 46, 47] {
        assert!(RegisterRun::plan(&instructions(opcode)[14..], 1).is_none());
    }
}

#[test]
fn rejects_shifted_runs_and_early_returns_on_either_side_of_the_split() {
    for opcode in [32, 36] {
        let words = instructions(opcode);
        for run in [
            [words[28], words[29], words[30], BLR],
            [words[28], words[30], words[31], BLR],
            [words[29], words[29], words[31], BLR],
            [words[29], words[31], words[30], BLR],
            [words[11], words[30], words[31], BLR],
            [BLR, words[30], words[31], BLR],
            [words[29], BLR, words[31], BLR],
        ] {
            for split in [1, 2] {
                assert!(RegisterRun::plan(&run, split).is_none());
            }
        }
    }
}
