// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once
#include <cstdint>

namespace guest_dispatch {
// Only the separate transition probe writes these counters. An entry is
// the first block of a chain. A miss ends the chain without executing a
// successor. A pair requires adjacent compiled callbacks across that edge.
struct Counts {
  std::uint64_t entries = 0, linked = 0, fallback = 0, misses = 0, pairs = 0;
  void transition(bool link, bool found, bool pair) {
    if (!found) {
      ++misses;
      return;
    }
    if (link) ++linked;
    else ++fallback;
    if (pair) ++pairs;
  }
};
inline thread_local Counts counts;
inline thread_local bool compiledExit = false;
}  // namespace guest_dispatch
