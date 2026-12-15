// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once

namespace dolphin_control {
// The fork's per-operation deadline is advisory. A running job still owns
// its path and can still apply the state after reporting -2.
enum class Outcome { applied, rejected, stuck };

template<class Poll, class Wait>
Outcome await_result(Poll poll, Wait wait) {
  int result = 0;
  if (!wait([&] {
        result = poll();
        return result != 0 && result != -2;
      }))
    return Outcome::stuck;
  return result == 1 || result == 2 ? Outcome::applied : Outcome::rejected;
}
}
