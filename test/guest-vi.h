// SPDX-License-Identifier: GPL-2.0-or-later
// CPU-only in the unmatched diagnostic. Keep order even when CoreTiming
// assigns several events the same guest tick. No framebuffer addresses.
#pragma once
#include <array>
#include <atomic>
#include <cstdint>
#include "guest-replay.h"

namespace guest_vi {
using Word = std::uint32_t;
using Tick = std::uint64_t;

enum Event : Word {
  Scan, ViInterrupt, FinishInterrupt, FinishAck, XfbWrite, TokenInterrupt, TokenAck,
  TokenDelivery, FinishDelivery, TokenMasked, FinishMasked, PollingToken,
  TokenRead, TokenPoll, TokenReread, PostCopyDelivery, PostCopyRead, PostCopyAck,
  ViQueued, ViLatched, ViBoth, EventCount
};

// The first interrupt request after one or more XFB copies tags its PE
// batch. request() and take() already run under the token/finish mutex.
// VI samples the marker without locking. It publishes no other data.
// Coalescing can overwrite the token value before the guest reads it.
struct CopyToken {
  std::atomic<bool> copied{false}, queued{false};

  void restore() {
    copied.store(false, std::memory_order_relaxed);
    queued.store(false, std::memory_order_relaxed);
  }

  bool request() {
    if (!copied.exchange(false, std::memory_order_relaxed)) return false;
    queued.store(true, std::memory_order_relaxed);
    return true;
  }

  bool take() { return queued.exchange(false, std::memory_order_relaxed); }
};
inline CopyToken copy_token;

struct Trace {
  static constexpr Word fields = guest_replay::periods * guest_replay::period;
  // Allow bursts of completion tokens. One global bound for the complete
  // replay (under 3 MiB) rather than a limit on any individual field.
  static constexpr Word capacity = 128 * (fields + guest_replay::warmup);
  using Entry = std::array<Word, 3>;
  std::array<Entry, capacity> entries{};
  Tick previous{};
  Word vi{}, used{}, start{}, stop{};
  bool failed{}, post_copy{}, acknowledged{};

  void restore() {
    vi = used = start = stop = 0;
    failed = post_copy = acknowledged = false;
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
  void deliver(bool token, bool enabled, Tick ticks, bool tagged = false) {
    record(token ? TokenDelivery : FinishDelivery, ticks);
    if (!enabled) record(token ? TokenMasked : FinishMasked, ticks);
    if (token && tagged) {
      post_copy = true;
      record(PostCopyDelivery, ticks);
    }
  }

  // Acknowledge the whole latched batch, including any coalesced requests.
  void token_ack(Tick ticks) {
    record(TokenAck, ticks);
    if (post_copy) {
      acknowledged = true;
      record(PostCopyAck, ticks);
    }
    post_copy = false;
  }

  // Bound polling loops to the first read and first reread between
  // other traced events. No token value, address or PC enters the trace.
  void token_read(bool latched, Tick ticks) {
    const auto last = used ? entries[used - 1][1] : Scan;
    if (last == TokenReread) return;
    if (last == TokenRead || last == TokenPoll || last == PostCopyRead) {
      record(TokenReread, ticks);
      return;
    }
    record(latched ? TokenRead : TokenPoll, ticks);
    if (latched && post_copy) record(PostCopyRead, ticks);
  }

  void interrupt(bool queued, Tick ticks) {
    record(queued ? (post_copy ? ViBoth : ViQueued) :
                    (post_copy ? ViLatched : ViInterrupt), ticks);
  }

  void scanout(Word id, Tick ticks) {
    record(Scan, ticks);
    acknowledged = false;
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

// Implemented by the direct diagnostic in guest-pictures.h.
namespace guest_pictures {
void token_request(std::uint64_t chunk);
void predict_vi(std::uint64_t due, std::uint32_t half);
void vi_edge(std::uint64_t ticks);
}  // namespace guest_pictures
