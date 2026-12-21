// SPDX-License-Identifier: GPL-2.0-or-later
// A minimal boundary around the real wasm32 scanner. The block cache, CPU,
// instruction bodies and performance monitor are deterministic test doubles.
#include <algorithm>
#include <atomic>
#include <bit>
#include <cassert>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include "CachedInterpreterLink.h"
#ifdef DOLPHIN_GUEST_CENSUS
#include <emscripten/emscripten.h>
#include "../guest-census.h"
#endif
#ifdef DOLPHIN_GUEST_JOIN
unsigned plan_lookups;
#include "join/run.h"
#include "join/session.h"
#endif

#if defined(NDEBUG) || !defined(__wasm32__) || !DOLPHIN_WEB_STATIC_EXIT_LINKS
#error Dispatch fixtures require wasm32, static links and assertions
#endif

using u8 = std::uint8_t;
using u32 = std::uint32_t;
using s32 = std::int32_t;
using UGeckoInstruction = u32;
// Mirror the exception flags from the pinned PowerPC/Gekko.h.
constexpr u32 EXCEPTION_DSI = 0x08, EXCEPTION_ALIGNMENT = 0x20, EXCEPTION_PROGRAM = 0x80;
constexpr u32 FEATURE_FLAG_PERFMON = 4;
namespace PowerPC {
struct PowerPCState {
  struct { u32 Hex = 0; } msr;
  u32 pc = 100, npc = 104, feature_flags = 1, value = 1;
  u32 Exceptions = 0;
  s32 downcount = 10;
  u32 cycles = 0, loads = 0, fp = 0;
};
struct PowerPCManager {
  u32 checks = 0;
  void CheckExceptions() { ++checks; }
};
}
using State = PowerPC::PowerPCState;
struct Interpreter { State& state; };
struct JitBlock {
  u32 effectiveAddress, feature_flags;
  const u8* normalEntry;
  struct ProfileData {
    u32 spent = 0;
    static void EndProfiling(ProfileData* data, u32 cycles) { data->spent += cycles; }
  };
};
void UpdatePerformanceMonitorIfNeeded(u32 cycles, u32 loads, u32 fp, State& state) {
  state.cycles += cycles;
  state.loads += loads;
  state.fp += fp;
}

enum class Body { Compiled, Prefix, Interpreted, Profiled };
enum class Gate { Linked, NoLink, Disabled, Epoch, Feature, WrongPC, Collision, LargeMap, Timed,
                  Budget, Pause, Step,
                  Sampling, Mask, Region, Miss, Halt };
Gate gate;
struct CPU {
  enum class State { Running, Paused };
  State status = State::Running;
  const State* GetStatePtr() const { return &status; }
  CPU& GetCPU() { return *this; }
};
struct JitBaseBlockCache {
  static constexpr u32 FAST_BLOCK_MAP_FALLBACK_MASK = 3;
};
struct Cache {
  const u8* first;
  const u8* second;
  JitBlock* third = nullptr;
  u32 lookups = 0, epoch = 1;
  std::array<JitBlock*, JitBaseBlockCache::FAST_BLOCK_MAP_FALLBACK_MASK + 1> slots{};
  const u8** GetEntryPoints() { return gate == Gate::LargeMap ? &first : nullptr; }
  JitBlock** GetFastBlockMapFallback() {
    assert(gate != Gate::LargeMap && gate != Gate::Timed && !DOLPHIN_WEB_FALLBACK_MAP_DIAGNOSTICS);
    return slots.data();
  }
  u32 StaticLinkEpoch() const { return epoch; }
  const u8* Dispatch() {
    if (++lookups == 1) return first;
    if (lookups == 2) return second;
    assert(lookups == 3 && third);
    return third->normalEntry;
  }
};

#define DOLPHIN_WEB_HOT_COUNT(x)
#define DOLPHIN_WEB_HOT_DISPATCH_ORDER 1
#if DOLPHIN_WEB_DIRECT_WASM_BLOCK_DISPATCH
#define DOLPHIN_WEB_DIRECT_WASM_BLOCK_INLINE __attribute__((always_inline))
#else
#define DOLPHIN_WEB_DIRECT_WASM_BLOCK_INLINE
#endif
constexpr u32 DOLPHIN_WEB_DISABLE_BLOCK_REDISPATCH = 1, PPC_PROFILE_SAMPLE_MASK = 0;
bool DolphinWebHelperDisabled(u32) { return gate == Gate::Mask; }
bool StaticExitLinksEnabled() { return gate != Gate::Disabled; }
bool RegionWouldRun(State&) { return gate == Gate::Region; }
std::atomic<bool> s_regions_enabled{false};
std::array<u32, 0> s_region_at;
bool TryRunRegion(State&) { std::abort(); }
bool s_sampling_lookups = false, s_ppc_block_profile_enabled;
struct { u32 sample_every; } s_region_stats;
double s_sampled_lookup_ms, s_clock_pair_ms;
u32 s_ppc_profile_total_blocks, s_sampled_lookups, s_wasm_block_run_count;
u32 indirect, sampled, continuations;
double ElapsedMicros(auto, auto) { return 0; }
void RecordPpcBlockProfile(u32 pc, double) { sampled = pc; }

