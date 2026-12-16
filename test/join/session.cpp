// SPDX-License-Identifier: GPL-2.0-or-later
#include "session.h"
#include <cassert>

using namespace guest_join;

static Body block() {
  using namespace emit_detail;
  Body b{types, imports_prefix, locals, {}, {0x01}};
  leb(b.imports, 24576);
  b.loads[0] = {0x20, 0, 0x28, 2, 0, 0x21, 8};
  return b;
}

int main() {
  Session s;
  s.pending = block();
  s.retain(Selector::limit);
  assert(s.denied == 1 && !s.retained);
  s.retained = Session::maxBytes;
  s.retain(1);
  assert(s.denied == 2 && s.bodies.empty());
  s = {};
  s.pending = block();
  s.retain(1);
  const auto size = s.retained;
  assert(size >= sizeof(Body));
  s.pending = block();
  s.retain(1);
  assert(s.retained == size);
  s.restore();
  for (unsigned handle = 2; handle <= 5; ++handle) {
    s.pending = block();
    s.retain(handle);
    s.observe(handle - 1, handle);
  }
  s.observe(1, 0); // Not a compiled target.
  s.observe(1, 99);
  assert(s.missing == 1);
  unsigned installs = 0;
  const auto install = [&](const Bytes& bytes) {
    assert(!bytes.empty());
    return ++installs == 1 ? -1 : 42;
  };
  s.freeze(install);
  s.freeze(install);
  assert(!s.training && !s.collecting && s.bodies.empty() && s.pending.ops.empty());
  assert(s.captured == size * 5 && !s.retained && !s.denied);
  assert(installs == 2 && s.rejected == 1 && s.bytes > 0 && s.skipped == 3);
  assert(!s.lookup(0) && !s.lookup(1) && !s.lookup(Selector::limit));
  const auto* plan = s.lookup(2);
  assert(plan && plan->fn == 42 && plan->handles[0] == 2 && plan->handles[3] == 5);
  s.pending = block();
  s.retain(6);
  assert(s.bodies.empty());
  s.counts.full = 2;
  s.restore();
  assert(s.training && s.collecting && !s.lookup(2) && !s.counts.full && !s.captured);
  s.freeze(install);
  assert(installs == 2 && s.plans.empty());

  for (auto policy : {Policy::Idle, Policy::Track, Policy::Lookup, Policy::Execute}) {
    session.restore();
    assert(session.policy == Policy::Execute);
    session.freeze(install);
    mark_helper();
    session.counts = {3, 1, 1, 1, 4, 1, 0};
    session.begin_measurement(policy);
    assert(session.warmAttempts == 3 && session.policy == policy && !session.helpers());
    const auto& c = session.counts;
    assert(!(c.attempts || c.full || c.stops || c.halts || c.inside || c.barriers || c.bypassed));
    mark_helper();
    assert(session.helpers() == (policy != Policy::Idle));
  }
}
