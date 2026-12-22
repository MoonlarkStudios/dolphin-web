// SPDX-License-Identifier: GPL-2.0-or-later
use core::error::Error;
use core::fmt::{self, Display, Formatter};

/// Reason to leave a candidate on Dolphin's ordinary execution path.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum DecodeError {
    /// The first instruction does not start on a four-byte boundary.
    UnalignedEntry,
    /// The source range or a branch destination wraps the address space.
    AddressOverflow,
    /// An opcode or branch option falls outside the supported region shape.
    UnsupportedInstruction,
    /// A branch destination lies inside the region.
    InternalTarget,
}

impl Display for DecodeError {
    fn fmt(&self, f: &mut Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::UnalignedEntry => "unaligned region entry",
            Self::AddressOverflow => "region address wraps",
            Self::UnsupportedInstruction => "unsupported region instruction",
            Self::InternalTarget => "branch targets the region itself",
        })
    }
}

impl Error for DecodeError {}
