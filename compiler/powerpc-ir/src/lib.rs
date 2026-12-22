// SPDX-License-Identifier: GPL-2.0-or-later
//! Checked PowerPC blocks, regions and symbolic memory accesses.
//!
//! Decode once before comparing the ordinary and optimized execution paths.
//! The caller owns guest memory and supplies instructions in numeric form.
#![no_std]
#![forbid(unsafe_code)]

mod add_immediate;
mod call_region;
mod condition;
mod decode_error;
mod integer_block;
mod load_group;
mod load_word;
mod paired_region;
mod region;
mod register;
mod register_restore;
mod save_op;
mod scalar;
mod second;
#[cfg(test)]
mod tests;
mod vocabulary;
mod word_return;

pub use add_immediate::AddImmediate;
pub use call_region::{CallOp, CallRegion, CheckedRestore, Continuation};
pub use condition::Condition;
pub use decode_error::DecodeError;
pub use integer_block::{
    IntegerBlock, IntegerCompare, IntegerExit, IntegerKind, IntegerOp, Operand,
};
pub use load_group::LoadGroup;
pub use load_word::LoadWord;
pub use paired_region::{PairedAccess, PairedAccessKind, PairedRange, PairedRegion};
pub use region::{Address, Region};
pub use register::Register;
pub use register_restore::{RestoreOp, RestoreTarget};
pub use save_op::{SaveOp, SaveSource};
pub use scalar::{ScalarKind, ScalarOp};
pub use second::Second;
pub use vocabulary::{Vocabulary, classify};
pub use word_return::WordReturn;
