// SPDX-License-Identifier: GPL-2.0-or-later
// CPU-owned counters for the diagnostic compiler. The private statuses
// unwind nested calls without running their guest continuations.
#pragma once
#include <cstdint>

namespace guest_returns {
enum Status : int { Xer = 5, Msr = 6, Budget = 7, Terminal = 8 };

inline int normalize(int code) {
  return code >= Xer && code <= Terminal ? 0 : code;
}

struct XerGuard {
  std::uint64_t so_only{}, pending_only{}, both{}, invalid{};
  std::uint64_t external{}, decrementer{}, both_interrupts{}, other_pending{}, pending_ee{};

  void add(bool so, std::uint32_t pending, bool ee) {
    if (!pending) {
      ++(so ? so_only : invalid);
      return;
    }
    ++(so ? both : pending_only);
    pending_ee += ee;
    // Only exact masks count as ordinary interrupts. A mixed-in fault
    // must not disappear into one of the interrupt categories.
    switch (pending) {
    case 4: ++external; break;
    case 1: ++decrementer; break;
    case 5: ++both_interrupts; break;
    default: ++other_pending; break;
    }
  }
};

// Both the pinned Interpreter::rfi and EmitRfi use these masks.
constexpr std::uint32_t restoredMsr(std::uint32_t msr, std::uint32_t srr1) {
  constexpr std::uint32_t mask = 0x87c0ffffu;
  return ((msr & ~mask) | (srr1 & mask)) & 0xfffbffffu;
}

// Summarize MSR differences without publishing any individual register values.
struct MsrChanges {
  std::uint64_t same{}, ee_only{}, ri_set_only{}, ri_set_with_ee{}, ri_cleared{}, other{};
  std::uint32_t changed_bits{};

  void add(std::uint32_t before, std::uint32_t after) {
    constexpr std::uint32_t ri = 2, ee = 0x8000;
    const auto delta = before ^ after;
    changed_bits |= delta;
    if (!delta) ++same;
    else if (delta == ee) ++ee_only;
    else if ((delta & ~ee) != ri) ++other;
    else if (!(after & ri)) ++ri_cleared;
    else if (delta & ee) ++ri_set_with_ee;
    else ++ri_set_only;
  }
};

struct Rfi {
  std::uint64_t total{}, user_mode{}, translation_change{};
  std::uint64_t pending{}, restored_ee{}, same_target{}, other_target{}, first_target{};
  std::uint64_t unaligned{}, mapped_target{};
  std::uint32_t last_target{};  // Never exported.
  MsrChanges changes;

  void add(std::uint32_t msr, std::uint32_t srr1, std::uint32_t srr0, bool has_pending, bool mapped) {
    // Projection only, before executing the destination. User mode would trap.
    constexpr std::uint32_t ee = 1u << 15;
    const auto restored = restoredMsr(msr, srr1);
    changes.add(msr, restored);
    const auto delta = msr ^ restored;
    translation_change += (delta & 0x30) != 0;  // IR or DR
    user_mode += (msr & (1u << 14)) != 0;
    pending += has_pending;
    restored_ee += (restored & ee) != 0;
    unaligned += (srr0 & 3) != 0;
    mapped_target += mapped;
    if (!total) ++first_target;
    else ++(srr0 == last_target ? same_target : other_target);
    last_target = srr0;
    ++total;
  }
};

// Independent population: canonical RFIs observed in the cached interpreter,
// including those reached by paths other than a missing chain lookup.
struct ExecutedRfi {
  std::uint64_t total{}, user_mode{}, pending{}, matched{}, msr_mismatch{}, npc_mismatch{};
  MsrChanges changes;

  void add(std::uint32_t before, std::uint32_t srr1, std::uint32_t srr0, std::uint32_t after,
           std::uint32_t npc, bool has_pending) {
    ++total;
    pending += has_pending;
    if (before & (1u << 14)) {
      ++user_mode;
      return;
    }
    changes.add(before, after);
    const bool wrong_msr = after != restoredMsr(before, srr1);
    const bool wrong_npc = npc != srr0;
    msr_mismatch += wrong_msr;
    npc_mismatch += wrong_npc;
    matched += !wrong_msr && !wrong_npc;
  }
};

struct Counters {
  std::uint64_t continued{}, not_entry{}, stops{}, guest_return{}, xer{}, msr{}, budget{};
  std::uint64_t static_exit{}, unknown{};
  XerGuard guard;
  Rfi rfi;
  ExecutedRfi executed_rfi;

