// SPDX-License-Identifier: GPL-2.0-or-later
// Private Linux x86-64 diagnostic. The CPU thread owns the block table
// and the timer. Only the bounded sample buffer is touched by the signal.
#pragma once

#include <algorithm>
#include <atomic>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <string>
#include <unordered_map>
#include <utility>
#include <vector>

#include <fcntl.h>
#include <pthread.h>
#include <signal.h>
#include <sys/stat.h>
#include <time.h>
#include <ucontext.h>
#include <unistd.h>

#include <fmt/format.h>

#include "Core/Core.h"
#include "Core/PowerPC/JitCommon/JitCache.h"
#include "Core/PowerPC/JitInterface.h"
#include "Core/System.h"

namespace native_profile {
constexpr unsigned period_ns = 1'000'000;
constexpr unsigned capacity = 65'536;
inline std::atomic<std::uintptr_t> ips[capacity]{};
inline std::atomic<unsigned> samples{}, overruns{}, dropped{};
static_assert(std::atomic<std::uintptr_t>::is_always_lock_free);
static_assert(std::atomic<unsigned>::is_always_lock_free);
inline std::unordered_map<const JitBlock*, unsigned> published;
inline timer_t cpu_timer{};
inline sigset_t timer_mask{};

[[noreturn]] inline void fail(const char* reason) {
  std::fprintf(stderr, "Native JIT diagnostic failed (%s)\n", reason);
  std::_Exit(EXIT_FAILURE);
}

inline bool requested() {
  static const bool enabled = [] {
    const auto* path = std::getenv("DOLPHIN_JIT_PROFILE");
    return path && *path;
  }();
  return enabled;
}

// A new block may occupy the same executable memory as a retired block.
// Only samples starting at this publication can belong to this incarnation.
inline void publish(const JitBlock& block) {
  if (requested())
    published[&block] = samples.load(std::memory_order_relaxed);
}

inline void retire(const JitBlock& block) {
  if (requested())
    published.erase(&block);
}

inline void sample(int, siginfo_t* info, void* raw) {
  if (info->si_code != SI_TIMER || info->si_value.sival_ptr != &cpu_timer) return;
  if (info->si_overrun > 0)
    overruns.fetch_add(static_cast<unsigned>(info->si_overrun), std::memory_order_relaxed);
  const auto i = samples.load(std::memory_order_relaxed);
  if (i == capacity) {
    dropped.fetch_add(1, std::memory_order_relaxed);
    return;
  }
  const auto* context = static_cast<const ucontext_t*>(raw);
  ips[i].store(context->uc_mcontext.gregs[REG_RIP], std::memory_order_relaxed);
  samples.store(i + 1, std::memory_order_relaxed);
}

inline void begin() {
  if (!requested()) return;
  const int signal = SIGRTMIN + 6;
  struct sigaction previous{}, action{};
  if (signal > SIGRTMAX || sigaction(signal, nullptr, &previous) || previous.sa_handler != SIG_DFL)
    fail("signal unavailable");
  action.sa_sigaction = sample;
  action.sa_flags = SA_SIGINFO | SA_RESTART | SA_ONSTACK;
  sigemptyset(&action.sa_mask);
  sigemptyset(&timer_mask);
  sigaddset(&timer_mask, signal);
  if (sigaction(signal, &action, nullptr) || pthread_sigmask(SIG_UNBLOCK, &timer_mask, nullptr))
    fail("signal setup");

  sigevent event{};
  event.sigev_notify = SIGEV_THREAD_ID;
  event.sigev_signo = signal;
  event.sigev_value.sival_ptr = &cpu_timer;
  event._sigev_un._tid = gettid();
  const itimerspec interval{{0, period_ns}, {0, period_ns}};
  if (timer_create(CLOCK_THREAD_CPUTIME_ID, &event, &cpu_timer) ||
      timer_settime(cpu_timer, 0, &interval, nullptr))
    fail("CPU timer");
}

// No sorting, block lookup, formatting or disk access until the last VI
// sample. Each range is half-open and the hit offsets are relative to it.
using Sample = std::pair<std::uintptr_t, unsigned>;
struct Range {
  unsigned count = 0;
  std::string hits;
};

inline Range match(const std::vector<Sample>& sorted, const u8* begin, const u8* end,
                   unsigned first) {
  Range result;
  const auto base = reinterpret_cast<std::uintptr_t>(begin);
  const auto limit = reinterpret_cast<std::uintptr_t>(end);
  if (limit < base) fail("invalid code range");
  auto it = std::lower_bound(sorted.begin(), sorted.end(), Sample{base, first});
  while (it != sorted.end() && it->first < limit) {
    const auto ip = it->first;
    unsigned n = 0;
    do {
      if (it->second >= first) ++n;
      ++it;
    } while (it != sorted.end() && it->first == ip);
    if (n) {
      if (result.count) result.hits += ',';
      result.hits += fmt::format("[{},{}]", ip - base, n);
      result.count += n;
    }
  }
  return result;
}

inline void append(std::string& out, const Range& range, const u8* begin, const u8* end) {
  out += R"({"bytes":")";
  constexpr char hex[] = "0123456789abcdef";
  for (const u8* p = begin; p != end; ++p) {
    out += hex[*p >> 4];
    out += hex[*p & 15];
  }
  out += fmt::format(R"(","samples":{},"hits":[{}]}})", range.count, range.hits);
}

