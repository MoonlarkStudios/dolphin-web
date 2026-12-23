// SPDX-License-Identifier: GPL-2.0-or-later
//! Lower a private copy of a pinned Dolphin fragment before assembly.
#![no_std]
#![forbid(unsafe_code)]

mod branches;
mod decode;
mod dispatch;
mod edits;
mod forward;
mod guards;
mod lower;
mod paired;
mod paths;
mod registers;
mod repeat;
mod tables;
mod updates;
mod writer;

#[cfg(test)]
mod tests;

pub use lower::{
    BranchScan, Summary, lower, lower_branches, lower_branches_before_repeat, lower_guards,
    lower_tables,
};
pub use paired::paired_slot;
pub use repeat::lower_repeat;
