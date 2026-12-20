// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once
#include <array>
#include <atomic>
#include <cstddef>
#include <cstdint>

// Probe only. A tag identifies one accepted 256-sample window, with a hop of
// 128 stereo input frames. A dequeue is neither a worklet frame nor evidence
// of nonzero sound. DMA and streaming have independent clocks and histories.
namespace mixer_provenance {
enum Metric : unsigned { fresh, replayed, stale, skipped, published, dropped, metric_count };
constexpr std::size_t slots = 256;

class Fifo {
  // The source publishes our tag before its release store to the queue head.
  // Observe the actual copied slot after acquiring head, before releasing tail.
  // A rewind can revisit old slots. A physical slot number alone does not
  // identify a window once the circular buffer wraps.
  std::array<std::atomic<uint32_t>, slots> tags{};
  std::array<std::atomic<uint32_t>, metric_count> counts{};
  std::array<std::atomic<uint32_t>, 2> rewind_counts{}; // withheld, allowed
  bool guard_rewinds = false;
  std::array<uint32_t, slots> seen{}; // consumer only
  // Keep the same two-window exclusion for comparisons with older players
  // that retained the partially filled input window across a restore.
  static constexpr uint32_t startup = 2;
  uint32_t highest = startup; // consumer only
  std::atomic<uint32_t> head{slots};
  std::size_t tail = slots; // consumer only
  double rate = 0;

public:
  // The host has drained both guest execution and mixing. No concurrent reset.
  void reset(bool guard = false) {
    for (auto& tag : tags) tag.store(0, std::memory_order_relaxed);
    for (auto& count : counts) count.store(0, std::memory_order_relaxed);
    for (auto& count : rewind_counts) count.store(0, std::memory_order_relaxed);
    guard_rewinds = guard;
    seen.fill(0);
    highest = startup;
    head.store(slots, std::memory_order_relaxed);
    tail = slots;
    rate = 0;
  }

  // Single guest producer. A rejected enqueue has no tag or sequence number.
  void publish(std::size_t slot) {
    const uint32_t next = counts[published].load(std::memory_order_relaxed) + 1;
    tags[slot].store(next, std::memory_order_relaxed);
    counts[published].store(next, std::memory_order_relaxed);
    head.store((slot + 1) % slots, std::memory_order_release);
  }
  void drop() { counts[dropped].fetch_add(1, std::memory_order_relaxed); }

  // The consumer reuses Mix's last input rate. Never sample the mutable
  // divisor from the host. This is an estimate of queue depth only. Rewinds
  // can include repeated slots and head can lead the real enqueue by one.
  void mixing(double hz) { rate = hz; }
  void advance(std::size_t next) { tail = next; }
  // Called only on a running mixer's final queued slot, after acquiring
  // its real head. The producer's latest count can already be ahead.
  // Accepted publications have consecutive tags, including across wrap.
  // Reject a target before the startup pair has left the entire span,
  // or one since replaced by a later trip through the ring.
  bool allow_rewind(std::size_t last, std::size_t gap) {
    const auto tag = tags[last].load(std::memory_order_relaxed);
    const bool allow = !guard_rewinds ||
        (gap && gap < slots && tag > startup && tag - startup >= gap &&
         tags[(last + slots + 1 - gap) % slots].load(std::memory_order_relaxed) == tag - gap + 1);
    rewind_counts[allow ? 1 : 0].fetch_add(1, std::memory_order_relaxed);
    return allow;
  }
  const auto* rewinds() const { return rewind_counts.data(); }

  double queued_ms() const {
    const auto next = head.load(std::memory_order_relaxed);
    if (next == slots || tail == slots || !(rate > 0)) return 0;
    return ((next + slots - tail) % slots) * 128000.0 / rate;
  }

  // Serialized consumer only. Ignore the newest tag, which can precede
  // the mixer's actual head publication. A rewind can leave old windows
  // behind the read cursor. Depth alone would mistake those for new PCM.
  unsigned fresh_windows() const {
    const auto next = head.load(std::memory_order_acquire);
    if (next == slots || tail == slots || !(rate > 0 && rate <= 48000)) return 0;
    const auto depth = (next + slots - tail) % slots;
    unsigned fresh = 0;
    while (fresh + 1 < depth) {
      const auto slot = (tail + fresh) % slots;
      const auto tag = tags[slot].load(std::memory_order_relaxed);
      if (tag <= startup || seen[slot] == tag) break;
      ++fresh;
    }
    return fresh;
  }

  // Single mixer consumer. A fill can still copy the last fresh window.
  // Only the following reads can revisit it. Count unseeded slots, old
  // input and the mixer's explicit zero replacement as stale.
  void silence() { counts[stale].fetch_add(1, std::memory_order_relaxed); }
  void consume(std::size_t slot) {
    const uint32_t tag = tags[slot].load(std::memory_order_relaxed);
    if (tag <= startup) return silence();
    if (seen[slot] == tag) {
      counts[replayed].fetch_add(1, std::memory_order_relaxed);
      return;
    }
    seen[slot] = tag;
    const uint32_t unique = counts[fresh].fetch_add(1, std::memory_order_relaxed) + 1;
    if (tag > highest) highest = tag;
    // Net missed windows up through the furthest tag consumed, excluding
    // queued future input. A rewind that recovers an unseen tag closes a gap.
    counts[skipped].store(highest - startup - unique, std::memory_order_relaxed);
  }

  uint32_t read(unsigned metric) const {
    return metric < metric_count ? counts[metric].load(std::memory_order_relaxed) : UINT32_MAX;
  }
  const auto* counters() const { return counts.data(); }
};

inline std::array<Fifo, 2> fifos;
inline Fifo* channel(bool dma, bool streaming) {
  return dma ? &fifos[0] : streaming ? &fifos[1] : nullptr;
}
inline void begin_epoch(bool guard_rewinds = false) {
  for (auto& fifo : fifos) fifo.reset(guard_rewinds);
}
// Snapshot on the consumer between pulls. The guest can still publish more
// input, so read published last. No snapshot requires blocking either side.
inline uint32_t counter(unsigned fifo, unsigned metric) {
  return fifo < fifos.size() ? fifos[fifo].read(metric) : UINT32_MAX;
}
}  // namespace mixer_provenance