struct CachedInterpreter {
  State m_ppc_state;
  CPU m_system;
  Cache m_block_cache;
  u32 miss = 0;
  void Jit(u32 pc) {
    // The miss path must restore the parent before invoking the compiler.
    const auto* active = StaticExitLinks::active_context;
    assert(active && active->owner == this && active->state == &m_ppc_state && !active->completed);
    miss = pc;
  }
  void ExecuteOneBlock(bool);
  #include "callbacks.inc"
  template<bool> struct EndBlockOperands;
  struct InterpretOperands;
  struct InterpretAndCheckExceptionsOperands;
  struct WasmBlockOperands;
  template<bool P> static s32 EndBlock(State&, const EndBlockOperands<P>&);
  template<bool> static s32 Interpret(State&, const InterpretOperands&);
  template<bool> static s32 InterpretAndCheckExceptions(State&, const InterpretAndCheckExceptionsOperands&);
  static s32 RunWasmBlock(State&, const WasmBlockOperands&);

  // No fixture emits these instructions. Any accidental call fails the test.
  using FastInstructionOperands = u32;
  using FastBranchBdnzOperands = u32;
  using DcbxLoopOperands = u32;
  static s32 Unexpected(State&, const u32&) { std::abort(); }
  static constexpr auto FastInteger = Unexpected, FastFloat = Unexpected, FastBranch = Unexpected,
      FastBranchBdnz = Unexpected, FastMfmsr = Unexpected, FastMtmsr = Unexpected,
      FastMfspr = Unexpected, FastMtspr = Unexpected, FastSystemNoop = Unexpected,
      FastDcbx = Unexpected, FastDcbxLoop = Unexpected;
};

#include "dispatch.inc"

using CI = CachedInterpreter;
CI machine;
Interpreter interpreter{machine.m_ppc_state};
JitBlock::ProfileData profile;

void execute(bool redispatch) {
#ifdef DOLPHIN_GUEST_JOIN
  plan_lookups = 0;
#endif
  StaticExitLinks::Scope outer(&machine, &machine.m_ppc_state);
  const auto* parent = StaticExitLinks::active_context;
  machine.ExecuteOneBlock(redispatch);
  assert(StaticExitLinks::active_context == parent && !parent->completed);
}

void effect(State& state, u32 value) {
  state.value = state.value * 31 + value;
  state.npc = state.pc + 4;
  if (gate == Gate::Epoch) {
    ++machine.m_block_cache.epoch;
    machine.m_block_cache.slots.fill(nullptr);
  }
  if (gate == Gate::Feature) ++state.feature_flags;
  if (gate == Gate::Pause) machine.m_system.status = CPU::State::Paused;
}

#ifdef DOLPHIN_GUEST_CENSUS
enum class Event { None, Memory, Mode, Pending };
Event event;
#endif

int compiled(int address) {
  auto* state = reinterpret_cast<State*>(address);
  assert(state == &machine.m_ppc_state);
#ifdef DOLPHIN_GUEST_CENSUS
  if (state->pc == 100) {
    if (event == Event::Memory) ++guest_census::helpers.memory;
    if (event == Event::Mode) state->msr.Hex ^= 0x2000;
    if (event == Event::Pending) state->Exceptions = EXCEPTION_DSI;
  }
#endif
  effect(*state, 7);
  return gate == Gate::Halt;
}

void interpret(Interpreter& cpu, u32 value) { effect(cpu.state, value); }

struct Block {
  alignas(void*) u8 code[256];
  size_t used = 0;

  template<class T> T* emit(CI::Callback<T> fn, const T& operands) {
    auto cb = CI::AnyCallbackCast(fn);
    assert(used + sizeof(cb) + sizeof(T) <= sizeof(code));
    std::memcpy(code + used, &cb, sizeof(cb));
    used += sizeof(cb);
    auto* stored = static_cast<T*>(std::memcpy(code + used, &operands, sizeof(T)));
    used += sizeof(T);
    return stored;
  }

  void build(Body body, StaticExitLinks::Descriptor links = {}) {
    if (body == Body::Compiled || body == Body::Prefix) {
      // A prefix must advance to Interpret, leaving all accounting to EndBlock.
      const bool end = body == Body::Compiled;
      emit(CI::RunWasmBlock, CI::WasmBlockOperands{
          reinterpret_cast<s32>(compiled), 0, end ? 5u : 99u, 2, 3, end, links});
      if (end) return;
    }
    emit(CI::Interpret<false>, CI::InterpretOperands{interpreter, interpret, 0, 13});
    CI::EndBlockOperands<false> exit{5, 2, 3, links};
    if (body == Body::Profiled)
      emit(CI::EndBlock<true>, CI::EndBlockOperands<true>{exit, &profile});
    else
      emit(CI::EndBlock<false>, exit);
  }
};

