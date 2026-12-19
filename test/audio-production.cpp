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
  assert(ap::words.size() == 10 && words[0] == 1 && words[1] == 0);
  assert(words[8] == static_cast<uint32_t>(reinterpret_cast<uintptr_t>(dma)));
  assert(words[9] == static_cast<uint32_t>(reinterpret_cast<uintptr_t>(stream)));
  assert(words[8] != words[9] && words[8] % 4 == 0 && words[9] % 4 == 0);

  // Guest production remains visible between Libretro callbacks.
  for (unsigned i = 0; i < 4; ++i) mp::fifos[0].publish(i);
  mp::fifos[1].drop();
  assert(dma[4] == 4 && stream[4] == 0 && stream[5] == 1 && !words[2]);
  mp::fifos[0].consume(3);
  mp::fifos[0].consume(3);
  mp::fifos[1].silence();
  assert(dma[0] == 1 && dma[1] == 1 && dma[3] == 1 && stream[2] == 1);

  ap::request(0);
  ap::request(800);
  ap::handoff(800, 780);
  assert(words[2] == 2 && words[3] == 800 && words[4] == 780 && words[5] == 20);
  assert(words[6] == 800 && words[7] == 0);
  ap::accept(512);
  ap::request(801);
  ap::handoff(801, 801);
  ap::accept(801);
  assert(words[2] == 3 && words[3] == 1601 && words[4] == 1581 && words[5] == 20);
  assert(words[6] == 1601 && words[7] == 1313);

  for (unsigned epoch : {1, 2}) {
    ap::restore();
    assert(words[0] == 1 && words[1] == epoch);
    for (unsigned i = 0; i < 6; ++i) assert(!dma[i] && !stream[i] && !words[i + 2]);
    mp::fifos[0].consume(3);
    assert(dma[2] == 1 && !dma[0]); // no pre-restore tag can count as fresh
    ap::request(1);
  }
  ap::words[1] = 0x7fffffff;
  ap::restore();
  assert(words[1] == 0); // the reset marker must never leak into an epoch
}
