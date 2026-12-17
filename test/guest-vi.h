// SPDX-License-Identifier: GPL-2.0-or-later
// CPU-only in the unmatched diagnostic. Keep order even when CoreTiming
// assigns several events the same guest tick. No framebuffer addresses.
#pragma once
#include <array>
#include <cstdint>
#include "guest-replay.h"

namespace guest_vi {
using Word = std::uint32_t;
using Tick = std::uint64_t;

enum Event : Word {
  Scan, ViInterrupt, FinishInterrupt, FinishAck, XfbWrite, TokenInterrupt, TokenAck,
  TokenDelivery, FinishDelivery, TokenMasked, FinishMasked, PollingToken, EventCount
};

struct Trace {
  static constexpr Word fields = guest_replay::periods * guest_replay::period;
  // Allow bursts of completion tokens. One global bound for the complete
  // replay (under 3 MiB) rather than a limit on any individual field.
  static constexpr Word capacity = 128 * (fields + guest_replay::warmup);
  using Entry = std::array<Word, 3>;
  std::array<Entry, capacity> entries{};
  Tick previous{};
  Word vi{}, used{}, start{}, stop{};
  bool failed{};

  void restore() {
    vi = used = start = stop = 0;
    failed = false;
  }

  void record(Event event, Tick ticks) {
    if (!vi || failed) return;
    if (used == capacity || ticks < previous || ticks - previous > UINT32_MAX) {
      failed = true;
      return;
    }
    entries[used++] = {vi + 1, event, Word(ticks - previous)};
  }

  // Count the CPU-side latch even when the PE control register masks
  // the interrupt or the PI cause is still high from an earlier request.
  void deliver(bool token, bool enabled, Tick ticks) {
    record(token ? TokenDelivery : FinishDelivery, ticks);
    if (!enabled) record(token ? TokenMasked : FinishMasked, ticks);
  }

  void scanout(Word id, Tick ticks) {
    record(Scan, ticks);
    previous = ticks;
    vi = id;
    stop = used;
  }

  // VI end may follow output much later. Keep the events after the last
  // warmup scanout, even when they precede the warmup end callback.
  void begin() { start = stop; }
  Word words() const { return failed ? 0 : 3 * (stop - start); }
};

inline Trace trace;
}  // namespace guest_vi
