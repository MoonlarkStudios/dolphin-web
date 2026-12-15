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
   const double step = elapsed * fps / 1000.0;
   clock->credit += step;
   // Near one field per refresh, a little jitter around a rounding boundary
   // can alternate skips and doubles. Prefer one until the accumulated error
   // reaches 3/4 field. Keep the fractional error even when changing cadence.
   const bool near_one = step >= 0.7 && step <= 1.3;
   int due = near_one && clock->credit >= 0.25 && clock->credit <= 1.75
         ? 1 : (int)(clock->credit + 0.5);
   clock->credit -= due;
   return due < BROWSER_MAX_TICKS ? due : BROWSER_MAX_TICKS;
}

typedef struct {
   double reserve_ms;
   bool started;
} browser_audio_clock;

// At mix time, aim to have one field left on the output clock. A partial
// packet counts towards the next write but cannot protect this deadline.
// Grow the reserve quickly at low water, then give back 1 ms per guest
// second. Ignore the intentionally empty first pull after a timeline reset.
static inline unsigned browser_audio_frames(browser_audio_clock *clock, unsigned nominal,
      int source_rate, int rate, int scheduled, int partial, int capacity)
{
   if (source_rate <= 0 || rate <= 0 || capacity < 1024) return nominal;
   const double field_ms = 1000.0 * nominal / source_rate;
   const double shortfall_ms = field_ms - 1000.0 * scheduled / rate;
   const bool recovering = clock->started && shortfall_ms > field_ms / 2;
   if (clock->started && shortfall_ms > 0)
      clock->reserve_ms += shortfall_ms < 6 ? shortfall_ms : 6;
   else
      clock->reserve_ms -= field_ms / 1000;
   if (clock->reserve_ms < 0) clock->reserve_ms = 0;
   if (clock->reserve_ms > 18) clock->reserve_ms = 18;
   clock->started = true;

   // The queue holds stereo output frames. Bound demand in source frames
   // and leave one packet free for the resampler and delivery jitter.
   int target = (int)(rate * (38 + clock->reserve_ms) / 1000);
   if (target > capacity - 256) target = capacity - 256;
   const int buffered = scheduled + partial;
   int error = (int)((int64_t)(target - buffered) * source_rate / rate) - (int)nominal;
   // A stalled producer cannot refill a nearly empty queue with small
   // corrections. Permit one extra field only below half a field of lead.
   const int limit = (int)nominal / 3;
   if (error > 128)
   {
      const int extra = recovering ? (int)nominal : limit;
      return nominal + (error - 128 < extra ? error - 128 : extra);
   }
   if (error < -128)
      return nominal - (-error - 128 < limit ? -error - 128 : limit);
   return nominal;
}

// A partly played packet still occupies a slot. Use only reclaimed slots
// for new output, leaving the staging packet for resampler rate correction.
static inline unsigned browser_audio_fit(unsigned desired, int source_rate, int rate,
      int free_frames, int partial)
{
   if (source_rate <= 0 || rate <= 0) return desired;
   if (free_frames <= partial) return 0;
   const int64_t room = (int64_t)(free_frames - partial) * source_rate / rate;
   return room < desired ? (unsigned)room : desired;
}
