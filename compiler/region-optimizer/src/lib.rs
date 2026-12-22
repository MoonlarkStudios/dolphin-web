// SPDX-License-Identifier: GPL-2.0-or-later
//! Register flow for validated PowerPC regions. No guest state is read here.
#![no_std]
#![forbid(unsafe_code)]

mod paired;
mod plan;
mod register_restore;
mod register_run;
mod register_save;
mod scalar_prefix;
mod scalar_run;
mod scalar_span;
mod word_span;

pub use paired::PairedPath;
pub use plan::{Fallthrough, Plan};
pub use register_restore::RegisterRestore;
pub use register_run::RegisterRun;
pub use register_save::RegisterSave;
pub use scalar_prefix::{ScalarPrefix, ScalarRange};
pub use scalar_run::ScalarRun;
pub use scalar_span::ScalarSpan;
pub use word_span::WordSpan;
