// SPDX-License-Identifier: GPL-2.0-or-later
// Included only by the direct profiling core. The staged cached interpreter
// calls before_idle on the same guest thread as restore and the VI hook.
#pragma once

#include <emscripten/atomic.h>
#include "Core/System.h"
#include "VideoCommon/CommandProcessor.h"
#include "VideoCommon/Fifo.h"
#include "guest-sync.h"

namespace guest_sync {
static unsigned budget_us = 0;  // set before the CPU starts
static Policy policy;
static unsigned waited_fields = 0, spent_fields = 0;
static std::uint64_t previous_waits = 0;

static void boot() {
  const int requested = EM_ASM_INT({ return globalThis.dolphinSyncBudgetUs | 0; });
  budget_us = requested > 0 && requested <= 1500 ? unsigned(requested) : 0;
}

static void restore() {
  policy.reset(budget_us);
  waited_fields = spent_fields = previous_waits = 0;
}

static void end_field() {
  if (!budget_us) return;
  if (policy.counts().waits != previous_waits) ++waited_fields;
  if (!policy.available()) ++spent_fields;
  previous_waits = policy.counts().waits;
  policy.begin_field();
}

// No emulation events or proxy servicing inside the wait. A private word
// lets this pthread sleep for a short interval without needing a notifier
// in the GPU loop. The actual time can exceed the request.
static void pause_us(unsigned us) {
  alignas(4) static u32 word = 0;
  emscripten_atomic_wait_u32(&word, 0, std::int64_t(us) * 1000);
}

void before_idle() {
  if (!policy.available()) return;
  auto& system = Core::System::GetInstance();
  auto& fifo = system.GetFifo();
  if (!system.IsDualCoreMode() || fifo.UseDeterministicGPUThread() || fifo.UseSyncGPU()) return;
  const auto pending = fifo.GpuCatchUpTargetAndDistance();
  if (!pending.pending_bytes) return;
  // The video thread may need the CPU to service an interrupt, move
  // a breakpoint or enable GP reads. Don't deliberately park in that case.
  auto& cp = system.GetCommandProcessor();
  const auto ready = [&] {
    return !cp.IsInterruptWaiting() && cp.GetFifo().bFF_GPReadEnable.load(std::memory_order_relaxed) &&
           !Fifo::AtBreakpoint(system);
  };
  policy.wait(pending.target, [&] { return fifo.GpuChunksConsumed(); }, ready,
              [] { return emscripten_get_now() * 1000; }, pause_us);
}

static void finish() {
  const auto& c = policy.counts();
  EM_ASM({
    globalThis.dolphinSyncStats = ({budgetUs:$0, waits:$1, reached:$2, timeouts:$3,
      pauses:$4, requestedUs:$5, elapsedUs:$6, overshootUs:$7, maxFieldUs:$8,
      clockErrors:$9, waitedFields:$10, spentFields:$11, interrupted:$12});
  }, budget_us, double(c.waits), double(c.reached), double(c.timeouts), double(c.pauses),
     double(c.requested_us), c.elapsed_us, c.overshoot_us, c.max_field_us,
     double(c.clock_errors), waited_fields, spent_fields, double(c.interrupted));
  policy.reset(0);
}
}  // namespace guest_sync
