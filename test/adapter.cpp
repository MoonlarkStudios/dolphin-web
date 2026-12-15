// SPDX-License-Identifier: GPL-2.0-or-later
#include "../libretro/control.h"
#include "../libretro/stick.h"
#include "../emulatorjs/pacing.h"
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
  for (bool pal : {false, true}) {
    for (int hz : {50, 60, 90, 120, 144}) {
      dolphin_field_clock clock{};
      unsigned total = 0;
      for (int i = 0; i < hz * 120; ++i) {
        const int due = dolphin_due_fields(&clock, i * 1000.0 / hz + (i % 2) * 0.4, pal);
        assert(due >= 0 && due <= DOLPHIN_MAX_TICKS);
        total += due;
      }
      assert(std::abs(total - 120 * (pal ? 50.0 : 60000.0 / 1001)) <= 1.0);
      assert(dolphin_due_fields(&clock, 180000, pal) == 1); // hidden for a minute
      assert(dolphin_due_fields(&clock, 180001, pal) == 0);
      assert(dolphin_due_fields(&clock, 180081, pal) == 2); // cap a short stall
      assert(dolphin_due_fields(&clock, 180082, pal) == 0);
      clock.active = false;
      assert(dolphin_due_fields(&clock, 180083, pal) == 1);
    }
  }
  assert(dolphin_audio_frames(801, 48000, 0, 2816) == 1068);
  assert(dolphin_audio_frames(801, 48000, 1024, 2816) == 801);
  assert(dolphin_audio_frames(801, 48000, 2816, 2816) == 534);
  assert(dolphin_audio_frames(960, 44100, 790, 2560) == 960);
  assert(dolphin_audio_frames(801, 48000, 480, 512) == 801);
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