void check(Body first, Body second) {
  machine = {};
  profile = {};
  s_wasm_block_run_count = indirect = sampled = continuations = 0;
  s_ppc_block_profile_enabled = gate == Gate::Sampling;
  s_sampling_lookups = gate == Gate::Timed;
  State& state = machine.m_ppc_state;
  if (gate == Gate::Budget) state.downcount = 5;
  Block a, b;
  b.build(second);
  // On halt the old PC still matches. Publishing a link would spuriously run b.
  auto links = StaticExitLinks::Fallthrough(gate == Gate::Halt ? 100 : gate == Gate::WrongPC ? 108 : 104);
  if (gate != Gate::NoLink && gate != Gate::Miss && gate != Gate::Collision &&
      gate != Gate::LargeMap && gate != Gate::Timed)
    StaticExitLinks::WriteEntry(&links.cells[0], b.code);
  machine.m_block_cache = {a.code, gate == Gate::Miss || gate == Gate::Halt ? nullptr : b.code};
  // The 4-slot map wraps at 16 bytes. A stale key or a bypassed map
  // must never supply this null entry, even when its slot matches.
  const bool hit = gate == Gate::NoLink || gate == Gate::Disabled || gate == Gate::WrongPC;
  JitBlock target{gate == Gate::Collision ? 120u : 104u, 1, hit ? b.code : nullptr};
  if (gate != Gate::Miss)
    machine.m_block_cache.slots[2] = &target;
  a.build(first, links);
#ifdef DOLPHIN_GUEST_CENSUS
  const auto before = guest_census::table.links().linked;
#endif
  execute(gate != Gate::Step);
#ifdef DOLPHIN_GUEST_CENSUS
  const bool pair = first == Body::Compiled && second == Body::Compiled && gate == Gate::Linked;
  assert(guest_census::table.links().linked == before + pair);
#endif

  const bool halted = gate == Gate::Halt;
  const bool chained = gate < Gate::Budget;
  assert(continuations == unsigned(DOLPHIN_GUEST_CHAIN && chained && second == Body::Compiled));
  const u32 completed = halted ? 0 : chained ? 2 : 1;
  assert(state.pc == 100 + 4 * completed && state.npc == (halted ? 104 : state.pc));
  auto apply = [](u32 value, Body body) {
    if (body == Body::Compiled || body == Body::Prefix) value = value * 31 + 7;
    return body == Body::Compiled ? value : value * 31 + 13;
  };
  const u32 initial = apply(1, halted ? Body::Compiled : first);
  assert(state.value == (chained ? apply(initial, second) : initial));
  assert(state.cycles == 5 * completed && state.loads == 2 * completed && state.fp == 3 * completed);
  assert(state.downcount == (gate == Gate::Budget ? 5 : 10) - s32(state.cycles));
  const bool inlined = hit && DOLPHIN_GUEST_FAST_LOOKUP && !DOLPHIN_WEB_FALLBACK_MAP_DIAGNOSTICS;
  const u32 lookups = machine.m_block_cache.lookups + inlined;
  assert(lookups == 1u + (gate == Gate::Miss || halted || (chained && gate != Gate::Linked)));
  assert(machine.miss == (halted ? 100u : gate == Gate::Miss ? 104u : 0u));
  assert(sampled == (gate == Gate::Sampling ? 100u : 0u));
  auto count = [&](Body body) -> u32 { return (first == body) + (chained && second == body); };
  const u32 calls = count(Body::Compiled) + count(Body::Prefix);
#ifdef DOLPHIN_GUEST_JOIN_ENTRY
  if (gate == Gate::Linked) assert(plan_lookups == count(Body::Compiled));
#endif
  const u32 profiled = count(Body::Profiled);
  assert(s_wasm_block_run_count == calls && profile.spent == 5 * profiled);
  const u32 exits = completed - (halted ? 0 : count(Body::Compiled)) - profiled;
  assert(indirect == profiled + calls * !DOLPHIN_WEB_DIRECT_WASM_BLOCK_DISPATCH +
                     exits * !DOLPHIN_GUEST_FAST_EXIT);
  std::printf("%u %u %d %u %u %u %u %u %u %u %u %u %u %u %u\n", state.pc, state.npc,
              state.downcount, state.value, state.feature_flags, state.cycles, state.loads, state.fp,
              machine.m_block_cache.epoch, lookups, machine.miss, sampled,
              profile.spent, s_wasm_block_run_count, unsigned(machine.m_system.status));
}

// Trigger each exit inside the first compiled continuation. Invalidation
// requires a fresh lookup of C. A halt must leave the old PC unlinked.
Gate middle;
int compiledMiddle(int address) {
  gate = middle;
  return compiled(address);
}

