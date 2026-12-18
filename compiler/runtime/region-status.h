// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once
// A completed exception return always ends the current region. Nested
// compiled calls must propagate this code to the interpreter boundary.
namespace guest_rfi {
constexpr int Completed = 9;
}
