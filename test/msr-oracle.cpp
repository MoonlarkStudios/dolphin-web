// SPDX-License-Identifier: GPL-2.0-or-later
#include <emscripten/emscripten.h>
#include "Core/PowerPC/PowerPC.h"
#include "Core/System.h"
#ifdef DOLPHIN_GUEST_REGION_RFI
#include "Core/HW/Memmap.h"
#endif

// The 248-word oracle snapshot omits the deferred update flag. Read it only
// between steps on the test CPU, which has no concurrent emulation thread.
extern "C" EMSCRIPTEN_KEEPALIVE int DolphinGuestPageTablePending() {
  return Core::System::GetInstance().GetPPCState().pagetable_update_pending;
}

#ifdef DOLPHIN_GUEST_REGION_RFI
// A restore can change derived CPU state outside the serialized register file.
extern "C" EMSCRIPTEN_KEEPALIVE u32 DolphinGuestRfiState() {
  return static_cast<u32>(Core::System::GetInstance().GetPPCState().feature_flags);
}

// Compare memory-base selection without publishing addresses. A standalone
// test CPU without a JIT instance can have no selected base.
extern "C" EMSCRIPTEN_KEEPALIVE int DolphinGuestRfiMemory() {
  auto& system = Core::System::GetInstance();
  const auto* base = system.GetPPCState().mem_ptr;
  const auto& memory = system.GetMemory();
  if (!base) return 0;
  if (base == memory.GetPhysicalBase() || base == memory.GetPhysicalPageMappingsBase()) return 1;
  if (base == memory.GetLogicalBase() || base == memory.GetLogicalPageMappingsBase()) return 2;
  return 3;
}
#endif
