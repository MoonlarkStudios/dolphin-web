// SPDX-License-Identifier: GPL-2.0-or-later
#include "../platform/fifo-read-disable.h"
#include "VideoCommon/CommandProcessor.h"

#include <cassert>
#include <optional>
#include <string>

using CommandProcessor::UCPCtrlReg;
namespace GPFifo { constexpr u32 GATHER_PIPE_SIZE = 32; }

struct FifoManager;
struct CommandProcessorManager
{
  FifoManager& m_system;
  UCPCtrlReg m_cp_ctrl_reg{1};
  CommandProcessor::SCPFifoStruct m_fifo{};
  u16 m_perf_select{}, m_unk_0a_reg{};
  bool interrupt = false;
  auto& GetFifo() { return m_fifo; }
  bool IsInterruptWaiting() const { return interrupt; }
  u32 GetPhysicalAddressMask(bool) { return 0; }
  void SetCpStatusRegister() {}
  void SetCpControlRegister();
  void ResetFifo();
};

struct FifoManager
{
  FifoManager& m_system = *this;
  FifoManager& m_gpu_mainloop = *this;
  CommandProcessorManager cp{*this};
  Common::Flag m_emu_running_state;
  std::atomic<int> m_savestate_pauses{0};
  bool dual = true, running = true, deterministic = false, sync = false, breakpoint = false;
  std::string events;
  std::optional<u64> m_boot_gpu_chunks{17};
  std::atomic<bool> m_chunk_active{false};
  u64 consumed = 17;
  u64 GpuChunksConsumed() const { return consumed; }

  FifoManager()
  {
    m_emu_running_state.Set();
    cp.m_fifo.bFF_GPReadEnable = 1;
    cp.m_fifo.CPEnd = 4096 - 32;
    cp.m_fifo.CPReadWriteDistance = 55 * 32;
  }
  auto& GetFifo() { return *this; }
  auto& GetCommandProcessor() { return cp; }
  bool IsWii() const { return false; }
  bool IsDualCoreMode() const { return dual; }
  bool UseDeterministicGPUThread() const { return deterministic; }
  bool UseSyncGPU() const { return sync; }
  bool IsRunning() const { return running; }
  void CatchUpBeforeReadDisable();
  void Wakeup()
  {
    assert(cp.m_cp_ctrl_reg.GPReadEnable && cp.m_fifo.bFF_GPReadEnable);
    events += "wake ";
    cp.interrupt = true;  // CPU service needed before a single burst can be consumed.
  }
  void SyncGPUForRegisterAccess()
  {
    assert(!cp.m_cp_ctrl_reg.GPReadEnable && cp.m_fifo.bFF_GPReadEnable);
    events += "sync ";
  }
  void WaitForFifoChunk()
  {
    assert(!cp.m_fifo.bFF_GPReadEnable);
    events += "barrier ";
  }
  void RunGpu() { events += "run"; }
};

bool AtBreakpoint(FifoManager& system) { return system.breakpoint; }
void emscripten_atomic_wait_u32(u32*, int, std::int64_t) { assert(false); }
#define DEBUG_LOG_FMT(...)
#include "register.inc"

int main()
{
  FifoManager normal;
  Write(normal, 0);
  assert(normal.events == "wake sync barrier run");
  normal.events.clear();
  normal.cp.interrupt = false;
  Write(normal, 0);
  Write(normal, 1);
  Write(normal, 1);
  Write(normal, 0);
  assert(normal.events == "runrunrunsync barrier run");

  FifoManager setup;
  setup.cp.m_fifo.CPReadWriteDistance = 0;
  Write(setup, 0);
  Write(setup, 1);
  setup.cp.m_fifo.CPReadWriteDistance = 32;
  setup.events.clear();
  Write(setup, 0);
  assert(setup.events == "wake sync barrier run");

  FifoManager abort;
  abort.cp.ResetFifo();
  assert(abort.events == "sync barrier ");

  const auto skip = [](auto configure) {
    FifoManager system;
    configure(system);
    Write(system, 0);
    assert(system.events == "sync barrier run");
    assert(!system.m_boot_gpu_chunks);
  };
  skip([](auto& s) { s.dual = false; });
  skip([](auto& s) { s.deterministic = true; });
  skip([](auto& s) { s.sync = true; });
  skip([](auto& s) { s.running = false; });
  skip([](auto& s) { s.m_emu_running_state.Clear(); });
  skip([](auto& s) { s.m_savestate_pauses = 1; });
  skip([](auto& s) { s.cp.interrupt = true; });
  skip([](auto& s) { s.breakpoint = true; });
  skip([](auto& s) { s.m_boot_gpu_chunks.reset(); });
  skip([](auto& s) {
    s.cp.m_fifo.CPReadWriteDistance = 0;
    ++s.consumed;
  });
  skip([](auto& s) {
    s.cp.m_fifo.CPReadWriteDistance = 0;
    s.m_chunk_active = true;
  });
  skip([](auto& s) { s.cp.m_fifo.CPReadWriteDistance = 33; });
}
