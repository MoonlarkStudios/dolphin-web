// SPDX-License-Identifier: GPL-2.0-or-later
#include "guest-transitions.h"
#include <cassert>
#include <map>
#include <numeric>

int main() {
  using namespace guest_region::transitions;
  using Word = std::uint32_t;
  const std::array<Word, 2> ram{0x04030201, 0x08070605};
  const auto* data = reinterpret_cast<const std::uint8_t*>(ram.data());
  const auto size = sizeof(ram);
  assert(readWord(data, size, 0x80000000) == 0x01020304);
  assert(readWord(data, size, 0xc0000004) == 0x05060708);
  assert(!readWord(nullptr, size, 0x80000000));
  assert(!readWord(data, 3, 0x80000000));
  assert(!readWord(data, 7, 0x80000004));
  assert(!readWord(data + 1, 7, 0x80000000));
  for (Word pc : {0u, 0x80000001u, 0x80000008u, 0x82000000u, 0xcc000000u, 0xfffffffcu})
    assert(!readWord(data, size, pc));

  std::map<Word, Word> sites;
  const auto classify = [](Word site) { return site % 2 == 0 ? Load : Unknown; };
  const auto empty = summarize(sites, classify);
  assert(!empty.sites && !empty.total && !empty.top1 && !empty.top8 && !empty.top64);
  sites = {{1, 0xffffffffu}, {2, 0xffffffffu}};
  const auto pair = summarize(sites, classify);
  assert(pair.sites == 2 && pair.total == 8589934590ull && pair.top1 == 0xffffffffu);
  assert(pair.top8 == pair.total && pair.top64 == pair.total);

  for (Word i = 1; i <= 70; ++i) sites[i] = i;
  const auto many = summarize(sites, classify);
  assert(many.sites == 70 && many.total == 2485);
  assert(many.top1 == 70 && many.top8 == 532 && many.top64 == 2464);
  assert(many.classes[Load] == 1260 && many.classes[Unknown] == 1225);
  assert(std::accumulate(many.classes.begin(), many.classes.end(), 0.0) == many.total);
}
