// SPDX-License-Identifier: GPL-2.0-or-later
#include "../libretro/control.h"
#include "../libretro/stick.h"
#include "../libretro/frontend.h"
#include "../emulatorjs/platform/pacing.h"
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

  for (double fps : {50.0, 60000.0 / 1001, 72.0}) {
    for (int hz : {50, 60, 90, 120, 144}) {
      browser_field_clock clock{};
      unsigned total = 0;
      for (int i = 0; i < hz * 120; ++i) {
        const int due = browser_due_fields(&clock, i * 1000.0 / hz + (i % 2) * 0.4, fps);
        assert(due >= 0 && due <= BROWSER_MAX_TICKS);
        total += due;
      }
      assert(std::abs(total - 120 * fps) <= 1.0);
      assert(browser_due_fields(&clock, 180000, fps) == 1); // hidden for a minute
      assert(browser_due_fields(&clock, 180001, fps) == 0);
      assert(browser_due_fields(&clock, 180081, fps) == 2); // cap a short stall
      assert(browser_due_fields(&clock, 180082, fps) == 0);
      clock.active = false;
      assert(browser_due_fields(&clock, 180083, fps) == 1);
    }
  }
  assert(browser_audio_frames(801, 48000, 48000, 0, 2816) == 1068);
  assert(browser_audio_frames(801, 48000, 48000, 1024, 2816) == 801);
  assert(browser_audio_frames(801, 48000, 48000, 2816, 2816) == 534);
  assert(browser_audio_frames(960, 48000, 44100, 790, 2560) == 960);
  assert(browser_audio_frames(801, 48000, 48000, 480, 512) == 801);
  assert(browser_audio_frames(444, 32000, 48000, 1158, 2816) == 444);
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