void checkContinuation(Gate stop, Body third = Body::Compiled) {
  machine = {};
  gate = Gate::Linked;
  middle = stop;
  s_wasm_block_run_count = continuations = 0;
  s_ppc_block_profile_enabled = s_sampling_lookups = false;
  Block a, b, c;
  c.build(third);
  const bool invalidated = stop == Gate::Epoch || stop == Gate::Feature;
  auto bc = StaticExitLinks::Fallthrough(stop == Gate::Halt ? 104 : 108);
  if (stop != Gate::Miss)
    StaticExitLinks::WriteEntry(&bc.cells[0], c.code);
  b.emit(CI::RunWasmBlock, CI::WasmBlockOperands{
      reinterpret_cast<s32>(compiledMiddle), 0, 5, 2, 3, 1, bc});
  auto ab = StaticExitLinks::Fallthrough(104);
  StaticExitLinks::WriteEntry(&ab.cells[0], b.code);
  a.build(Body::Compiled, ab);
  auto& state = machine.m_ppc_state;
  const s32 budget = stop == Gate::Budget ? 10 : 15;
  state.downcount = budget;
  machine.m_block_cache = {a.code, invalidated ? c.code : nullptr};
#ifdef DOLPHIN_GUEST_CENSUS
  const auto before = guest_census::table.links().linked;
#endif
  execute(true);
#ifdef DOLPHIN_GUEST_CENSUS
  assert(guest_census::table.links().linked ==
         before + 1 + (stop == Gate::Linked && third == Body::Compiled));
#endif
  const bool ran_c = stop == Gate::Linked || invalidated;
  const bool miss = stop == Gate::Miss || stop == Gate::Halt;
  const u32 completed = stop == Gate::Halt ? 1 : ran_c ? 3 : 2;
  const bool chained_c = ran_c && third == Body::Compiled;
  assert(continuations == (DOLPHIN_GUEST_CHAIN ? 1u + chained_c : 0u));
  assert(machine.m_block_cache.lookups == 1u + (miss || invalidated));
  assert(machine.miss == (miss ? state.pc : 0));
  const bool compiled_c = ran_c && (third == Body::Compiled || third == Body::Prefix);
  assert(s_wasm_block_run_count == 2u + compiled_c && state.pc == 100 + 4 * completed);
  u32 value = (1 * 31 + 7) * 31 + 7;
  if (compiled_c) value = value * 31 + 7;
  if (ran_c && !chained_c) value = value * 31 + 13;
  assert(state.value == value);
  assert(state.downcount == budget - s32(5 * completed));
  assert(state.cycles == 5 * completed && state.loads == 2 * completed && state.fp == 3 * completed);
  std::printf("%u %u %d %u %u %u %u %u\n", state.pc, state.npc, state.downcount, state.value,
              state.feature_flags, machine.m_block_cache.lookups, machine.miss, state.cycles);
}

// B replaces its own slot with C. Both lookups must hit the current slot
// even though addresses 104 and 120 alias in the four-entry fallback map.
void checkReplacement() {
  gate = Gate::NoLink;
  machine = {};
  s_wasm_block_run_count = indirect = 0;
  s_ppc_block_profile_enabled = s_sampling_lookups = false;
  Block a, b, c;
  a.build(Body::Compiled);
  b.emit(CI::Interpret<false>, CI::InterpretOperands{interpreter, [](Interpreter& cpu, u32 value) {
    assert(cpu.state.pc == 104);
    effect(cpu.state, value);
    cpu.state.npc = 120;
    auto& cache = machine.m_block_cache;
    cache.slots[2] = cache.third;
  }, 104, 17});
  b.emit(CI::EndBlock<false>, CI::EndBlockOperands<false>{5, 2, 3, {}});
  c.build(Body::Compiled);
  JitBlock original{104, 1, b.code}, replacement{120, 1, c.code};
  auto& cache = machine.m_block_cache;
  cache = {a.code, b.code, &replacement};
  cache.slots[2] = &original;
  auto& state = machine.m_ppc_state;
  state.downcount = 15;
  execute(true);
  const bool fast = DOLPHIN_GUEST_FAST_LOOKUP && !DOLPHIN_WEB_FALLBACK_MAP_DIAGNOSTICS;
  assert(cache.lookups == (fast ? 1u : 3u) && cache.slots[2] == &replacement);
  assert(!machine.miss && s_wasm_block_run_count == 2 && state.pc == 124 && state.npc == 124);
  assert(state.value == ((1 * 31 + 7) * 31 + 17) * 31 + 7);
  assert(state.downcount == 0 && state.cycles == 15 && state.loads == 6 && state.fp == 9);
  std::printf("%u %u %d %u %u %u %u\n", state.pc, state.npc, state.downcount, state.value,
              state.cycles, state.loads, state.fp);
}

