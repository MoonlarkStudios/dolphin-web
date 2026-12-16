// SPDX-License-Identifier: GPL-2.0-or-later
// CPU-thread diagnostics at the outer region boundary. No changes to guest
// code generation, call counters, lookup caches or verification state.
#pragma once
#include "guest-rfi.h"
#include <algorithm>
#include <cstdint>
#include <functional>
#include <optional>
#include <unordered_map>
#include <vector>

namespace guest_unmatched {
struct Calls {
  std::uint64_t direct{}, indirect{}, other{}, unavailable{};

  // A link instruction immediately before the destination is a proxy only.
  // Code may change, and guest code can write LR without making a call.
  void add(std::optional<std::uint32_t> word) {
    if (!word) {
      ++unavailable;
      return;
    }
    const auto op = *word >> 26;
    const auto xo = (*word >> 1) & 1023;
    const bool link = *word & 1;
    if (link && (op == 18 || op == 16)) ++direct;                      // bl, bcl
    else if (link && op == 19 && (xo == 16 || xo == 528)) ++indirect;  // bclrl, bcctrl
    else ++other;
  }
};

struct Concentration {
  std::uint64_t sites{}, top1{}, top8{}, top64{};
};

struct FrameCounts {
  std::uint32_t misses{}, cap{};

  // The existing cold-path counters are cumulative u32, even when the
  // optional per-call harness is disabled. A window must fit in one turn.
  FrameCounts since(FrameCounts start) const {
    return {misses - start.misses, cap - start.cap};
  }
};

struct Counters {
  bool enabled{};
  FrameCounts start;
  std::uint64_t continued{}, not_entry{}, stops{}, escaped{}, rfi{}, unknown{};
  std::uint64_t live{}, verified{}, guard_ready{}, ready{};
  Calls calls;
  std::unordered_map<std::uint32_t, std::uint64_t> hits;  // PCs stay private.

  void begin(bool diagnostic, FrameCounts frames) {
    *this = {};
    enabled = diagnostic;
    start = frames;
  }

  // Only an unmatched outer return needs a target lookup.
  bool observe(int code) {
    if (!enabled) return false;
    switch (code) {
    case 0: ++continued; break;
    case 1: ++not_entry; break;
    case 2: ++stops; break;
    case 3: ++escaped; return true;
    case guest_rfi::Completed: ++rfi; break;
    default: ++unknown; break;
    }
    return false;
  }

  void target(std::uint32_t pc, bool mapped, bool checked, bool guards,
              std::optional<std::uint32_t> previous) {
    ++hits[pc];
    live += mapped;
    verified += mapped && checked;
    guard_ready += guards;
    ready += mapped && checked && guards;
    calls.add(previous);
  }

  Concentration concentration() const {
    std::vector<std::uint64_t> ranked;
    ranked.reserve(hits.size());
    for (const auto& hit : hits) ranked.push_back(hit.second);
    Concentration out;
    out.sites = ranked.size();
    const auto limit = std::min<std::size_t>(64, ranked.size());
    std::partial_sort(ranked.begin(), ranked.begin() + limit, ranked.end(), std::greater<>{});
    for (std::size_t i = 0; i < limit; ++i) {
      if (!i) out.top1 = ranked[i];
      if (i < 8) out.top8 += ranked[i];
      out.top64 += ranked[i];
    }
    return out;
  }
};
}  // namespace guest_unmatched

#ifdef DOLPHIN_GUEST_REGION_UNMATCHED
#ifndef DOLPHIN_GUEST_REGION_RFI
#error Unmatched return diagnostics require the guarded rfi compiler
#endif

namespace guest_unmatched {
static Counters counts;
static void record(int code, const PowerPC::PowerPCState& state);

static FrameCounts frames() {
  const auto& stats = Core::System::GetInstance().GetPPCState().region_call_stats;
  return {stats[2], stats[4]};
}

static void report(bool oracle) {
  const auto& c = counts;
  const auto totals = c.concentration();
  const auto delta = frames().since(c.start);
  EM_ASM({
    const result = ({continued:$0, notEntry:$1, stops:$2, escaped:$3, rfi:$4, unknown:$5,
      live:$6, verified:$7, guardReady:$8, ready:$9});
    if ($10) globalThis.dolphinUnmatched = result;
    else globalThis.dolphinRegions.unmatched = result;
  }, double(c.continued), double(c.not_entry), double(c.stops), double(c.escaped),
     double(c.rfi), double(c.unknown), double(c.live), double(c.verified),
     double(c.guard_ready), double(c.ready), int(oracle));
  EM_ASM({
    const result = $10 ? globalThis.dolphinUnmatched : globalThis.dolphinRegions.unmatched;
    Object.assign(result, {sites:$0, top1:$1, top8:$2, top64:$3, direct:$4,
      indirect:$5, other:$6, unavailable:$7, frameMisses:$8, depthCap:$9});
  }, double(totals.sites), double(totals.top1), double(totals.top8), double(totals.top64),
     double(c.calls.direct), double(c.calls.indirect), double(c.calls.other),
     double(c.calls.unavailable), double(delta.misses), double(delta.cap), int(oracle));
}
}  // namespace guest_unmatched

extern "C" EMSCRIPTEN_KEEPALIVE void DolphinGuestUnmatchedSnapshot(int reset) {
  if (reset) guest_unmatched::counts.begin(true, guest_unmatched::frames());
  guest_unmatched::report(true);
}
#endif
