// SPDX-License-Identifier: GPL-2.0-or-later
#include "../libretro/control.h"
#include "../libretro/stick.h"
#include "../libretro/frontend.h"
#include <cassert>
#include <initializer_list>

static void check_result(std::initializer_list<int> codes, dolphin_control::Outcome expected) {
  auto next = codes.begin();
  auto outcome = dolphin_control::await_result([&] { return *next++; }, [&](auto done) {
    while (next != codes.end())
      if (done()) return true;
    return false; // outer deadline
  });
  assert(next == codes.end() && outcome == expected);
}

int main() {
  core_frontend host{};
  unsigned calls = 0;
  const auto deliver = [&] { ++calls; };
  assert(libretro_host::invoke(host, deliver) && calls == 1);
  host.dispatch = [](void (*callback)(void*), void* ctx) { callback(ctx); return true; };
  assert(libretro_host::invoke(host, deliver) && calls == 2);
  host.dispatch = [](void (*)(void*), void*) { return false; };
  assert(!libretro_host::invoke(host, deliver) && calls == 2);

  // Save, Load and Stop use the same request/result protocol.
  using dolphin_control::Outcome;
  check_result({0, 1}, Outcome::applied);
  check_result({0, -2, -2, 2}, Outcome::applied);
  check_result({0, -1}, Outcome::rejected);
  check_result({-2, -3}, Outcome::rejected);
  check_result({0, -2, -2}, Outcome::stuck);

  auto check_stick = [](int x, int y, bool c, int expected_x, int expected_y) {
    auto result = dolphin_input::stick(x, y, c);
    assert(result.x == expected_x && result.y == expected_y);
  };
  check_stick(0, 0, false, 128, 128);
  check_stick(32767, 0, false, 229, 128);
  check_stick(32767, -32767, false, 199, 199);
  check_stick(-32768, 32767, false, 57, 57);
  check_stick(0, -32768, true, 128, 220);
  check_stick(-32767, -32767, true, 63, 193);
  check_stick(16384, 0, true, 174, 128);
}
