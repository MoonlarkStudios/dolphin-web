// SPDX-License-Identifier: GPL-2.0-or-later
//! Synchronous Wasm adapter for lowering one copied region fragment.
//!
//! The host supplies lengths and copies bytes and relocation offsets into
//! private stack storage. It must finish copying any published result before
//! returning. Neither callback may reenter the worker or retain a view.
//! Discard the instance if a callback throws or the Wasm call traps.
#![cfg_attr(target_arch = "wasm32", no_std)]

#[cfg(target_arch = "wasm32")]
mod exports;
