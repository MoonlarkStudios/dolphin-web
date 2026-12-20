// SPDX-License-Identifier: GPL-2.0-or-later
#include "audio-production.h"
#include <cassert>

namespace mp = mixer_provenance;
namespace ap = audio_production;

int main() {
  // Check the public word offsets independently of the C++ names. On a
  // 64-bit native host compare the low words without dereferencing them.
  const auto* words = ap::words.data();
  const auto* dma = mp::fifos[0].counters();
  const auto* stream = mp::fifos[1].counters();
  assert(ap::words.size() == 18 && words[0] == 3 && words[1] == 0 && words[10] == 0);
  assert(words[8] == static_cast<uint32_t>(reinterpret_cast<uintptr_t>(dma)));
  assert(words[9] == static_cast<uint32_t>(reinterpret_cast<uintptr_t>(stream)));
  assert(words[8] != words[9] && words[8] % 4 == 0 && words[9] % 4 == 0);

  ap::Counter credits{2};
  assert(!words[11]);
  ap::observe_credits(credits);
  const auto slot = static_cast<uint32_t>(reinterpret_cast<uintptr_t>(&credits));
  assert(words[11] == slot);

  ap::Counter loop{1}, queue{1}, cpu{3};
  assert(!ap::arm(2, &loop, &queue, cpu) && !ap::arm(-1, &loop, &queue, cpu));
  assert(!ap::arm(1, nullptr, &queue, cpu) && !ap::arm(1, &loop, nullptr, cpu));
  assert(ap::arm(1, &loop, &queue, cpu) == words);
  assert(!ap::arm(0, &loop, &queue, cpu));
  assert(words[12] == ap::address(&loop) && words[13] == ap::address(&queue));
  assert(words[14] == ap::address(&cpu) && !words[17]);
  assert(words[15] == ap::address(mp::fifos[0].rewinds()));
  assert(words[16] == ap::address(mp::fifos[1].rewinds()));
  assert(mp::fifos[0].allow_rewind(0, 2)); // no change before restore

  // Guest production remains visible between Libretro callbacks.
  for (unsigned i = 0; i < 4; ++i) mp::fifos[0].publish(i);
  mp::fifos[1].drop();
  assert(dma[4] == 4 && stream[4] == 0 && stream[5] == 1 && !words[2]);
  mp::fifos[0].consume(3);
  mp::fifos[0].consume(3);
  mp::fifos[1].silence();
  assert(dma[0] == 1 && dma[1] == 1 && dma[3] == 1 && stream[2] == 1);

  // A callback round trip advances the stamp even if sampled only at
  // its two proxy boundaries. Early exits also return to outside.
  using ap::Stage;
  const auto check = [&](unsigned serial, unsigned stage) {
    assert(words[10] == ((serial << 4) | stage));
  };
  const auto run = [&](bool ready) {
    const ap::ReturnTo finish{Stage::outside};
    ap::enter(Stage::waitSlot);
    if (!ready) return;
    check(1, 1);
    ap::enter(Stage::padsProxy);
    check(2, 2);
    {
      const ap::ReturnTo back{ap::enter(Stage::pads)};
      check(3, 3);
    }
    check(4, 2);
    ap::enter(Stage::sync);
    check(5, 4);
    ap::enter(Stage::outputProxy);
    check(6, 5);
    {
      const ap::ReturnTo back{ap::enter(Stage::present)};
      check(7, 6);
      ap::enter(Stage::demand);
      ap::request(0);
      check(8, 7);
      ap::request(800);
      check(9, 8);
      ap::handoff(800, 780);
      check(10, 9);
      assert(words[2] == 2 && words[3] == 800 && words[4] == 780 && words[5] == 20);
      assert(words[6] == 800 && words[7] == 0);
      ap::accept(512);
    }
    check(11, 5);
    ap::enter(Stage::resume);
    check(12, 10);
  };
  run(true);
  check(13, 0);
  run(false);
  check(15, 0);
  ap::request(801);
  ap::handoff(801, 801);
  ap::accept(801);
  assert(words[2] == 3 && words[3] == 1601 && words[4] == 1581 && words[5] == 20);
  assert(words[6] == 1601 && words[7] == 1313);

  for (unsigned epoch : {1, 2}) {
    ap::restore();
    assert(words[11] == slot);
    assert(words[0] == 3 && words[1] == epoch && !words[10]);
    assert(words[17] == (epoch == 1) && !ap::arm(1, &loop, &queue, cpu));
    for (auto& fifo : mp::fifos) {
      assert(!fifo.rewinds()[0] && !fifo.rewinds()[1]);
      assert(fifo.allow_rewind(0, 2) == (epoch != 1));
    }
    for (unsigned i = 0; i < 6; ++i) assert(!dma[i] && !stream[i] && !words[i + 2]);
    mp::fifos[0].consume(3);
    assert(dma[2] == 1 && !dma[0]); // no pre-restore tag can count as fresh
    ap::request(1);
  }
  ap::words[10] = 0xfffffff1;
  ap::enter(Stage::waitSlot);
  check(0, 1); // serial wraps independently of the stage
  ap::enter(Stage::serviceProxy);
  check(1, 11);
  ap::words[1] = 0x7fffffff;
  ap::restore();
  assert(words[1] == 0); // the reset marker must never leak into an epoch
}
