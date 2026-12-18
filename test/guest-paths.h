// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once
#include <bitset>
#include <cstdint>

namespace guest_census {
using Mask = std::uint32_t;
inline unsigned size(Mask mask) { return std::bitset<32>(mask).count(); }
inline Mask mask_of(const bool (&flags)[32]) {
  Mask result = 0;
  for (unsigned i = 0; i < 32; ++i)
    if (flags[i]) result |= Mask{1} << i;
  return result;
}

struct Registers {
  Mask present = 0, loaded = 0, dirty = 0;
  bool valid() const { return !((loaded | dirty) & ~present); }
};

// These counters only advance. Snapshot them before executing the source,
// so an interpreted tail or a previous scanner cannot poison the next edge.
struct Helpers {
  std::uint64_t memory = 0, other = 0, fma = 0;
};
inline thread_local Helpers helpers;

struct Boundary {
  Helpers before = helpers;
  bool mode = true;
  bool pending = false;
  unsigned executed() const {
    return (before.memory != helpers.memory ? 1u : 0u) |
           (before.other != helpers.other ? 2u : 0u) |
           (before.fma != helpers.fma ? 4u : 0u);
  }
};

enum class Prediction { Miss, Wide, Hot };

// One per scanner invocation. Depth counts consecutive admissible edges,
// including a possible boundary between two adjacent chunks.
struct Cursor {
  unsigned observed = 0, predicted = 0, wide = 0;
  Mask resident = 0;
};

struct Paths {
  std::uint64_t linked = 0, memory = 0, other = 0, fma = 0, stateful = 0;
  std::uint64_t emittedMemory = 0, emittedStateful = 0;
  std::uint64_t mode = 0, pending = 0, cold = 0, admitted = 0;
  std::uint64_t hit = 0, any8 = 0, two = 0, four = 0, eight = 0;
  std::uint64_t any4 = 0, wideHit = 0, wide4 = 0, wide8 = 0;
  std::uint64_t starts = 0, reach4 = 0, reach8 = 0;
  std::uint64_t loads = 0, adjacent = 0, forwarded = 0, retained = 0;

  void observe(Cursor& cursor, const Boundary& edge, unsigned calls, Prediction prediction,
               Registers source, Registers target) {
    ++linked;
    emittedMemory += (calls & 1) != 0;
    emittedStateful += (calls & 3) != 0;
    const unsigned used = edge.executed();
    memory += (used & 1) != 0;
    other += (used & 2) != 0;
    fma += (used & 4) != 0;
    // Attribute each rejected edge exactly once, in priority order.
    if ((used & 3) || !edge.mode || edge.pending) {
      if (used & 3) ++stateful;
      else if (!edge.mode) ++mode;
      else ++pending;
      cursor = {};
      return;
    }
    ++admitted;
    if (calls & 3) ++cold;
    cursor.observed = (cursor.observed + 1) % 8;
    if (cursor.observed % 4) ++any4;
    if (cursor.observed) ++any8;
    if (prediction != Prediction::Miss) {
      ++wideHit;
      cursor.wide = (cursor.wide + 1) % 8;
      if (cursor.wide % 4) ++wide4;
      if (cursor.wide) ++wide8;
    } else {
      cursor.wide = 0;
    }
    if (prediction != Prediction::Hot) {
      cursor.predicted = 0;
      cursor.resident = 0;
      return;
    }
    ++hit;
    // With caps 2, 4 and 8, every Nth edge returns to the dispatcher.
    // The next edge starts a new path from the current target.
    cursor.predicted = (cursor.predicted + 1) % 8;
    if (cursor.predicted % 2) ++two;
    if (cursor.predicted % 4) ++four;
    if (!cursor.predicted) {
      cursor.resident = 0;
      return;
    }
    ++eight;
    starts += cursor.predicted == 1;
    reach4 += cursor.predicted == 3;
    reach8 += cursor.predicted == 7;
    cursor.resident |= source.present;
    loads += size(target.loaded);
    adjacent += size(target.loaded & source.present);
    forwarded += size(target.loaded & source.dirty);
    retained += size(target.loaded & cursor.resident);
  }
};
}  // namespace guest_census
