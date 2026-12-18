// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once
#include "guest-paths.h"

namespace guest_census {
enum class BodyKind { Control, Memory, Floating, Other, Integer };
enum class Flow { Budget, Stopped, Unsafe, Unlinked, Linked };

// Keep guest PCs on the emulation thread. A degenerate branch to the next
// instruction has indistinguishable outcomes and cannot supply an observation.
struct BranchShape {
  BodyKind kind = BodyKind::Other;
  bool bc = false;
  std::uint32_t taken = 0, fall = 0;
};

template<class Ops>
BranchShape classify(const Ops& ops, bool memory, bool fp, bool unsupported) {
  const auto& last = ops.back();
  const bool bc = last.inst.OPCD == 16;
  const auto fall = last.address + 4u;
  // BO bit 4 ignores the CR condition. The analyzer records CTR decrements.
  if (bc && (last.inst.LK || last.branchUsesCtr || (last.inst.BO & 16) ||
             last.branchTo == fall || last.branchIsIdleLoop))
    return {BodyKind::Control, true};
  if (memory) return {BodyKind::Memory, bc};
  if (fp) return {BodyKind::Floating, bc};
  if (unsupported) return {BodyKind::Other, bc};
  for (const auto& op : ops) {
    using Type = decltype(op.opinfo->type);
    if (op.skip || op.canCauseException || op.branchIsIdleLoop)
      return {BodyKind::Other, bc};
    // The successor can itself end in a simple bc or a non-linking b.
    if (&op == &last && op.canEndBlock && (bc || (op.inst.OPCD == 18 && !op.inst.LK)))
      continue;
    if (op.canEndBlock || (op.opinfo->type != Type::Integer && op.opinfo->type != Type::CR))
      return {BodyKind::Other, bc};
  }
  return {BodyKind::Integer, bc, last.branchTo, fall};
}

struct Fallthrough {
  std::uint64_t complete = 0, branches = 0, control = 0, memory = 0, fp = 0, other = 0;
  std::uint64_t eligible = 0, taken = 0, fall = 0, budget = 0, stopped = 0, unsafe = 0;
  std::uint64_t unlinked = 0, partial = 0, complex = 0, continued = 0, disjoint = 0;
  std::uint64_t writes = 0, forwarded = 0, overwritten = 0;
};
}  // namespace guest_census
