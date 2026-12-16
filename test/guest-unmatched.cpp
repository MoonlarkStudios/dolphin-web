// SPDX-License-Identifier: GPL-2.0-or-later
#include "guest-unmatched.h"
#include "guest-transitions.h"
#include <cassert>

int main() {
  using namespace guest_unmatched;
  Counters c;
  assert(!c.observe(3) && !c.escaped);
  c.begin(true, {0xfffffffeu, 0xffffffffu});
  const auto delta = FrameCounts{2, 0}.since(c.start);
  assert(delta.misses == 4 && delta.cap == 1);
  for (const int code : {0, 1, 2, guest_rfi::Completed, -1, 4, 5, 6, 7, 8, 10})
    assert(!c.observe(code));
  assert(c.continued == 1 && c.not_entry == 1 && c.stops == 1);
  assert(c.rfi == 1 && c.unknown == 7 && !c.escaped && c.hits.empty());

  // Same target, different live mappings and modes at each observation.
  const auto escape = [&](bool mapped, bool checked, bool guards,
                          std::optional<std::uint32_t> previous) {
    assert(c.observe(3));
    c.target(0x80000004u, mapped, checked, guards, previous);
  };
  alignas(4) const std::uint8_t mem[] = {0x48, 0, 0, 1};
  using guest_region::transitions::readWord;
  escape(true, true, true, readWord(mem, sizeof(mem), 0x80000000u));  // bl
  escape(true, true, false, 0x40000003u);                          // bcla
  escape(true, false, true, 0x4e800021u);                          // blrl
  escape(false, false, true, 0x4e800421u);                         // bctrl
  escape(false, false, false, 0x4e800420u);                        // bctr
  escape(false, false, false, 0x48000000u);                        // b
  escape(false, false, false, 0x4c000065u);                        // unrelated XO with low bit set
  escape(false, false, false, readWord(mem, sizeof(mem), 0u - 4u));
  assert(c.escaped == 8 && c.live == 3 && c.verified == 2);
  assert(c.guard_ready == 3 && c.ready == 1);
  assert(c.calls.direct == 2 && c.calls.indirect == 2);
  assert(c.calls.other == 3 && c.calls.unavailable == 1);
  const auto one = c.concentration();
  assert(one.sites == 1 && one.top1 == 8 && one.top8 == 8 && one.top64 == 8);

  c.begin(true, {});
  assert(c.hits.empty() && !c.escaped && !c.guard_ready && !c.calls.direct);
  for (std::uint32_t pc = 0; pc < 65; ++pc) c.hits[pc * 4] = 1;
  c.hits[64 * 4] = 0x100000000ull;
  const auto ranked = c.concentration();
  assert(ranked.sites == 65 && ranked.top1 == 0x100000000ull);
  assert(ranked.top8 == ranked.top1 + 7 && ranked.top64 == ranked.top1 + 63);
  c.begin(false, {});
  assert(!c.observe(0) && !c.continued && !c.observe(3) && !c.escaped);
  const auto empty = c.concentration();
  assert(!empty.sites && !empty.top1 && !empty.top8 && !empty.top64);
}
