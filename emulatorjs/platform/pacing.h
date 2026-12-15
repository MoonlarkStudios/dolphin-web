// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once

#include <stdbool.h>
#include <stdint.h>

enum { BROWSER_MAX_TICKS = 2 };

// The browser owns this clock. Account for elapsed time even if there is no
// room in the worker queue. Saturation drops requests, never accrues a debt.
typedef struct {
   double previous_ms;
   double credit;
   bool active;
} browser_field_clock;

static inline int browser_due_fields(browser_field_clock *clock, double now_ms, double fps)
{
   double elapsed = now_ms - clock->previous_ms;
   clock->previous_ms = now_ms;
   if (!clock->active || elapsed < 0 || elapsed > 100)
   {
      clock->active = true;
      clock->credit = 0;
      return 1;
   }
   clock->credit += elapsed * fps / 1000.0;
   // Tolerate sub-millisecond rAF jitter without changing the long-run rate.
   int due = (int)(clock->credit + 0.05);
   clock->credit -= due;
   return due < BROWSER_MAX_TICKS ? due : BROWSER_MAX_TICKS;
}

// Queue and target are stereo frames at the output rate. Adjust in source frames
// only for cores whose mixer supports variable pull sizes.
// Leave a packet of dead band and limit how far any single field can move.
static inline unsigned browser_audio_frames(unsigned nominal, int source_rate, int rate, int buffered, int capacity)
{
   if (source_rate <= 0 || rate <= 0 || capacity < 1024) return nominal;
   int target = rate * 38 / 1000;
   if (target > capacity - 256) target = capacity - 256;
   int error = (int)((int64_t)(target - buffered) * source_rate / rate) - (int)nominal;
   const int limit = (int)nominal / 3;
   if (error > 128)
      return nominal + (error - 128 < limit ? error - 128 : limit);
   if (error < -128)
      return nominal - (-error - 128 < limit ? -error - 128 : limit);
   return nominal;
}
