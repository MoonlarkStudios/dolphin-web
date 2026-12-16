// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once
#include <algorithm>
#include <array>
#include <cstdint>
#include <functional>
#include <optional>
#include <vector>

namespace guest_region::transitions {
// Keep these buckets and their report order fixed. Only weighted counts leave
// the CPU thread. A class describes the destination at capture end. Code may
// have changed since a transition and a destination can start a whole chain.
enum Class : unsigned {
  Mtmsr, Rfi, Mftb, Mffs, FpscrWrite, Spr, Cache, Branch, Load, Store, Fp, Integer,
  Other, Unknown, Count
};

struct Summary {
  std::size_t sites = 0;
  std::uint64_t total = 0, top1 = 0, top8 = 0, top64 = 0;
  std::array<double, Count> classes{};
};

// Only canonical cached/uncached MEM1. No MMU lookups, MMIO, cache fills
// or exceptions. The worker can still be using shared memory, so read each
// aligned big-endian instruction with one Wasm atomic load.
inline std::optional<std::uint32_t> readWord(const std::uint8_t* ram, std::uint32_t size,
                                             std::uint32_t pc) {
  const auto view = pc & 0xfe000000u;
  const auto offset = pc & 0x01ffffffu;
  if (!ram || size < 4 || (pc & 3) || (reinterpret_cast<std::uintptr_t>(ram) & 3) ||
      (view != 0x80000000u && view != 0xc0000000u) || offset > size - 4)
    return std::nullopt;
  const auto* word = reinterpret_cast<const std::uint32_t*>(ram + offset);
  return __builtin_bswap32(__atomic_load_n(word, __ATOMIC_RELAXED));
}

template<class Map, class Classify>
Summary summarize(const Map& counts, Classify classify) {
  Summary out;
  std::vector<std::uint32_t> hits;
  hits.reserve(counts.size());
  for (const auto& [pc, count] : counts) {
    out.total += count;
    out.classes[classify(pc)] += count;
    hits.push_back(count);
  }
  out.sites = hits.size();
  const auto limit = std::min<std::size_t>(hits.size(), 64);
  std::partial_sort(hits.begin(), hits.begin() + limit, hits.end(), std::greater<>{});
  for (std::size_t i = 0; i < limit; ++i) {
    if (i == 0) out.top1 = hits[i];
    if (i < 8) out.top8 += hits[i];
    out.top64 += hits[i];
  }
  return out;
}
}  // namespace guest_region::transitions

#ifdef DOLPHIN_GUEST_REGION_FE
// Included by guest-region.h in the staged CachedInterpreter.cpp. Use the
// decoder's immutable opcode metadata only. Unassigned slots are Unknown.
namespace guest_region::transitions {
inline Class classify(UGeckoInstruction inst) {
  if (inst.OPCD == 31 && inst.SUBOP10 == 146) return Mtmsr;
  if (inst.OPCD == 19 && inst.SUBOP10 == 50) return Rfi;
  if (inst.OPCD == 31 && inst.SUBOP10 == 371) return Mftb;
  if (inst.OPCD == 31 && inst.SUBOP10 == 982) return Cache; // icbi
  if (inst.OPCD == 4 && inst.SUBOP10 == 1014) return Cache; // dcbz_l
  if (inst.OPCD == 46) return Load; // lmw
  if (inst.OPCD == 47) return Store; // stmw
  switch (PPCTables::GetOpInfo(inst, 0)->type) {
  case OpType::SystemFP: return inst.SUBOP10 == 583 ? Mffs : FpscrWrite;
  case OpType::SPR: return Spr;
  case OpType::DataCache: case OpType::InstructionCache: return Cache;
  case OpType::Branch: return Branch;
  case OpType::Load: case OpType::LoadFP: case OpType::LoadPS: return Load;
  case OpType::Store: case OpType::StoreFP: case OpType::StorePS: return Store;
  case OpType::DoubleFP: case OpType::SingleFP: case OpType::PS: return Fp;
  case OpType::Integer: case OpType::CR: return Integer;
  case OpType::Unknown: case OpType::Invalid: case OpType::Subtable: return Unknown;
  default: return Other;
  }
}
}  // namespace guest_region::transitions

namespace guest_region {
// Both maps are reset at diagnostic begin, written on this thread, and read
// only after the last VI sample. Published top lists can lag by 250 ms.
static void reportTransitions() {
  auto& memory = Core::System::GetInstance().GetMemory();
  const auto* ram = memory.GetRAM();
  const auto size = memory.GetRamSizeReal();
  const auto classify = [ram, size](u32 pc) {
    const auto word = transitions::readWord(ram, size, pc);
    return word ? transitions::classify(UGeckoInstruction(*word)) : transitions::Unknown;
  };
  const auto report = [&](const auto& counts, bool entry) {
    const auto data = transitions::summarize(counts, classify);
    static_assert(transitions::Count == 14);
    EM_ASM({
      const base = $1 >>> 3;
      const hits = HEAPF64.subarray(base, base + 14);
      const result = globalThis.dolphinRegions;
      if (!$0) result.transitions = {};
      result.transitions[$0 ? 'entry' : 'exit'] = ({sites:$2, total:$3, top1:$4, top8:$5, top64:$6,
        classes:{mtmsr:hits[0], rfi:hits[1], mftb:hits[2], mffs:hits[3], fpscrWrite:hits[4],
          spr:hits[5], cache:hits[6], branch:hits[7], load:hits[8], store:hits[9], fp:hits[10],
          integer:hits[11], other:hits[12], unknown:hits[13]}});
    }, int(entry), data.classes.data(), double(data.sites), double(data.total),
       double(data.top1), double(data.top8), double(data.top64));
  };
  report(s_chain_exit_pcs, false);
  report(s_chain_break_pcs, true);
}
}  // namespace guest_region
#endif
