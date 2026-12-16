// SPDX-License-Identifier: GPL-2.0-or-later
#define DOLPHIN_GUEST_REGION_MSR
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
  const auto classify = [](Word site, Word) { return site % 2 == 0 ? Load : Unknown; };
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

  // Synthetic instructions exercise the two swapped halves independently,
  // including nonzero source and destination registers.
  assert(boundary(Spr, 0x7c0103a6) == "mtspr_xer");
  assert(boundary(Spr, 0x7c0802a6) == "mfspr_lr");
  assert(boundary(Spr, 0x7fe903a6) == "mtspr_ctr");
  assert(boundary(Spr, 0x7c1a03a6) == "mtspr_srr0");
  assert(boundary(Spr, 0x7c1b02a6) == "mfspr_srr1");
  assert(boundary(Spr, 0x7c0c42a6) == "mfspr_tb");
  assert(boundary(Spr, 0x7c1043a6) == "mtspr_sprg");
  assert(boundary(Spr, 0x7c17e3a6) == "mtspr_gqr");
  assert(boundary(Spr, 0x7ff8e2a6) == "mfspr_hid");
  assert(boundary(Spr, 0x7c19e2a6) == "mfspr_wpar");
  assert(boundary(Spr, 0x7c1be3a6) == "mtspr_dma");
  assert(boundary(Spr, 0x7c1602a6) == "mfspr_dec");
  assert(boundary(Spr, 0x7c1ffaa6) == "mfspr_other");
  assert(boundary(Rfi, 0x4c000064) == "rfi");
  assert(boundary(Other, 0x7c0000a6) == "mfmsr");
  assert(boundary(Other, 0x7c000026) == "mfcr");
  assert(boundary(Other, 0x7c0ff120) == "mtcrf");
  assert(boundary(Other, 0x7c000400) == "mcrxr");
  assert(boundary(Other, 0x7c0004ac) == "sync");
  assert(boundary(Other, 0x44000002) == "sc");
  assert(boundary(Other, 0x7c0006ac) == "other");
  assert(boundary(Cache, 0x4c00012c).empty());
  assert(boundary(Unknown, 0).empty());

  Boundary bucket;
  assert(!bucket.sites && !bucket.total && !bucket.top8());
  for (Word hits : {7u, 4u, 8u, 9u, 2u, 5u, 6u, 3u, 1u, 10u}) bucket.add(hits);
  assert(bucket.sites == 10 && bucket.total == 55 && bucket.top[0] == 10 && bucket.top8() == 52);
  bucket = {};
  for (int i = 0; i < 9; ++i) bucket.add(0xffffffffu);
  assert(bucket.sites == 9 && bucket.total == 9 * 0xffffffffull);
  assert(bucket.top[0] == 0xffffffffu && bucket.top8() == 8 * 0xffffffffull);
}
