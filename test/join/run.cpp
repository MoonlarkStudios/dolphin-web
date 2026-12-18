// SPDX-License-Identifier: GPL-2.0-or-later
#include "run.h"
#include <cassert>
#include <csignal>
#include <string_view>
#include <thread>

using guest_join::Run;
using guest_join::advance;
using guest_join::run;

// State doubles as an optional fault index. A fault exits before
// the import and never owes the scanner a completed block charge.
static int module(int state) {
  for (int i = 0; i < 4; ++i) {
    if (i == state) return 1;
    if (i < 3 && !advance(state)) return 2;
  }
  return 0;
}

static void replay(int fault, unsigned stop) {
  Run* const parent = Run::active;
  unsigned charged = 0;
  auto next = [&](unsigned i) {
    assert(i == charged && i < 3);
    ++charged;
    return i != stop;
  };
  const auto result = run(next, module, fault);
  if (result == 0) ++charged;
  if (stop < 3 && (fault < 0 || stop < static_cast<unsigned>(fault))) {
    assert(result == 2 && charged == stop + 1);
  } else if (fault >= 0) {
    assert(result == 1 && charged == static_cast<unsigned>(fault));
  } else {
    assert(result == 0 && charged == 4);
  }
  assert(Run::active == parent);
}

// Each invalid protocol is invoked by the native runner in a separate
// process. Only a deliberate abort produces the expected exit code.
static int invalid(std::string_view which) {
  std::signal(SIGABRT, [](int) { std::_Exit(91); });
  auto next = [&](unsigned) {
    if (which == "reentry") advance(42);
    return which != "resume" && which != "halt";
  };
  if (which == "orphan") {
    run(next, module, 42);
    advance(42);
  }
  if (which == "identity") run(next, [](int s) { return advance(s + 1); }, 42);
  if (which == "reentry") run(next, module, 42);
  if (which == "overflow") run(next, [](int s) { module(s); return advance(s); }, 42);
  if (which == "resume") run(next, [](int s) { advance(s); advance(s); return 2; }, 42);
  if (which == "early") run(next, [](int s) { advance(s); return 0; }, 42);
  if (which == "halt") run(next, [](int s) { advance(s); return 1; }, 42);
  if (which == "stop") run(next, [](int s) { advance(s); return 2; }, 42);
  if (which == "unknown") run(next, [](int) { return -1; }, 42);
  return 1;
}

int main(int argc, char** argv) {
  if (argc == 2) return invalid(argv[1]);
  for (int fault = -1; fault < 4; ++fault)
    for (unsigned stop = 0; stop < 4; ++stop)
      replay(fault, stop);

  unsigned steps = 0;
  const auto outer = [&](unsigned i) {
    assert(i == steps);
    ++steps;
    replay(-1, 3); // Same state as the outer invocation.
    replay(1, 3);
    replay(-1, i);
    if (!i) {
      std::thread worker([] {
        assert(!Run::active);
        replay(-1, 3);
      });
      worker.join();
    }
    return true;
  };
  const auto result = run(outer, module, -1);
  assert(result == 0 && steps == 3);
  assert(!Run::active);
}
