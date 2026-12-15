// SPDX-License-Identifier: GPL-2.0-or-later
// Only the platform's animation callback is renamed at compile time. The
// worker runs the pinned RetroArch loop, including runloop_iterate and tasks.
#include <emscripten/atomic.h>
#include <emscripten/emscripten.h>
#include <emscripten/threading.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdbool.h>

extern void emscripten_mainloop(void);
extern bool EJS_PAUSED;
extern int DolphinWeb_CanRunWorker(void);
extern void DolphinWeb_PumpFrontend(void);

// One active iteration and at most one pending animation tick. This is
// separate from the two VI fields allowed in Dolphin's execution queue.
static atomic_int ticks;
static bool started; // Browser thread only

static void *run_loop(void *unused)
{
   emscripten_set_thread_name(pthread_self(), "RetroArch");
   for (;;)
   {
      int count = atomic_load(&ticks);
      if (!count)
      {
         emscripten_atomic_wait_u32(&ticks, 0, -1);
         continue;
      }
      // A fenced browser operation can request shutdown between ticks.
      if (DolphinWeb_CanRunWorker()) emscripten_mainloop();
      if (!DolphinWeb_CanRunWorker())
      {
         // RetroArch handles the shutdown request on its next iteration.
         // Return the loop to the browser for driver/context destruction.
         atomic_store(&ticks, -1);
         return NULL;
      }
      atomic_fetch_sub(&ticks, 1);
   }
}

// The browser is the sole producer. Once a fence completes, no iteration
// can start until JavaScript returns to the browser's next animation tick.
int DolphinWeb_Loop(int start)
{
   if (!emscripten_is_main_browser_thread()) return 0;
   if (start)
   {
      pthread_t thread;
      if (started || !DolphinWeb_CanRunWorker() ||
          pthread_create(&thread, NULL, run_loop, NULL) != 0)
         return 0;
      pthread_detach(thread);
      started = true;
      return 1;
   }
   const double deadline = emscripten_get_now() + 30000;
   while (atomic_load(&ticks) > 0)
   {
      if (emscripten_get_now() >= deadline) return 0;
      // Frontend calls may block and must not run on the signal-safe
      // Emscripten system queue. Pump both queues while the browser waits.
      DolphinWeb_PumpFrontend();
      emscripten_thread_sleep(1);
   }
   return 1;
}

void DolphinWeb_BrowserTick(void)
{
   int count = atomic_load(&ticks);
   if (!started || count < 0 || EJS_PAUSED)
   {
      // GameManager fences before changing EJS_PAUSED. Emscripten's pause
      // and resume operate on the browser's own animation source.
      emscripten_mainloop();
      return;
   }
   while (count >= 0 && count < 2)
   {
      if (atomic_compare_exchange_weak(&ticks, &count, count + 1))
      {
         if (count == 0) emscripten_atomic_notify(&ticks, 1);
         return;
      }
   }
}
