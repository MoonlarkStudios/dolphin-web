// SPDX-License-Identifier: GPL-2.0-or-later
#include "audio-guest.h"
#include <cassert>
#include <thread>

namespace ag = audio_guest;
using ag::Stage;

int main() {
  const auto check = [](unsigned serial, unsigned stage) {
    assert(ag::stamp.load() == ((serial << 4) | stage));
  };
  ag::select(Stage::dispatch);
  check(0, 0);
  {
    const ag::Run run;
    run.slice();
    check(1, 1);
    run.slice();
    check(2, 1);
    ag::select(Stage::dispatch);
    check(3, 2);
    ag::select(Stage::region);
    ag::select(Stage::region);
    check(4, 3);
    ag::select(Stage::block);
    check(5, 4);
    {
      const ag::Scope compile(Stage::compile);
      check(6, 5);
      const ag::Scope install(Stage::install);
      check(7, 6);
    }
    check(9, 4);

    const auto idle = [&] {
      const ag::Scope idle(Stage::idle);
      check(10, 7);
      const ag::Scope wait(Stage::gpuWait);
      check(11, 8);
      std::thread other([&] {
        const ag::Scope unrelated(Stage::throttle);
        check(11, 8);
      });
      other.join();
      check(11, 8);
    };
    idle();
    check(13, 4);
    const ag::Scope throttle(Stage::throttle);
    check(14, 9);
  }
  check(16, 0);

  // Continue from the published word if a new CPU thread takes over.
  std::thread replacement([] {
    const ag::Run run;
    run.slice();
  });
  replacement.join();
  check(18, 0);
  ag::stamp = 0xfffffff0;
  {
    const ag::Run run;
    run.slice();
    check(0, 1);
  }
  check(1, 0);
}
