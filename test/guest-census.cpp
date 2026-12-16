// SPDX-License-Identifier: GPL-2.0-or-later
#include "guest-census.h"
#include <cassert>
#include <thread>

static void conditionalBranches() {
  using namespace guest_census;
  // Synthetic CodeOp fields matching the analyzer inputs consumed by classify.
  struct Info { enum Type { Integer, CR, Branch, SPR } type; };
  struct Op {
    struct { unsigned OPCD = 0, BO = 4, LK = 0; } inst;
    const Info* opinfo;
    unsigned address = 104, branchTo = 128;
    bool branchUsesCtr = false, branchIsIdleLoop = false, canCauseException = false;
    bool skip = false, canEndBlock = false;
  };
  const Info alu{Info::Integer}, cr{Info::CR}, branch{Info::Branch}, spr{Info::SPR};
  std::array<Op, 3> ops{{{{14}, &alu}, {{11}, &cr}, {{16}, &branch}}};
  auto& last = ops.back();
  last.canEndBlock = true;
  auto classifyBlock = [&] { return classify(ops, false, false, false); };
  const auto valid = classifyBlock();
  assert(valid.bc && valid.kind == BodyKind::Integer && valid.taken == 128 && valid.fall == 108);
  last.inst.LK = 1;
  assert(classifyBlock().kind == BodyKind::Control);
  last.inst.LK = 0;
  last.branchUsesCtr = true;
  assert(classifyBlock().kind == BodyKind::Control);
  last.branchUsesCtr = false;
  last.inst.BO = 20;
  assert(classifyBlock().kind == BodyKind::Control);
  last.inst.BO = 12;
  last.branchTo = 108;
  assert(classifyBlock().kind == BodyKind::Control);
  last.branchTo = 128;
  last.branchIsIdleLoop = true;
  assert(classifyBlock().kind == BodyKind::Control);
  last.branchIsIdleLoop = false;
  ops[0].canCauseException = true;
  assert(classifyBlock().kind == BodyKind::Other);
  ops[0].canCauseException = false;
  ops[0].opinfo = &spr;
  assert(classifyBlock().kind == BodyKind::Other);
  ops[0].opinfo = &alu;
  assert(classify(ops, true, true, true).kind == BodyKind::Memory);
  assert(classify(ops, false, true, true).kind == BodyKind::Floating);
  assert(classify(ops, false, false, true).kind == BodyKind::Other);
  last.inst.OPCD = 18;
  assert(!classifyBlock().bc && classifyBlock().kind == BodyKind::Integer);

  Table t;
  bool used = false;
  t.install(1, {3, 10, {7, 1, 7}, 0, valid});
  t.install(2, {3, 9, {3, 1, 2}, 0, valid});
  t.install(3, {3, 7, {}, 0, {BodyKind::Other, true}});
  t.restore();
  t.finish(used, 1, 108, Flow::Linked, 2);
  t.begin();
  assert(!used && !t.branches().complete);
  t.finish(used, 1, 108, Flow::Linked, 2);
  t.finish(used, 2, 108, Flow::Linked, 1);
  t.finish(used, 1, 108, Flow::Linked, 2);
  auto f = t.branches();
  assert(f.continued == 3 && f.disjoint == 2 && used);
  assert(f.writes == 7 && f.forwarded == 2 && f.overwritten == 3);
  t.finish(used, 2, 128, Flow::Budget);
  assert(!used);
  for (const auto flow : {Flow::Budget, Flow::Stopped, Flow::Unsafe, Flow::Unlinked, Flow::Linked})
    t.finish(used, 1, 108, flow);
  t.finish(used, 1, 108, Flow::Linked, 3);
  t.finish(used, 3, 108, Flow::Linked, 1);
  f = t.branches();
  assert(f.complete == 11 && f.branches == 11 && f.eligible == 10 && f.other == 1);
  assert(f.taken == 1 && f.fall == 9 && f.continued == 3 && f.complex == 1);
  assert(f.budget == 1 && f.stopped == 1 && f.unsafe == 1 && f.unlinked == 1 && f.partial == 1);
  assert(!t.summarize().errors);
  t.finish(used, 1, 120, Flow::Stopped);
  t.finish(used, 1, 108, Flow::Linked, 4);
  assert(t.summarize().errors == 2);
  t.restore();
  t.begin();
  assert(!t.branches().complete);
}