inline void write_private(const std::string& data) {
  const auto* path = std::getenv("DOLPHIN_JIT_PROFILE");
  if (!path || !*path) fail("missing output");
  const int fd = open(path, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC | O_NOFOLLOW, 0600);
  struct stat status{};
  if (fd < 0 || fstat(fd, &status) || !S_ISREG(status.st_mode)) fail("exclusive output");
  auto* file = fdopen(fd, "wb");
  if (!file || std::fwrite(data.data(), 1, data.size(), file) != data.size() || std::fclose(file))
    fail("output write");
}

inline void finish(Core::System& system) {
  if (!requested()) return;
  // This disposable process exits immediately after replay. Keep the
  // timer signal blocked in case the kernel still has a pending delivery.
  if (pthread_sigmask(SIG_BLOCK, &timer_mask, nullptr) || timer_delete(cpu_timer))
    fail("timer shutdown");
  const unsigned count = samples.load();
  if (!count) fail("no samples");
  std::vector<Sample> sorted;
  sorted.reserve(count);
  for (unsigned i = 0; i < count; ++i)
    sorted.emplace_back(ips[i].load(std::memory_order_relaxed), i);
  std::sort(sorted.begin(), sorted.end());

  unsigned live = 0, near_total = 0, far_total = 0;
  std::string out = R"({"version":1,"blocks":[)";
  const Core::CPUThreadGuard guard{system};
  system.GetJitInterface().RunOnBlocks(guard, [&](const JitBlock& block) {
    ++live;
    const auto birth = published.find(&block);
    if (birth == published.end() || block.original_buffer.size() != block.originalSize)
      fail("missing publication");
    const auto near = match(sorted, block.normalEntry, block.near_end, birth->second);
    const auto far = match(sorted, block.far_begin, block.far_end, birth->second);
    if (!near.count && !far.count) return;
    if (near_total || far_total) out += ',';
    near_total += near.count;
    far_total += far.count;
    out += fmt::format(R"({{"pc":{},"physical":{},"flags":{},"published":{},"ops":[)",
                       block.effectiveAddress, block.physicalAddress,
                       static_cast<u32>(block.feature_flags), birth->second);
    bool comma = false;
    for (const auto& [pc, instruction] : block.original_buffer) {
      if (comma) out += ',';
      out += fmt::format("[{},{}]", pc, instruction.hex);
      comma = true;
    }
    out += R"(],"near":)";
    append(out, near, block.normalEntry, block.near_end);
    out += R"(,"far":)";
    append(out, far, block.far_begin, block.far_end);
    out += '}';
  });
  if (near_total + far_total > count) fail("overlapping block samples");
  out += fmt::format(
      R"(],"periodNs":{},"samples":{},"near":{},"far":{},"unmatched":{},)"
      R"("overruns":{},"dropped":{},"liveBlocks":{}}})",
      period_ns, count, near_total, far_total, count - near_total - far_total, overruns.load(),
      dropped.load(), live);
  write_private(out);
}
}  // namespace native_profile
