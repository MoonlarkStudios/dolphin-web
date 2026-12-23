// SPDX-License-Identifier: GPL-2.0-or-later
#include "mixer-provenance.h"
#include <cassert>
#include <thread>

namespace mp = mixer_provenance;

static void expect(unsigned fifo, uint32_t fresh, uint32_t replayed, uint32_t stale,
                   uint32_t skipped, uint32_t published, uint32_t dropped) {
  const uint32_t counts[] = {fresh, replayed, stale, skipped, published, dropped};
  for (unsigned i = 0; i < mp::metric_count; ++i) assert(mp::counter(fifo, i) == counts[i]);
}

static void epochs() {
  auto* dma = mp::channel(true, false);
  auto* stream = mp::channel(false, true);
  assert(dma && stream && dma != stream && !mp::channel(false, false));
  assert(mp::counter(2, 0) == UINT32_MAX && mp::counter(0, 6) == UINT32_MAX);
  mp::begin_epoch();
  for (unsigned i = 0; i < 3; ++i) stream->publish(i);
  stream->consume(2);
  expect(1, 1, 0, 0, 0, 3, 0);
  expect(0, 0, 0, 0, 0, 0, 0);

  mp::begin_epoch();
  stream->consume(2); // emulate an untagged slot from the previous epoch
  stream->consume(99); // never seeded
  stream->silence(); // mixer zero replacement
  expect(1, 0, 0, 3, 0, 0, 0);
  for (unsigned i = 0; i < 4; ++i) dma->publish(i);
  dma->drop(); // no tag assigned on queue overflow
  dma->consume(0);
  dma->consume(1);
  dma->consume(2);
  dma->consume(3); // fill changes the NEXT tail, this copy is still fresh
  expect(0, 2, 0, 2, 0, 4, 1);
  dma->consume(2);
  dma->consume(3);
  dma->consume(1); // stale inputs remain stale even when reread
  expect(0, 2, 2, 3, 0, 4, 1);
}

static void jumps() {
  auto* dma = mp::channel(true, false);
  mp::begin_epoch();
  for (unsigned i = 0; i < 10; ++i) dma->publish(i);
  dma->consume(4); // skipped two valid windows; five are still queued
  expect(0, 1, 0, 0, 2, 10, 0);
  dma->consume(3); // recover a previously skipped window
  dma->consume(3);
  dma->consume(4);
  dma->consume(7);
  expect(0, 3, 2, 0, 3, 10, 0);
  mp::begin_epoch();
  expect(0, 0, 0, 0, 0, 0, 0);
}

static void rewinds() {
  auto& dma = mp::fifos[0];
  auto& stream = mp::fifos[1];
  const auto* counts = dma.rewinds();
  const auto* other = stream.rewinds();
  constexpr unsigned gap = 9; // 80 ms buffer at 32 kHz
  mp::begin_epoch();
  dma.publish(0);
  assert(dma.allow_rewind(0, gap) && !counts[0] && counts[1] == 1);

  mp::begin_epoch(true);
  assert(counts == dma.rewinds() && !counts[0] && !counts[1]);
  for (unsigned i = 0; i <= gap; ++i) dma.publish(i);
  dma.drop();
  assert(!dma.allow_rewind(gap, gap)); // Still includes a startup window.
  dma.consume(gap);
  dma.publish(gap + 1);
  // A publication after the consumer acquired head cannot retroactively
  // seed the older span. The next observation has exactly enough history.
  assert(!dma.allow_rewind(gap, gap));
  assert(dma.allow_rewind(gap + 1, gap));
  dma.consume(gap + 1);
  assert(dma.allow_rewind(gap + 1, gap)); // Native repeat/fade remains enabled.
  assert(!dma.allow_rewind(gap + 1, gap + 1)); // A larger buffer needs more history.
  assert(counts[0] == 3 && counts[1] == 2);
  expect(0, 2, 0, 0, gap - 2, gap + 2, 1);
  assert(!other[0] && !other[1]);
  stream.publish(0);
  assert(!stream.allow_rewind(0, 1) && other[0] == 1 && !other[1]);

  for (unsigned i = gap + 2; i <= mp::slots + 1; ++i) dma.publish(i % mp::slots);
  assert(dma.allow_rewind(1, gap)); // History spans the end of the ring.
  constexpr unsigned target = mp::slots + 2 - gap;
  for (unsigned i = 2; i <= target; ++i) dma.publish(i);
  assert(!dma.allow_rewind(1, gap)); // Producer reused the old target slot.
  assert(dma.allow_rewind(target, gap));
  assert(counts[0] == 4 && counts[1] == 4);

  mp::begin_epoch(true);
  assert(!counts[0] && !counts[1] && !other[0] && !other[1]);
  assert(!dma.allow_rewind(target, gap));
}

static void wrap() {
  auto* stream = mp::channel(false, true);
  mp::begin_epoch();
  std::atomic<unsigned> head{0}, tail{0};
  constexpr unsigned count = 32 * mp::slots;
  std::thread producer([&] {
    for (unsigned i = 0; i < count; ++i) {
      while (i - tail.load(std::memory_order_acquire) >= mp::slots - 1) std::this_thread::yield();
      stream->publish(i % mp::slots);
      head.store(i + 1, std::memory_order_release);
    }
  });
  for (unsigned i = 0; i < count; ++i) {
    while (i == head.load(std::memory_order_acquire)) std::this_thread::yield();
    stream->consume(i % mp::slots);
    stream->consume(i % mp::slots);
    tail.store(i + 1, std::memory_order_release);
  }
  producer.join();
  expect(1, count - 2, count - 2, 4, 0, count, 0);
  expect(0, 0, 0, 0, 0, 0, 0);
}

int main() {
  mp::Fifo depth;
  depth.mixing(32000);
  depth.publish(255);
  assert(depth.queued_ms() == 0);
  depth.advance(254);
  assert(depth.queued_ms() == 8);
  depth.mixing(48000);
  depth.publish(0);
  assert(depth.queued_ms() == 8);
  depth.advance(1);
  assert(depth.queued_ms() == 0);
  depth.advance(250);
  depth.reset();
  assert(depth.queued_ms() == 0);
  epochs();
  jumps();
  rewinds();
  wrap();
}