// A checked tail can end the block before EndBlock. Its partial charge must
// survive and the exit callback must run exactly once on the successful path.
template<bool write_pc>
void checkTail(u32 fault) {
  gate = Gate::Linked;
  machine = {};
  s_wasm_block_run_count = indirect = 0;
  s_ppc_block_profile_enabled = false;
  PowerPC::PowerPCManager manager;
  Block block;
  block.emit(CI::RunWasmBlock, CI::WasmBlockOperands{reinterpret_cast<s32>(compiled), 0, 99, 0, 0, 0, {}});
  block.emit(CI::InterpretAndCheckExceptions<write_pc>, CI::InterpretAndCheckExceptionsOperands{
      {interpreter, [](Interpreter& cpu, u32 bits) { cpu.state.Exceptions = bits; }, 104, fault}, manager, 3});
  block.emit(CI::EndBlock<false>, CI::EndBlockOperands<false>{5, 2, 3, {}});
  machine.m_block_cache = {block.code, nullptr};
  execute(false);
  const auto& state = machine.m_ppc_state;
  assert(s_wasm_block_run_count == 1 && state.value == 38);
  assert(state.pc == (fault || !write_pc ? 104u : 108u) && state.npc == (write_pc ? 108u : 104u));
  assert(manager.checks == (fault != 0) && state.Exceptions == fault);
  assert(state.downcount == (fault ? 7 : 5) && state.cycles == (fault ? 0u : 5u));
  assert(indirect == 1u + !DOLPHIN_WEB_DIRECT_WASM_BLOCK_DISPATCH + (!fault && !DOLPHIN_GUEST_FAST_EXIT));
  std::printf("%u %u %d %u %u %u %u %u\n", state.pc, state.npc, state.downcount, state.cycles,
              state.loads, state.fp, state.Exceptions, manager.checks);
}