  void add(int code, bool so, std::uint32_t pending, bool ee) {
    switch (code) {
    case 0: ++continued; break;
    case 1: ++not_entry; break;
    case 2: ++stops; break;
    case 3: ++guest_return; break;
    case Xer:
      ++xer;
      guard.add(so, pending, ee);
      break;
    case Msr: ++msr; break;
    case Budget: ++budget; break;
    case Terminal: ++static_exit; break;
    default: ++unknown; break;
    }
  }
};
}  // namespace guest_returns

#ifdef DOLPHIN_GUEST_REGION_RETURNS
#include <emscripten/emscripten.h>
#include "Core/PowerPC/PowerPC.h"

namespace guest_returns {
static_assert(EXCEPTION_EXTERNAL_INT == 4 && EXCEPTION_DECREMENTER == 1);
static Counters counts;

// Defined in guest-region.h once the live entry map and MEM1 reader
// are available. Only called on a missing region-chain lookup.
static void miss(const PowerPC::PowerPCState& state);

static void record(int code, const PowerPC::PowerPCState& state) {
  counts.add(code, (state.xer_so_ov & 2) != 0, state.Exceptions, state.msr.EE != 0);
}

struct RfiInput {
  u32 msr, srr1, srr0;
};

static void reportChanges(const MsrChanges& c, bool executed) {
  EM_ASM({
    const result = globalThis.dolphinReturns.changes;
    result[$7 ? 'executed' : 'projected'] = ({same:$0, eeOnly:$1, riSetOnly:$2, riSetWithEE:$3,
      riCleared:$4, other:$5, changedBits:$6});
  }, double(c.same), double(c.ee_only), double(c.ri_set_only), double(c.ri_set_with_ee),
     double(c.ri_cleared), double(c.other), double(c.changed_bits), int(executed));
}

static void report(bool oracle) {
  const auto& c = counts;
  EM_ASM({
    globalThis.dolphinReturns = ({continued:$0, notEntry:$1, stops:$2, guestReturn:$3,
      xer:$4, msr:$5, budget:$6, staticExit:$7, unknown:$8, changes:{}});
  }, double(c.continued), double(c.not_entry), double(c.stops), double(c.guest_return),
     double(c.xer), double(c.msr), double(c.budget), double(c.static_exit), double(c.unknown));
  reportChanges(c.rfi.changes, false);
  reportChanges(c.executed_rfi.changes, true);
  const auto& x = c.guard;
  EM_ASM({
    globalThis.dolphinReturns.xerGuard = ({soOnly:$0, pendingOnly:$1, both:$2, invalid:$3,
      external:$4, decrementer:$5, bothInterrupts:$6, otherPending:$7, pendingEE:$8});
  }, double(x.so_only), double(x.pending_only), double(x.both), double(x.invalid),
     double(x.external), double(x.decrementer), double(x.both_interrupts),
     double(x.other_pending), double(x.pending_ee));
  const auto& e = c.executed_rfi;
  EM_ASM({
    globalThis.dolphinReturns.executedRfi = ({total:$0, userMode:$1, pending:$2, matched:$3,
      msrMismatch:$4, npcMismatch:$5});
  }, double(e.total), double(e.user_mode), double(e.pending), double(e.matched),
     double(e.msr_mismatch), double(e.npc_mismatch));
  const auto& r = c.rfi;
  EM_ASM({
    globalThis.dolphinReturns.rfi = ({total:$0, userMode:$1, sameMsr:$2, eeOnly:$3, otherMsr:$4,
      translationChange:$5, pending:$6, restoredEE:$7, sameTarget:$8, otherTarget:$9,
      firstTarget:$10, unaligned:$11, mappedTarget:$12});
    if (!$13) {
      globalThis.dolphinRegions.returns = globalThis.dolphinReturns;
      delete globalThis.dolphinReturns;
    }
  }, double(r.total), double(r.user_mode), double(r.changes.same), double(r.changes.ee_only),
     double(r.total - r.changes.same - r.changes.ee_only), double(r.translation_change),
     double(r.pending), double(r.restored_ee),
     double(r.same_target), double(r.other_target), double(r.first_target),
     double(r.unaligned), double(r.mapped_target), int(oracle));
}
}  // namespace guest_returns

// Only used by the single-threaded test CPU between steps.
extern "C" EMSCRIPTEN_KEEPALIVE void DolphinGuestReturnSnapshot(int reset) {
  if (reset) guest_returns::counts = {};
  guest_returns::report(true);
}
#endif
