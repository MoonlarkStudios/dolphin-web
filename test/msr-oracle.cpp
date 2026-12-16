// SPDX-License-Identifier: GPL-2.0-or-later
#include <emscripten/emscripten.h>
#include "Core/PowerPC/PowerPC.h"
#include "Core/System.h"

// The 248-word oracle snapshot omits the deferred update flag. Read it only
// between steps on the test CPU, which has no concurrent emulation thread.
extern "C" EMSCRIPTEN_KEEPALIVE int DolphinGuestPageTablePending() {
  return Core::System::GetInstance().GetPPCState().pagetable_update_pending;
}
