// SPDX-License-Identifier: GPL-2.0-or-later
// The Wasm oracle runs an isolated CPU. Exercise the host stop, service and
// profiling gates of the same continuation using controlled dependencies.
#include <array>
#include <cassert>
#include <cstdint>
#include <initializer_list>
#include <unordered_map>

using u32 = std::uint32_t;
using u64 = std::uint64_t;
namespace CPU { enum class State { Running, Stepping, PowerDown }; }
namespace PowerPC {
struct PowerPCState {
  u32 pc = 0x80001000;
  int downcount = 1;
  u32 Exceptions = 0;
  bool pagetable_update_pending = false;
};
}  // namespace PowerPC

static constexpr u32 NO_REGION = ~0u;
static constexpr u32 DOLPHIN_WEB_DISABLE_BLOCK_REDISPATCH = 1u << 15;
static bool s_region_stats_on = true, s_mem_stats_on, s_ppc_block_profile_enabled;
static constexpr u32 DOLPHIN_WEB_ENABLE_REGION_FRAGMENT_HANDLES = 1u << 16;
static u32 mask = DOLPHIN_WEB_ENABLE_REGION_FRAGMENT_HANDLES;
static u32 DolphinWebDisableMask() { return mask; }
struct RegionLookupSlot {
  u32 pc = 0;
  u32 index_plus_one = 0;
  int initial_handle = 0;
};
static std::array<RegionLookupSlot, 2> s_region_lookup;
static std::unordered_map<u32, int> s_region_fragment_at;
static bool disabled;
static PowerPC::PowerPCState guest;
static int lookups, runs, handle, result, rates;
static u32 expected_index = NO_REGION;

static bool DolphinWebHelperDisabled(u32 bit) {
  assert(bit == DOLPHIN_WEB_DISABLE_BLOCK_REDISPATCH);
  return disabled;
}

static int RegionChainNext(int ptr) {
  ++lookups;
  assert(ptr == static_cast<int>(reinterpret_cast<std::uintptr_t>(&guest)));
  return handle;
}

static u32 FindRegionIndex(u32 pc) {
  assert(pc == guest.pc);
  ++rates;
  return 17;
}

static int RunVerifiedRegion(PowerPC::PowerPCState& state, int target, u32 index) {
  assert(&state == &guest && target == handle && handle);
  assert(index == expected_index);
  ++runs;
  return result;
}

#define DOLPHIN_GUEST_REGION_RFI 1
#define DOLPHIN_GUEST_REGION_CONTINUE 1
#define EM_ASM(...) ((void)0)
#include "guest-continuation.h"

int main() {
  using namespace guest_continuation;
  auto cpu = CPU::State::Running;
  resume(guest, nullptr); // single step
  for (const auto paused : {CPU::State::Stepping, CPU::State::PowerDown})
    resume(guest, &paused);
  for (const auto budget : {0, -1}) {
    guest.downcount = budget;
    resume(guest, &cpu);
  }
  guest.downcount = 1;
  guest.Exceptions = 4;
  resume(guest, &cpu);
  guest.Exceptions = 0;
  guest.pagetable_update_pending = true;
  resume(guest, &cpu);
  guest.pagetable_update_pending = false;
  s_ppc_block_profile_enabled = true;
  resume(guest, &cpu);
  s_ppc_block_profile_enabled = false;
  disabled = true;
  resume(guest, &cpu);
  disabled = false;
  assert(!lookups && !runs && counts.escaped == 9);

  resume(guest, &cpu); // chain helper rejected the target
  assert(lookups == 1 && !runs && !counts.resumed && !rates);
  handle = 42;
  for (const int status : {0, 1, 2, 3, 9}) {
    result = status;
    resume(guest, &cpu);
  }
  assert(lookups == 6 && !rates && runs == 5);
  assert(counts.escaped == 15 && counts.resumed == 5);
  assert(counts.escaped_again == 1 && counts.not_entry == 1);

  s_mem_stats_on = true;
  expected_index = 17;
  resume(guest, &cpu);
  assert(rates == 1 && runs == 6);
  s_region_stats_on = false;
  expected_index = NO_REGION;
  resume(guest, &cpu); // memory tracking alone does not consume the rates
  assert(rates == 1 && runs == 7);
  s_mem_stats_on = false;
  result = 3;
  resume(guest, &cpu); // timed path still executes once with no diagnostics
  assert(lookups == 9 && rates == 1 && runs == 8);
  assert(counts.escaped == 16 && counts.resumed == 6 && counts.escaped_again == 1);
  // First dispatch must honor the live fragment switch and the exact
  // owner, even if the PC or its colliding slot was hot before a drop.
  expected_index = 7;
  constexpr int module = 12;
  auto& slot = s_region_lookup[0];
  slot = {guest.pc, 8};
  s_region_fragment_at[guest.pc] = handle = 15;
  assert(initial(guest, module, 7) == 3 && slot.initial_handle == 15);
  assert(!counts.initial && !counts.fragments);
  s_region_stats_on = true;
  result = 1;
  assert(initial(guest, module, 7) == 1); // lazy FP refusal
  mask = 0;
  handle = module;
  initial(guest, module, 7);
  mask = DOLPHIN_WEB_ENABLE_REGION_FRAGMENT_HANDLES;
  slot = {guest.pc + 8, 8, 15};
  initial(guest, module, 7);
  slot = {guest.pc, 9, 15};
  initial(guest, module, 7);
  slot = {guest.pc, 8};
  s_region_fragment_at.clear();
  initial(guest, module, 7);
  assert(slot.initial_handle == module);
  s_region_lookup.fill({});
  slot = {guest.pc, 8};
  s_region_fragment_at[guest.pc] = handle = 16;
  result = 0;
  assert(initial(guest, module, 7) == 0 && slot.initial_handle == 16);
  assert(runs == 15 && counts.initial == 6 && counts.fragments == 2);
  assert(counts.fragment_not_entry == 1 && counts.resumed == 6);
  report();
}