namespace joined {
enum class Exit { Loop, Budget, Pause, Epoch, Feature, Missing, Wrong, Mode, Pending, Helper,
                  Halt, InitiallyPending, Perfmon, Step, Idle, Track, Lookup, Leading,
                  Unlink, Replace, NewCharge, Prefix, LinkedEntry, FallbackEntry, Miss };
Exit reason;
unsigned at;
struct Rewrite {
  StaticExitLinks::Cell* cell;
  const u8* target;
};
Rewrite rewrite{};

template<unsigned i>
int body(int address) {
  auto& state = *reinterpret_cast<State*>(address);
  assert(&state == &machine.m_ppc_state && state.pc == 100 + 4 * i);
  effect(state, 21 + i);
  if (i == 3) state.npc = 100;
  if (i != at) return 0;
  // WriteLinkBlock can redirect a cell while the cache epoch stays valid.
  if (rewrite.cell) StaticExitLinks::WriteEntry(rewrite.cell, rewrite.target);
  if (reason == Exit::Pause) machine.m_system.status = CPU::State::Paused;
  if (reason == Exit::Epoch) ++machine.m_block_cache.epoch;
  if (reason == Exit::Feature) ++state.feature_flags;
  if (reason == Exit::Mode) state.msr.Hex ^= 0x2000;
  if (reason == Exit::Pending) state.Exceptions = EXCEPTION_DSI;
#ifdef DOLPHIN_GUEST_JOIN
  if (reason == Exit::Helper || reason == Exit::Idle || reason == Exit::Track || reason == Exit::Lookup)
    guest_join::mark_helper();
#endif
  return reason == Exit::Halt;
}

constexpr std::array bodies{body<0>, body<1>, body<2>, body<3>};
#ifdef DOLPHIN_GUEST_JOIN
// Model only the generated function. The staged scanner owns each live
// link decision, each charge, and the handoff back to ordinary dispatch.
int module(int address) {
  for (unsigned i = 0; i < bodies.size(); ++i) {
    if (bodies[i](address)) return 1;
    if (i < 3 && !guest_join::advance(address)) return 2;
  }
  return 0;
}
#endif

void check(Exit exit, unsigned index = 0) {
  machine = {};
  gate = Gate::Linked;
  reason = exit;
  at = index;
  s_wasm_block_run_count = 0;
  s_ppc_block_profile_enabled = s_sampling_lookups = false;
  auto& state = machine.m_ppc_state;
  if (exit == Exit::InitiallyPending) state.Exceptions = EXCEPTION_PROGRAM;
  if (exit == Exit::Perfmon) state.feature_flags |= FEATURE_FLAG_PERFMON;
  // Distinct charges expose stale operands at both interior and final exits.
  constexpr s32 cost[] = {5, 11, 18, 26};
  state.downcount = exit == Exit::Loop ? 52 : exit == Exit::Budget ? cost[index] : 26;
  Block blocks[4], replacement;
  std::array<CI::WasmBlockOperands*, 4> operands{};
  if (exit == Exit::Leading)
    blocks[0].emit(CI::Interpret<false>, CI::InterpretOperands{interpreter, interpret, 0, 13});
  // The prefix and the complete callback behind it both have a real plan.
  // Neither may start that plan or perform a speculative lookup.
  if (exit == Exit::Prefix)
    blocks[0].emit(CI::RunWasmBlock, CI::WasmBlockOperands{
        reinterpret_cast<s32>(bodies[0]), 0, 99, 99, 99, 0, {}});
  for (unsigned i = 0; i < bodies.size(); ++i) {
    const unsigned target = (i + 1) % 4;
    auto link = StaticExitLinks::Fallthrough(100 + 4 * target);
    if (exit != Exit::Missing || i != index)
      StaticExitLinks::WriteEntry(&link.cells[0], blocks[target].code);
    operands[i] = blocks[i].emit(CI::RunWasmBlock, CI::WasmBlockOperands{
        reinterpret_cast<s32>(bodies[i]), 0, 5 + i, 2 * i, 3 - i, 1, link});
  }
  if (exit == Exit::Unlink || exit == Exit::Replace || exit == Exit::NewCharge) {
    rewrite.cell = &operands[index]->links.cells[0];
    if (exit != Exit::Unlink) {
      // NewCharge retains the predicted code handle but changes the live
      // charge. Replace additionally requires leaving the joined module.
      auto updated = *operands[index + 1];
      ++updated.downcount;
      if (exit == Exit::Replace) updated.handle = reinterpret_cast<s32>(compiled);
      replacement.emit(CI::RunWasmBlock, updated);
      rewrite.target = replacement.code;
    }
  }
  const bool lookup = exit == Exit::Epoch || exit == Exit::Feature || exit == Exit::Missing ||
                      exit == Exit::Unlink;
  machine.m_block_cache = {blocks[0].code, lookup ? blocks[index + 1].code : nullptr};
  // A new block reached by either redispatch route has a new first callback.
  Block prior;
  const bool redispatched = exit == Exit::LinkedEntry || exit == Exit::FallbackEntry;
  if (redispatched) {
    state.pc = 96;
    state.downcount += 5;
    auto link = StaticExitLinks::Fallthrough(100);
    if (exit == Exit::LinkedEntry) StaticExitLinks::WriteEntry(&link.cells[0], blocks[0].code);
    prior.build(Body::Interpreted, link);
    machine.m_block_cache = {prior.code, exit == Exit::FallbackEntry ? blocks[0].code : nullptr};
  }
#ifdef DOLPHIN_GUEST_JOIN
  auto& session = guest_join::session;
  session = {};
  session.collecting = false;
  guest_join::Plan plan{{}, reinterpret_cast<unsigned>(module)};
  for (unsigned i = 0; i < bodies.size(); ++i)
    plan.handles[i] = reinterpret_cast<unsigned>(bodies[i]);
  if (exit == Exit::Wrong) plan.handles[index + 1] = plan.handles[index];
  session.plans.push_back(plan);
  session.slots.resize(plan.handles[0] + 1);
  session.slots[plan.handles[0]] = 1;
  using guest_join::Policy;
  const auto policy = exit == Exit::Idle ? Policy::Idle : exit == Exit::Track ? Policy::Track :
                      exit == Exit::Lookup ? Policy::Lookup : Policy::Execute;
  session.begin_measurement(policy);
#endif
  execute(exit != Exit::Step);
  rewrite = {};
  if (exit == Exit::Replace || exit == Exit::NewCharge)
    assert(machine.m_block_cache.epoch == 1 && state.downcount == -1 && state.cycles == 27);
  const bool halted = exit == Exit::Halt;
  assert(machine.m_block_cache.lookups == 1u + (lookup || halted || exit == Exit::FallbackEntry));
  assert(machine.miss == (halted ? 100u + 4 * index : 0u));
#ifdef DOLPHIN_GUEST_JOIN
  const auto& counts = session.counts;
  const bool tail = exit == Exit::Leading || exit == Exit::Prefix;
  const bool skipped = exit == Exit::InitiallyPending || exit == Exit::Perfmon || exit == Exit::Step ||
                       tail || policy != Policy::Execute;
  assert(counts.bypassed == (exit == Exit::Lookup));
  assert(session.helpers() == (exit == Exit::Helper || exit == Exit::Track || exit == Exit::Lookup));
  const unsigned full = exit == Exit::Loop ? 2 : unsigned(exit == Exit::NewCharge || redispatched);
#ifdef DOLPHIN_GUEST_JOIN_ENTRY
  if (tail) assert(plan_lookups == 3); // Only B, C and D are eligible to probe.
  if (full) assert(plan_lookups == full);
#endif
  assert(counts.attempts == (skipped ? 0u : full ? full : 1u));
  assert(counts.inside == (full ? 3 * full : index));
  assert(counts.full == full && counts.halts == halted);
  assert(counts.stops == (!full && !skipped && !halted));
  assert(!guest_join::Run::active);
#endif
  std::printf("%u %u %d %u %u %u %u %u %u %u %u %u %u %u %u\n", state.pc, state.npc,
              state.downcount, state.value, state.feature_flags, state.cycles, state.loads, state.fp,
              state.msr.Hex, state.Exceptions, machine.m_block_cache.epoch, machine.m_block_cache.lookups,
              machine.miss, s_wasm_block_run_count, unsigned(machine.m_system.status));
}

// Warmup uses the ordinary scanner. A bad edge out of A must not suppress
// training from B onward, or connect A directly to C across an invalid B.
void train(Exit exit, Body middle = Body::Compiled) {
  machine = {};
  gate = Gate::Linked;
  reason = exit;
  at = 0;
  s_ppc_block_profile_enabled = s_sampling_lookups = false;
  s_wasm_block_run_count = 0;
  Block blocks[4];
  auto& state = machine.m_ppc_state;
  state.downcount = 20;
  for (unsigned i = 0; i < bodies.size(); ++i) {
    auto link = StaticExitLinks::Fallthrough(104 + 4 * i);
    if (i < 3 && (i || (exit != Exit::Missing && exit != Exit::Miss)))
      StaticExitLinks::WriteEntry(&link.cells[0], blocks[i + 1].code);
    if (i == 1 && middle != Body::Compiled) {
      blocks[i].build(middle, link);
      continue;
    }
    if (i == 1 && exit == Exit::Leading)
      blocks[i].emit(CI::Interpret<false>, CI::InterpretOperands{interpreter, interpret, 0, 13});
    blocks[i].emit(CI::RunWasmBlock, CI::WasmBlockOperands{
        reinterpret_cast<s32>(bodies[i]), 0, 5, 2, 3, 1, link});
  }
  const bool fallback = exit == Exit::Missing || exit == Exit::Epoch;
  machine.m_block_cache = {blocks[0].code, fallback ? blocks[1].code : nullptr};
#ifdef DOLPHIN_GUEST_JOIN
  auto& session = guest_join::session;
  session = {};
  session.restore();
  std::array<unsigned, 4> handles{};
  for (unsigned i = 0; i < bodies.size(); ++i) {
    handles[i] = reinterpret_cast<unsigned>(bodies[i]);
    session.pending.ops = {0x01};
    session.retain(handles[i]);
  }
#endif
  execute(true);
  const bool miss = exit == Exit::Miss;
  assert(machine.m_block_cache.lookups == 1u + (fallback || miss));
  assert(machine.miss == (miss ? 104u : 0u));
  assert(state.downcount == (miss ? 15 : 0) && state.cycles == (miss ? 5u : 20u));
#ifdef DOLPHIN_GUEST_JOIN_ENTRY
  assert(!plan_lookups);
#endif
#ifdef DOLPHIN_GUEST_JOIN
  assert(!session.counts.attempts && !session.missing);
  // Supply only D→D to let the four-block selector expose every valid
  // suffix, including C→D and B→C→D. Interrupted edges must be absent.
  session.observe(handles[3], handles[3]);
  const auto paths = session.selector.choose(4);
  const unsigned first = miss || exit == Exit::Pending ? 3 :
                         middle != Body::Compiled || exit == Exit::Leading ? 2 :
                         exit == Exit::Loop ? 0 : 1;
  assert(paths.size() == 4 - first);
  for (unsigned i = first; i < 4; ++i) {
    std::array<unsigned, 4> expected{};
    for (unsigned j = 0; j < 4; ++j) expected[j] = handles[std::min(i + j, 3u)];
    assert(std::any_of(paths.begin(), paths.end(), [&](const auto& p) { return p.handles == expected; }));
  }
#endif
  std::printf("%u %u %d %u %u %u %u %u %u\n", state.pc, state.npc, state.downcount, state.value,
              state.cycles, state.loads, state.fp, machine.miss, s_wasm_block_run_count);
}

void replay() {
#ifdef DOLPHIN_GUEST_CENSUS
  for (auto fn : bodies) guest_census::table.install(reinterpret_cast<u32>(fn), {1, 7});
#endif
  for (Exit exit : {Exit::Loop, Exit::InitiallyPending, Exit::Perfmon, Exit::Step,
                    Exit::Idle, Exit::Track, Exit::Lookup, Exit::Leading, Exit::Prefix,
                    Exit::LinkedEntry, Exit::FallbackEntry}) check(exit);
  for (unsigned i = 0; i < 3; ++i)
    for (Exit exit : {Exit::Budget, Exit::Pause, Exit::Epoch, Exit::Feature, Exit::Missing,
                      Exit::Wrong, Exit::Mode, Exit::Pending, Exit::Helper,
                      Exit::Unlink, Exit::Replace, Exit::NewCharge})
      check(exit, i);
  for (unsigned i = 0; i < 4; ++i) check(Exit::Halt, i);
  for (Exit exit : {Exit::Loop, Exit::Missing, Exit::Miss, Exit::Epoch, Exit::Mode,
                    Exit::Pending, Exit::Helper, Exit::Leading}) train(exit);
  train(Exit::Loop, Body::Interpreted);
  train(Exit::Loop, Body::Prefix);
}
}  // namespace joined

