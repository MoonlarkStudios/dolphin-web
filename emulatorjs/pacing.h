// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once

#include <stdbool.h>
#include <stdint.h>

enum { DOLPHIN_MAX_TICKS = 2 };

// The browser owns this clock. Account for elapsed time even if there is no
// room in the worker queue. Saturation drops requests, never accrues a debt.
typedef struct {
   double previous_ms;
   double credit;
   bool active;
} dolphin_field_clock;

static inline int dolphin_due_fields(dolphin_field_clock *clock, double now_ms, bool pal)
{
   double elapsed = now_ms - clock->previous_ms;
   clock->previous_ms = now_ms;
   if (!clock->active || elapsed < 0 || elapsed > 100)
   {
      clock->active = true;
      clock->credit = 0;
      return 1;
   }
   clock->credit += elapsed * (pal ? 0.05 : 60.0 / 1001.0);
   // Tolerate sub-millisecond rAF jitter without changing the long-run rate.
   int due = (int)(clock->credit + 0.05);
   clock->credit -= due;
   return due < DOLPHIN_MAX_TICKS ? due : DOLPHIN_MAX_TICKS;
}

// Queue and target are stereo frames at the output rate. Pull from Dolphin's
// 48 kHz mixer, whose existing granule window handles small speed mismatches.
// Leave a packet of dead band and limit how far any single field can move.
static inline unsigned dolphin_audio_frames(unsigned nominal, int rate, int buffered, int capacity)
{
   if (rate <= 0 || capacity < 1024) return nominal;
   int target = rate * 38 / 1000;
   if (target > capacity - 256) target = capacity - 256;
   int error = (int)((int64_t)(target - buffered) * 48000 / rate) - (int)nominal;
   const int limit = (int)nominal / 3;
   if (error > 128)
      return nominal + (error - 128 < limit ? error - 128 : limit);
   if (error < -128)
      return nominal - (-error - 128 < limit ? -error - 128 : limit);
   return nominal;
}
