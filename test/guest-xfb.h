// SPDX-License-Identifier: GPL-2.0-or-later
// Only the unmatched diagnostic records XFB destinations. Addresses stay in
// this process. Matching a base does not prove a full copy or changed pixels.
#pragma once
#include <array>
#include <cstdint>
#include "guest-replay.h"

namespace guest_xfb {
using Word = std::uint32_t;
using Chunk = std::uint64_t;
using Base = const std::uint8_t*;

struct Scanout {
  Word vi;
  Base base;
  // Bounds on the last submitted FIFO chunk at scanout. The video
  // thread decrements the pending distance before publishing consumption.
  Chunk lower, upper;
};
struct Copy {
  Base base;
  Chunk chunk;
};

enum Relation : Word {
  Missing,      // no matching copy in the observed window
  Queued,       // submitted by scanout, decoded after its swap
  Uncertain,    // FIFO publication raced the scanout sample
  Later,        // newer than the submitted work at scanout
  BySwap,       // already copied between the preceding and current swaps
  Same,         // next scanout kept the same base
  Tail          // final field has no following scanout
};

// No allocation, waiting or recycling on either thread. One CPU restore
// per fresh browser. The video thread publishes both copy and swap slots
// via the existing harness head. Read only through its last complete swap.
struct Trace {
  static constexpr Word fields = guest_replay::periods * guest_replay::period;
  static constexpr Word capacity = 4 * (fields + guest_replay::warmup);
  using Row = std::array<Word, 4>;
  std::array<Scanout, fields + 1> scans{};
  std::array<Copy, capacity> copies{};
  std::array<Chunk, capacity> consumed{};
  std::array<Row, fields> rows{};
  Word origin{};

  void copy(Word index, Base base, Chunk chunk) {
    if (index - origin < capacity) copies[index - origin] = {base, chunk};
  }

  // Skip unrelated destinations. A future copy of today's base can be
  // normal double buffering, so also classify the next different target
  // over the two adjacent swap intervals.
  Relation first(Base base, const Scanout& scan, Word start, Word at_swap, Word end) const {
    for (Word i = start; i < end; ++i) {
      if (copies[i].base != base) continue;
      if (i < at_swap) return BySwap;
      if (copies[i].chunk <= scan.lower) return Queued;
      if (copies[i].chunk <= scan.upper) return Uncertain;
      return Later;
    }
    return Missing;
  }

  bool finish(const Word* counts, Word end) {
    if (end <= fields || end > capacity || counts[end - 1] - origin > capacity) return false;
    const Word start = end - fields;
    const Word last = counts[end - 1] - origin;
    // Check every span before searching ahead, including the next swap.
    for (Word slot = start; slot < end; ++slot) {
      const Word begin = counts[slot - 1] - origin, stop = counts[slot] - origin;
      Chunk previous = consumed[slot - 1];
      if (begin > stop || stop > last) return false;
      for (Word i = begin; i < stop; ++i) {
        if (!copies[i].base || copies[i].chunk <= consumed[slot - 1] ||
            copies[i].chunk < previous) return false;
        previous = copies[i].chunk;
      }
      if (previous > consumed[slot]) return false;
    }
    for (Word i = 0; i < fields; ++i) {
      const auto& scan = scans[i + 1];
      if (!scan.vi || !scan.base || scan.upper < scan.lower) return false;
      const Word slot = start + i;
      const Word begin = counts[slot - 1] - origin, stop = counts[slot] - origin;
      Word matches = 0;
      for (Word j = begin; j < stop; ++j) matches += copies[j].base == scan.base;
      const auto after = first(scan.base, scan, stop, stop, last);
      Relation next = Tail;
      if (i + 1 < fields) {
        const auto base = scans[i + 2].base;
        next = base == scan.base ? Same : first(base, scan, begin, stop, counts[slot + 1] - origin);
      }
      rows[i] = {scan.vi, matches, after, next};
    }
    return true;
  }
};
}  // namespace guest_xfb
