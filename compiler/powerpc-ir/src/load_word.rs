// SPDX-License-Identifier: GPL-2.0-or-later
use crate::Register;

/// A D-form `lwz` that writes only the loaded word to the destination.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct LoadWord {
    /// Register that receives the loaded word, including register zero.
    pub destination: Register,
    /// Base register, or literal zero when the RA field is zero.
    pub source: Option<Register>,
    /// Signed byte offset added to the base to form the effective address.
    pub displacement: i16,
}
