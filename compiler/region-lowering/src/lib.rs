// SPDX-License-Identifier: GPL-2.0-or-later
//! Post-process a private copy of a trusted Dolphin region before assembly.
//! The normal assembler and Wasm validator still have the final word.
#![no_std]
#![forbid(unsafe_code)]

mod access;
mod bases;
#[cfg(feature = "research")]
mod bias;
mod branches;
mod carry;
mod census;
#[cfg(feature = "research")]
mod cycle;
mod decode;
mod dispatch;
mod edge;
mod edits;
mod effects;
mod escape;
mod exits;
mod expression;
mod forward;
mod frame;
mod guards;
mod labels;
#[cfg(feature = "research")]
mod lanes;
mod load_group;
mod lower;
mod multi_entry;
mod paired;
mod paths;
#[cfg(feature = "research")]
mod register_restore;
mod registers;
mod repeat;
mod scalar;
mod scratch;
mod swap;
mod tables;
#[cfg(test)]
mod tests;
mod updates;
mod word;
mod word_return;
mod writer;

#[cfg(feature = "research")]
pub use bias::lower_bias;
pub use carry::{carry, register_copies};
pub use census::{census, loop_edges, word_runs};
#[cfg(feature = "research")]
pub use cycle::lower_cycle;
#[cfg(feature = "research")]
pub use edge::lower_deferred;
pub use edge::lower_edge;
pub use effects::effects;
pub use escape::lower_escape;
pub use exits::calls::paired_call_slot;
#[cfg(feature = "research")]
pub use exits::calls::private_return_slot;
pub use exits::{
    calls, register_save_slot, register_step_slot, return_inline, return_leaf, transfers,
};
pub use expression::{expression_census, expression_edges, expression_slots};
pub use labels::lower_forward;
#[cfg(feature = "research")]
pub use lanes::lower_lanes;
pub use load_group::expression_loads;
pub use lower::{
    BranchScan, Summary, lower, lower_branches, lower_branches_before_repeat, lower_guards,
    lower_tables,
};
pub use multi_entry::multi_entry;
pub use paired::paired_slot;
#[cfg(feature = "research")]
pub use register_restore::register_restore_slot;
pub use repeat::lower_repeat;
#[cfg(feature = "research")]
pub use scalar::scalar_run_slot;
pub use scalar::{ScalarSlot, scalar_guarded_slot, scalar_slot};
pub use swap::lower_swap;
#[cfg(feature = "research")]
pub use swap::{lower_all_swaps, lower_other_swaps};
pub use word::lower_word;
pub use word_return::word_return_slot;
