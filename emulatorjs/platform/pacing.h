// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once

#include <stdbool.h>
#include <stdint.h>

typedef struct {
   double reserve_ms;
   bool started;
} browser_audio_clock;

static inline int browser_audio_target(const browser_audio_clock *clock, int rate, int capacity)
{
   const int target = (int)(rate * (38 + clock->reserve_ms) / 1000);
   return target > capacity - 256 ? capacity - 256 : target;
}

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
   const int target = browser_audio_target(clock, rate, capacity);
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

// Guest worker experiment. Cover the next two field deadlines when less
// than a field is playable, including the first pull after a restore. Round
// up to a whole OpenAL packet, never past the existing adaptive target.
// Convert only the missing frames back to mixer units. The resampler can
// still vary the actual output, so observe the queue again on every pull.
static inline unsigned browser_audio_refill(const browser_audio_clock *clock,
      unsigned desired, unsigned nominal, int source_rate, int rate,
      int scheduled, int partial, int capacity)
{
   if (source_rate <= 0 || rate <= 0 || capacity < 1024) return desired;
   const int64_t field = (int64_t)nominal * rate;
   if ((int64_t)scheduled * source_rate >= field) return desired;

   const int target = browser_audio_target(clock, rate, capacity);
   const int available = (target - scheduled) / 256;
   if (available <= 0) return desired;
   const int64_t need = (2 * field + source_rate - 1) / source_rate - scheduled;
   const int64_t packets = (need + 255) / 256;
   const int64_t missing = 256 * (packets < available ? packets : available) - partial;
   const int64_t source = (missing * source_rate + rate - 1) / rate;
   return source > desired ? (unsigned)source : desired;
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
