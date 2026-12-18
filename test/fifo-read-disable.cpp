// SPDX-License-Identifier: GPL-2.0-or-later
#include "../platform/fifo-read-disable.h"

#include <cassert>
#include <cstdint>

using namespace std::chrono_literals;

namespace
{
struct Handoff
{
  std::uint32_t bytes = 55 * 32;
  int wakes = 0;
  int sleeps = 0;
  bool can_read = true;
  std::chrono::microseconds elapsed{};

  template <typename Step>
  void Run(Step step)
  {
    dolphin_web::CatchUpBeforeReadDisable(
        [&] { return can_read && dolphin_web::HasQueuedBursts(0, 4064, bytes, 32); },
        [&] { ++wakes; }, [&] { return elapsed; },
        [&](auto delay) {
          assert(delay == 50us);
          ++sleeps;
          assert(sleeps <= 100);
          step();
        });
  }
};
}  // namespace

int main()
{
  using dolphin_web::HasQueuedBursts;
  assert(!HasQueuedBursts(32, 32, 32, 32));
  assert(HasQueuedBursts(32, 64, 32, 32));
  assert(!HasQueuedBursts(32, 64, 64, 32));
  assert(!HasQueuedBursts(32, 64, 96, 32));
  assert(!HasQueuedBursts(64, 32, 32, 32));
  assert(!HasQueuedBursts(32, 33, 32, 32));
  assert(!HasQueuedBursts(0, 32, 33, 32));
  assert(!HasQueuedBursts(0, 32, 32, 0));
  assert(!HasQueuedBursts(0, 32, UINT32_MAX, 32));

  Handoff empty;
  empty.bytes = 0;
  empty.Run([] { assert(false); });
  assert(empty.wakes == 0);

  Handoff complete;
  complete.Run([&] {
    complete.bytes -= 32;
    complete.elapsed += 50us;
  });
  assert(complete.wakes == 1 && complete.sleeps == 55 && complete.bytes == 0);

  // A breakpoint, interrupt or pause can prevent further GPU progress.
  Handoff interrupted;
  interrupted.Run([&] { interrupted.can_read = false; });
  interrupted.Run([] { assert(false); });
  assert(interrupted.wakes == 1 && interrupted.sleeps == 1);

  Handoff stalled;
  stalled.Run([] {});
  assert(stalled.wakes == 1 && stalled.sleeps == 100);

  Handoff late;
  late.Run([&] {
    late.elapsed += 2ms;
    late.bytes -= 32;
  });
  assert(late.sleeps == 3 && late.wakes == 1);
}
