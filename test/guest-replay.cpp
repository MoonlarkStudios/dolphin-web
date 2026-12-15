// SPDX-License-Identifier: GPL-2.0-or-later
#include "guest-replay.h"
#include "desktop/BrowserFifo.h"
#include <cassert>

using namespace guest_replay;

static void check_input() {
  Sequence sequence;
  auto expect = [&](unsigned i, bool a, unsigned x) {
    sequence.field = warmup + i;
    const auto pad = sequence.poll();
    assert(pad.a == a && pad.x == x);
  };
  expect(17, false, 128);
  expect(18, true, 229);
  expect(56, true, 229);
  expect(57, true, 27);
  expect(134, true, 27);
  expect(135, true, 229);
  expect(173, true, 229);
  expect(174, true, 128);
  expect(240, true, 128);
  expect(258, true, 229);

  // Pin the original browser protocol, including repeated SI queries.
  Sequence once, twice;
  for (unsigned i = 0; i < warmup + periods * period; ++i) {
    once.field = twice.field = i;
    once.poll();
    twice.poll();
    twice.poll();
  }
  assert(once.polls == 1740 && once.hash == 2423696095u);
  assert(twice.polls == 3480 && twice.hash == 1869464041u);
}

struct Reader {
  std::int32_t offsets[2];
  unsigned available = 2, consumed = 0;
  bool reading = true;
  void Do(std::int32_t& offset) {
    if (consumed == available) SetMeasureMode();
    else offset = offsets[consumed++];
  }
  bool IsReadMode() const { return reading; }
  void SetMeasureMode() { reading = false; }
};

static void check_offsets(Reader reader, bool valid) {
  std::uint8_t fifo[16];
  auto* write = fifo + 4;
  auto* read = fifo + 2;
  desktop_replay::read_fifo(reader, fifo, sizeof(fifo), write, read);
  assert(reader.IsReadMode() == valid);
  assert(write == fifo + (valid ? reader.offsets[0] : 4));
  assert(read == fifo + (valid ? reader.offsets[1] : 2));
}

int main() {
  check_input();
  check_offsets({{0, 0}}, true);
  check_offsets({{16, 8}}, true);
  check_offsets({{17, 0}}, false);
  check_offsets({{8, 9}}, false);
  check_offsets({{1, -1}}, false);
  check_offsets({{-1, 0}}, false);
  check_offsets({{8, 0}, 1}, false);
}
