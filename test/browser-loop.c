// SPDX-License-Identifier: GPL-2.0-or-later
// Exercise the real scheduler with a tiny Libretro core and native pthread.
// Emulate only the browser services used by this fixture.
#include <assert.h>
#include <pthread.h>
#include <sched.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <libretro.h>
#include "../emulatorjs/platform/browser.h"

static pthread_t browser;
static double video_rate = 72;
static double now;
static int shutdowns, exits;
static atomic_int iterations;
static atomic_bool quitting;

#ifdef DOLPHIN_AUDIO_PRODUCTION
#include "audio-worker.h"

static atomic_bool allow_wake;
static unsigned first_runs[2];
static unsigned stamp(void) {
   const atomic_uint *word = Browser_AudioWorkerStamp();
   return atomic_load(word);
}

static void wait_for_work(void) {
   assert((stamp() & 15) == AUDIO_WORKER_SLEEP);
   do { sched_yield(); } while (!allow_wake);
}
#endif

bool EJS_PAUSED;
bool EJS_IS_FASTFORWARD(void) { return false; }
bool EJS_IS_SLOWMOTION(void) { return false; }
static int supports_worker(void) { return 1; }
void retro_get_system_av_info(struct retro_system_av_info *av) {
   av->timing.fps = video_rate;
   av->timing.sample_rate = 32000;
}

unsigned Browser_AudioDemand(unsigned nominal, int rate) {
   assert(rate == 32000);
   return nominal + 1;
}

static int emscripten_is_main_runtime_thread(void) { return pthread_equal(pthread_self(), browser); }
static int emscripten_is_main_browser_thread(void) { return emscripten_is_main_runtime_thread(); }
static pthread_t emscripten_main_runtime_thread_id(void) { return browser; }
static double emscripten_get_now(void) { return now; }
static void emscripten_thread_sleep(int ms) { (void)ms; sched_yield(); }
static void emscripten_force_exit(int code) { assert(!code && ++exits == 1); }
#define emscripten_set_thread_name(thread, name) ((void)0)
#ifdef DOLPHIN_AUDIO_PRODUCTION
#define emscripten_atomic_wait_u32(addr, value, timeout) wait_for_work()
#else
#define emscripten_atomic_wait_u32(addr, value, timeout) sched_yield()
#endif
#define emscripten_atomic_notify(addr, count) ((void)0)
typedef int em_proxying_queue;
static em_proxying_queue fixture;
#define em_proxying_queue_create() (&fixture)
#define em_proxying_queue_destroy(q) ((void)0)
#define emscripten_proxy_execute_queue(q) ((void)0)
static bool emscripten_proxy_sync(em_proxying_queue* q, pthread_t owner, void (*fn)(void*), void* data) {
   assert(q && pthread_equal(owner, browser) && fn && data);
   return false;
}

void main_exit(void *data) {
   assert(!data && emscripten_is_main_runtime_thread());
   ++shutdowns;
   assert(!Browser_Fence()); // reentrant teardown
}

void emscripten_mainloop(void) {
   assert(!emscripten_is_main_runtime_thread());
#ifdef DOLPHIN_AUDIO_PRODUCTION
   const atomic_int *queue = Browser_AudioWorkerTicks();
   assert((stamp() & 15) == AUDIO_WORKER_MAINLOOP);
   assert(*queue >= 1 && *queue <= 2);
   if (iterations < 2) first_runs[iterations] = stamp();
#endif
   atomic_fetch_add(&iterations, 1);
   if (quitting) assert(Browser_DeferExit());
}

#include "../emulatorjs/platform/loop.c"

#ifdef DOLPHIN_AUDIO_PRODUCTION
static void check_posts(void) {
   // Hold the worker in its first wait while the browser fills the queue.
   // No notification can fabricate a transition on behalf of the worker.
   while ((stamp() & 15) != AUDIO_WORKER_SLEEP) sched_yield();
   const unsigned sleeping = stamp();
   const atomic_int *queue = Browser_AudioWorkerTicks();
   assert(sleeping == ((2u << 4) | 2u)); // admission, sleep
   assert(queue == &ticks && !*queue);
   for (int i = 0; i < 3; ++i) {
      now = i * 1000.0 / video_rate;
      Browser_Tick();
      assert(*queue == (i == 0 ? 1 : 2) && stamp() == sleeping);
   }
   allow_wake = true;
   assert(Browser_Fence());
   assert(iterations == 2 && !*queue);
   // Two consecutive mainloop entries have a return and admission between them.
   assert(first_runs[0] == ((4u << 4) | 3u));
   assert(first_runs[1] == ((7u << 4) | 3u));
   Browser_ResetClock();
   iterations = 0;
}
#endif

int main(int argc, char **argv) {
   (void)argv;
   browser = pthread_self();
   assert(!Browser_DeferExit());
   assert(Browser_AudioFrames(444) == 444);
   video_rate = 0;
   assert(!Browser_Start(supports_worker));
#ifdef DOLPHIN_AUDIO_PRODUCTION
   assert(stamp() == AUDIO_WORKER_COLD);
#endif
   video_rate = 72;
   assert(Browser_Start(supports_worker) && !Browser_Start(supports_worker));
   assert(Browser_AudioFrames(444) == 445);
#ifdef DOLPHIN_AUDIO_PRODUCTION
   check_posts();
#endif
   for (int i = 0; i < 144; i++) {
      now = i * 1000.0 / 144;
      Browser_Tick();
      assert(Browser_Fence());
   }
   assert(iterations == 72);
   quitting = true;
   now = 1000;
   Browser_Tick();
   if (argc == 1) {
      // Pause has already canceled the next animation callback.
      assert(!Browser_Fence());
   } else {
      while (atomic_load(&ticks) > 0) sched_yield();
      Browser_Tick();
   }
   assert(shutdowns == 1 && exits == 1 && iterations == 73);
#ifdef DOLPHIN_AUDIO_PRODUCTION
   assert((stamp() & 15) == AUDIO_WORKER_EXIT);
#endif
   Browser_Tick();
   assert(!Browser_Fence() && shutdowns == 1 && exits == 1);
}
