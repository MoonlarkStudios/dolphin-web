// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once

#include <chrono>
#include <cstdint>

namespace dolphin_web
{
// Follow GatherPipeBursted's occupancy limit. Equal pointers are empty.
inline bool HasQueuedBursts(std::uint32_t base, std::uint32_t end, std::uint32_t distance,
                            std::uint32_t burst)
{
  return burst && base <= end && distance >= burst && distance % burst == 0 &&
         base % burst == 0 && end % burst == 0 && distance <= end - base;
}

// Only the guest CPU produces bursts, and it is inside a synchronous MMIO
// write. Give the GPU one wake while reads are still enabled. It might need
// CPU service, so never wait for an unconditional acknowledgement here.
template <typename Pending, typename Wake, typename Now, typename Sleep>
void CatchUpBeforeReadDisable(Pending pending, Wake wake, Now now, Sleep sleep)
{
  using namespace std::chrono_literals;
  constexpr auto budget = 16ms;
  constexpr auto slice = 50us;
  if (!pending())
    return;

  const auto deadline = now() + budget;
  wake();
  // Bound the number of sleeps too, even with a coarse browser clock.
  for (auto left = budget / slice; left > 0 && pending() && now() + slice <= deadline; --left)
    sleep(slice);
}
}  // namespace dolphin_web
