// SPDX-License-Identifier: GPL-2.0-or-later
#include <emscripten/emscripten.h>
#include "Core/HW/GPFifo.h"
#include "Core/HW/ProcessorInterface.h"
#include "Core/PowerPC/PowerPC.h"
#include "Core/System.h"
#include "VideoCommon/CommandProcessor.h"

// The oracle CPU has no video thread. Keep the CP unlinked and direct the PI
// to two bursts inside the 256-byte scratch window saved by JitOracleSaveState.
extern "C" EMSCRIPTEN_KEEPALIVE const u8* DolphinGuestGatherReset(u32 pending, int wrap) {
  auto& system = Core::System::GetInstance();
  if (pending >= GPFifo::GATHER_PIPE_SIZE || system.GetCommandProcessor().GetFifo().bFF_GPLinkEnable.load())
    return nullptr;
  auto& pi = system.GetProcessorInterface();
  pi.m_fifo_cpu_base = 0x00100040;
  pi.m_fifo_cpu_end = pi.m_fifo_cpu_base + GPFifo::GATHER_PIPE_SIZE;
  pi.m_fifo_cpu_write_pointer = wrap ? pi.m_fifo_cpu_end : pi.m_fifo_cpu_base;

  auto& pipe = system.GetGPFifo();
  pipe.Init();
  for (u32 i = 0; i < pending; ++i)
    pipe.FastWrite8(static_cast<u8>(i + 1));
  return system.GetPPCState().gather_pipe_base_ptr;
}

extern "C" EMSCRIPTEN_KEEPALIVE u32 DolphinGuestGatherCount() {
  const auto& state = Core::System::GetInstance().GetPPCState();
  return static_cast<u32>(state.gather_pipe_ptr - state.gather_pipe_base_ptr);
}

extern "C" EMSCRIPTEN_KEEPALIVE u32 DolphinGuestGatherPointer() {
  return Core::System::GetInstance().GetProcessorInterface().m_fifo_cpu_write_pointer;
}