#ifdef DOLPHIN_GUEST_CENSUS
// Replay an actual linked callback, a timing exit and an unlinked fallback.
// Exercise both argument lists of the wasm32 reporting bridge.
void checkFallthroughReport() {
  using namespace guest_census;
  table = {};
  table.install(reinterpret_cast<u32>(compiledMiddle),
                {1, 9, {3, 3, 3}, 0, {BodyKind::Integer, true, 128, 104}});
  table.install(reinterpret_cast<u32>(compiled), {1, 9, {3, 1, 2}, 0, {BodyKind::Integer}});
  table.restore();
  table.begin();
  event = Event::None;
  s_ppc_block_profile_enabled = s_sampling_lookups = false;
  for (auto action : {Gate::Linked, Gate::Budget, Gate::NoLink}) {
    machine = {};
    gate = middle = action;
    if (action == Gate::Budget) machine.m_ppc_state.downcount = 5;
    Block a, b;
    b.build(Body::Compiled);
    auto link = StaticExitLinks::Fallthrough(104);
    if (action != Gate::NoLink) StaticExitLinks::WriteEntry(&link.cells[0], b.code);
    a.emit(CI::RunWasmBlock, CI::WasmBlockOperands{
        reinterpret_cast<s32>(compiledMiddle), 0, 5, 0, 0, 1, link});
    machine.m_block_cache = {a.code, b.code};
    execute(true);
  }
#include "census.inc"
  assert(EM_ASM_INT({
    const f = globalThis.dolphinCensus.fallthrough;
    return f.complete === 5 && f.branches === 3 && f.eligible === 3 && f.fall === 3 &&
      f.budget === 1 && f.unlinked === 1 && f.continued === 1 && f.disjoint === 1 &&
      f.writes === 2 && f.forwarded === 1 && f.overwritten === 1;
  }));
  assert(!table.summarize().errors);
}
#endif

