// SPDX-License-Identifier: GPL-2.0-or-later
// The worker runs the pinned RetroArch loop, including runloop_iterate
// and tasks. Browser callbacks, audio and driver cleanup stay on the host.
#include <emscripten/atomic.h>
#include <emscripten/emscripten.h>
#include <emscripten/threading.h>
#include <emscripten/proxying.h>
#include <libretro.h>
#include <math.h>
#include <pthread.h>
#include "browser.h"
#include <stdatomic.h>
#include <stdbool.h>
#include "../../platform/field-clock.h"

extern void emscripten_mainloop(void);
extern bool EJS_PAUSED;
extern bool EJS_IS_FASTFORWARD(void);
extern bool EJS_IS_SLOWMOTION(void);
extern void main_exit(void *args);

// Only the browser posts work. Zero means idle, a positive count covers
// the running tick and at most one pending tick. Negative states hand
// shutdown back to the browser after the worker's last frontend call.
enum { RETURN_TO_BROWSER = -1, EXIT_FRONTEND = -2, EXIT_CONSUMED = -3 };
static atomic_int ticks;
static bool exiting; // worker only
static bool started; // browser only
static int (*eligible)(void);
static em_proxying_queue *callbacks;
static browser_field_clock field_clock;
static double fps;
static int source_rate;

#ifdef DOLPHIN_AUDIO_PRODUCTION
#include "audio-worker.h"

_Static_assert(ATOMIC_INT_LOCK_FREE == 2 && sizeof(atomic_int) == 4 && sizeof(atomic_uint) == 4,
      "The audio observer reads 32-bit atomic words");
_Static_assert(AUDIO_WORKER_EXIT < 16, "Worker stage exceeds the stamp");
static atomic_uint worker_stamp;

const void *Browser_AudioWorkerStamp(void) { return &worker_stamp; }
const void *Browser_AudioWorkerTicks(void) { return &ticks; }

// Only the RetroArch pthread writes the stamp. Never reset its serial
// during a restore, which can occur within an iteration.
static void worker_stage(enum audio_worker_stage stage)
{
   unsigned previous = atomic_load_explicit(&worker_stamp, memory_order_relaxed);
   unsigned serial = (previous >> 4) + 1;
   atomic_store_explicit(&worker_stamp, (serial << 4) | stage, memory_order_release);
}
#else
#define worker_stage(stage) ((void)0)
#endif

bool Browser_DeferExit(void)
{
   if (emscripten_is_main_runtime_thread()) return false;
   exiting = true;
   return true;
}

bool Browser_Dispatch(void (*callback)(void*), void* context)
{
   if (emscripten_is_main_runtime_thread())
   {
      callback(context);
      return true;
   }
   return callbacks && emscripten_proxy_sync(callbacks, emscripten_main_runtime_thread_id(),
                                              callback, context);
}

static bool normal_speed(void)
{
   return !EJS_IS_FASTFORWARD() && !EJS_IS_SLOWMOTION();
}

unsigned Browser_AudioFrames(unsigned nominal)
{
   return started && normal_speed() ? Browser_AudioDemand(nominal, source_rate) : nominal;
}

static void *run_loop(void *unused)
{
   (void)unused;
   emscripten_set_thread_name(pthread_self(), "RetroArch");
   for (;;)
   {
      worker_stage(AUDIO_WORKER_ADMISSION);
      int count = atomic_load(&ticks);
      if (!count)
      {
         worker_stage(AUDIO_WORKER_SLEEP);
         emscripten_atomic_wait_u32(&ticks, 0, -1);
         continue;
      }
      // A fenced browser operation can request shutdown between ticks.
      if (eligible())
      {
         worker_stage(AUDIO_WORKER_MAINLOOP);
         emscripten_mainloop();
      }
      worker_stage(AUDIO_WORKER_RETURNING);
      if (exiting || !eligible())
      {
         // RetroArch handles the shutdown request on its next iteration.
         // Return the loop to the browser for driver/context destruction.
         worker_stage(AUDIO_WORKER_EXIT);
         atomic_store(&ticks, exiting ? EXIT_FRONTEND : RETURN_TO_BROWSER);
         return NULL;
      }
      atomic_fetch_sub(&ticks, 1);
   }
}

void Browser_ResetClock(void)
{
   field_clock.active = false;
}

bool Browser_Start(int (*can_run)(void))
{
   if (!emscripten_is_main_browser_thread() || started || !can_run || !can_run()) return false;
   struct retro_system_av_info av = {0};
   retro_get_system_av_info(&av);
   if (!isfinite(av.timing.fps) || av.timing.fps <= 0 || av.timing.fps > 1000 ||
       !isfinite(av.timing.sample_rate) || av.timing.sample_rate < 1 ||
       av.timing.sample_rate > 1000000) return false;
   fps = av.timing.fps;
   source_rate = (int)(av.timing.sample_rate + 0.5);
   eligible = can_run;
   callbacks = em_proxying_queue_create();
   if (!callbacks) return false;
   pthread_t thread;
   if (pthread_create(&thread, NULL, run_loop, NULL) != 0)
   {
      em_proxying_queue_destroy(callbacks);
      callbacks = NULL;
      return false;
   }
   pthread_detach(thread);
   started = true;
   return true;
}

// Pausing cancels future animation ticks before the fence drains. Consume
// a pending exit from either path and guard against reentrant teardown.
static bool finish_exit(int count)
{
   if (count == EXIT_CONSUMED) return true;
   if (count != EXIT_FRONTEND) return false;
   atomic_store(&ticks, EXIT_CONSUMED);
   main_exit(NULL);
   emscripten_force_exit(0);
   return true;
}

// No new iteration can start until JavaScript returns to the next tick.
int Browser_Fence(void)
{
   if (!emscripten_is_main_browser_thread()) return 0;
   const double deadline = emscripten_get_now() + 30000;
   while (atomic_load(&ticks) > 0)
   {
      if (emscripten_get_now() >= deadline) return 0;
      // Frontend calls may block and must not run on the signal-safe
      // Emscripten system queue. Pump both queues while the browser waits.
      emscripten_proxy_execute_queue(callbacks);
      emscripten_thread_sleep(1);
   }
   return !finish_exit(atomic_load(&ticks));
}

void Browser_Tick(void)
{
   int count = atomic_load(&ticks);
   if (finish_exit(count)) return;
   if (!started || count < 0 || EJS_PAUSED)
   {
      field_clock.active = false;
      // GameManager fences before changing EJS_PAUSED. Emscripten's pause
      // and resume operate on the browser's own animation source.
      emscripten_mainloop();
      return;
   }
   int due = 1;
   if (normal_speed())
      due = browser_due_fields(&field_clock, emscripten_get_now(), fps);
   else
      field_clock.active = false;
   if (!due) return;
   while (count >= 0 && count < BROWSER_MAX_TICKS)
   {
      int next = count + due;
      if (next > BROWSER_MAX_TICKS) next = BROWSER_MAX_TICKS;
      if (atomic_compare_exchange_weak(&ticks, &count, next))
      {
         if (count == 0) emscripten_atomic_notify(&ticks, 1);
         return;
      }
   }
}