int main() {
  using namespace guest_census;
  conditionalBranches();
  table.install(13, {8, 9, {3, 1, 2}});
  table.enter(13);
  table.begin();
  assert(table.summarize().entries == 0);
  table.enter(13);
  table.install(21, {9, 11, {7, 7, 0}});
  table.enter(21);
  table.enter(13);
  const auto c = table.summarize();
  assert(!c.errors && c.active == 2 && c.hottest == 2 && c.entries == 3);
  assert(c.short_blocks == 2 && c.locals == 29 && c.ops == 25);
  assert(c.skipped == 2 && c.present == 7 && c.loaded == 5);
  std::thread worker([] {
    assert(table.summarize().entries == 0);
    table.enter(13);
    assert(table.summarize().errors == 1);
  });
  worker.join();
  table.enter(12);
  table.enter(100);
  table.install(13, {1, 7});
  table.install(22, {1, 7, {1, 1, 0}});
  table.install(23, {2, 9, {1, 2, 0}});
  table.install(Table::limit, {1, 8, {1, 1, 0}});
  table.begin();
  assert(table.summarize().errors == 6);
  Table dense;
  dense.install(2, {34, 59, {UINT32_MAX, 0, 0}});
  dense.enter(2);
  assert(dense.summarize().locals == 59);
  dense.install(3, {34, 60, {UINT32_MAX, UINT32_MAX, 0}});
  dense.install(4, {34, 8, {1, 0, 2}});
  assert(dense.summarize().errors == 2);

  Table t;
  Chain chain;
  t.install(1, {1, 7, {}, 2});
  t.install(2, {1, 7});
  t.install(3, {1, 7, {}, 1});
  t.link(chain, 1, 1);  // Boot must not train.
  t.restore();
  t.link(chain, 1, 3);
  t.link(chain, 1, 2);
  t.link(chain, 1, 2);
  t.link(chain, 1, 1);  // Third distinct target.
  t.link(chain, 2, 1);
  t.link(chain, 3, 3);
  t.begin();
  t.link(chain, 1, 2);
  t.link(chain, 2, 1);  // Restricted predictors can still consume the return.
  t.link(chain, 1, 2);
  t.link(chain, 2, 0);
  t.link(chain, 2, 1);  // New chain.
  t.link(chain, 0, 3);
  t.link(chain, 3, 3);
  t.link(chain, 3, 3);
  t.link(chain, 3, 2);
  t.link(chain, 2, 2);
  const auto p = t.links();
  assert(p.trained == 3 && p.untracked == 1 && p.linked == 8);
  assert(p.self == 3 && p.returns == 2 && p.selfNoCalls == 1);
  assert(p.predicted == 6 && p.disjoint == 4 && p.simple == 6 && p.noCalls == 3);
  assert(p.disjointNoCalls == 2 && p.disjointSimple == 3);
  t.link(chain, 1, 4);
  assert(t.summarize().errors == 1);
  t.restore();
  t.begin();
  assert(!t.links().linked && !t.links().trained);

  Pairs ranked;
  ranked.restore();
  for (unsigned i = 1; i <= Pairs::budget + 1; ++i) ranked.observe(chain, i, i, 0);
  ranked.observe(chain, Pairs::budget + 1, 1, 0);
  ranked.observe(chain, Pairs::budget + 1, 1, 0);
  ranked.freeze();
  assert(ranked.observe(chain, Pairs::budget, Pairs::budget, 0) == Prediction::Wide);
  assert(ranked.summarize().trained == Pairs::budget && !ranked.summarize().predicted);
  assert(ranked.observe(chain, Pairs::budget + 1, 1, 0) == Prediction::Hot);
  assert(ranked.summarize().predicted == 1);
  assert(ranked.summarize().trainedWide == Pairs::budget + 1);

  Pairs full;
  full.restore();
  for (unsigned i = 1; i <= Pairs::wideBudget + 1; ++i) full.observe(chain, i, i, 0);
  full.freeze();
  assert(full.summarize().trainedWide == Pairs::wideBudget);
  assert(full.observe(chain, 1, 1, 0) == Prediction::Hot);
  assert(full.observe(chain, Pairs::wideBudget, Pairs::wideBudget, 0) == Prediction::Wide);
  assert(full.observe(chain, Pairs::wideBudget + 1, Pairs::wideBudget + 1, 0) == Prediction::Miss);

  bool bits[32]{};
  bits[0] = bits[31] = true;
  assert(mask_of(bits) == 0x80000001u);
  Table paths;
  paths.install(1, {4, 9, {3, 2, 1}, 1});
  paths.install(2, {3, 9, {6, 6, 4}, 7});
  paths.install(3, {5, 9, {5, 5, 0}, 2});
  paths.restore();
  for (unsigned i = 1; i <= 3; ++i) paths.link(chain, i, i % 3 + 1);
  paths.begin();
  // Linked 1 -> 2 -> 3. The second target can reuse a register from
  // block one in addition to the one written by its direct predecessor.
  paths.link(chain, 1, 2);
  Boundary pure;
  ++helpers.fma;
  paths.link(chain, 2, 3, pure);
  auto path = paths.coverage();
  assert(path.admitted == 2 && path.hit == 2 && path.cold == 2 && path.fma == 1);
  assert(path.two == 1 && path.four == 2 && path.loads == 4 && path.adjacent == 2);
  assert(path.forwarded == 1 && path.retained == 3);
  for (unsigned i = 2; i < 9; ++i) paths.link(chain, i % 3 + 1, (i + 1) % 3 + 1);
  path = paths.coverage();
  assert(path.two == 5 && path.four == 7 && path.eight == 8 && path.any8 == 8);
  assert(path.wide4 == 7 && path.wide8 == 8 && path.wideHit == 9 && path.any4 == 7);
  assert(path.starts == 2 && path.reach4 == 1 && path.reach8 == 1);
  // A prediction miss only interrupts predicted paths.
  paths.link(chain, 1, 3);
  assert(chain.cursor.observed == 2 && !chain.cursor.wide && !chain.cursor.predicted && !chain.cursor.resident);
  Boundary call;
  ++helpers.other;
  paths.link(chain, 3, 1, call);
  assert(!chain.cursor.observed);
  paths.link(chain, 1, 2);
  call = {};
  ++helpers.memory;
  ++helpers.other;
  paths.link(chain, 2, 3, call);
  assert(!chain.cursor.observed && !chain.cursor.predicted && !chain.cursor.resident);
  paths.link(chain, 3, 1, {helpers, false, true});
  paths.link(chain, 1, 2, {helpers, true, true});
  path = paths.coverage();
  assert(path.stateful == 2 && path.memory == 1 && path.other == 2);
  assert(path.mode == 1 && path.pending == 1 && path.admitted == 11);
  paths.link(chain, 2, 3);
  paths.link(chain, 3, 0);
  assert(!chain.cursor.observed && !chain.cursor.resident);
  assert(!paths.summarize().errors);
  call = {};
  ++helpers.other;
  paths.link(chain, 1, 2, call);  // This block never emitted a system call.
  assert(paths.summarize().errors == 1);
  paths.restore();
  paths.begin();
  assert(!paths.coverage().linked && !paths.coverage().loads);

  Paths mixed;
  Cursor cursor;
  for (auto prediction : {Prediction::Hot, Prediction::Wide, Prediction::Hot, Prediction::Hot})
    mixed.observe(cursor, {}, 0, prediction, {}, {});
  assert(mixed.hit == 3 && mixed.wideHit == 4 && mixed.starts == 2);
  assert(mixed.four == 3 && mixed.wide4 == 3 && mixed.wide8 == 4);
}