int main() {
#ifdef DOLPHIN_GUEST_CENSUS
  guest_census::table.install(reinterpret_cast<u32>(compiled), {1, 8, {1, 1, 1}, 1});
  guest_census::table.install(reinterpret_cast<u32>(compiledMiddle), {1, 7});
  guest_census::table.restore();
  gate = Gate::Linked;
  Block a, b;
  b.build(Body::Compiled);
  auto link = StaticExitLinks::Fallthrough(104);
  StaticExitLinks::WriteEntry(&link.cells[0], b.code);
  a.build(Body::Compiled, link);
  machine.m_block_cache = {a.code, nullptr};
  execute(true);
  guest_census::table.begin();
  assert(guest_census::table.links().trained == 1 && !guest_census::table.links().linked);
#endif
  for (unsigned g = 0; g <= unsigned(Gate::Halt); ++g) {
    gate = Gate(g);
    for (Body first : {Body::Compiled, Body::Prefix, Body::Interpreted, Body::Profiled}) {
      if (gate == Gate::Halt && first != Body::Compiled && first != Body::Prefix) continue;
      for (Body second : {Body::Compiled, Body::Prefix, Body::Interpreted, Body::Profiled}) {
        check(first, second);
        if (gate >= Gate::Budget) break; // No second block can execute.
      }
    }
  }
  checkReplacement();
#ifdef DOLPHIN_GUEST_CENSUS
  const auto hits = guest_census::table.links();
  assert(hits.linked == 1 && hits.predicted == 1 && hits.disjoint == 1);
#include "census.inc"
  assert(EM_ASM_INT({
    const report = globalThis.dolphinCensus;
    const p = report.pairs;
    return report.entries === $0 && report.errors === 0 && p.linked === 1 &&
      p.trained === 1 && p.predicted === 1 && p.disjoint === 1 &&
      p.disjointNoCalls === 0 && p.disjointSimple === 1 &&
      report.paths.linked === 1 && report.paths.cold === 1 && report.paths.hit === 1 &&
      report.paths.forwarded === 1 && report.paths.retained === 1;
  }, double(c.entries)));
#endif
  for (Gate stop : {Gate::Linked, Gate::Epoch, Gate::Feature, Gate::Budget, Gate::Pause,
                    Gate::Region, Gate::Miss, Gate::Halt})
    checkContinuation(stop);
  // The typed loop must hand C back to the scanner without skipping its tail.
  checkContinuation(Gate::Linked, Body::Prefix);
  checkContinuation(Gate::Linked, Body::Interpreted);
  for (u32 fault : {0u, EXCEPTION_PROGRAM, EXCEPTION_DSI, EXCEPTION_ALIGNMENT}) {
    checkTail<false>(fault);
    checkTail<true>(fault);
  }
#ifdef DOLPHIN_GUEST_CENSUS
  gate = Gate::Linked;
  s_ppc_block_profile_enabled = false;
  for (auto action : {Event::Memory, Event::Mode, Event::Pending, Event::None}) {
    machine = {};
    machine.m_block_cache = {a.code, nullptr};
    event = action;
    const auto before = guest_census::table.coverage();
    execute(true);
    const auto after = guest_census::table.coverage();
    assert(after.linked == before.linked + 1);
    assert(after.memory == before.memory + (action == Event::Memory));
    assert(after.mode == before.mode + (action == Event::Mode));
    assert(after.pending == before.pending + (action == Event::Pending));
    assert(after.hit == before.hit + (action == Event::None));
  }
#endif
  joined::replay();
#ifdef DOLPHIN_GUEST_CENSUS
  assert(!guest_census::table.summarize().errors);
  checkFallthroughReport();
#endif
}
