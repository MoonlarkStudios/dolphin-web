// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once

#include <stdbool.h>

// Both clocks use milliseconds from the same monotonic source within a
// session. Start a fresh timeline after a suspend or clock reversal.
static inline bool browser_clock_gap(double elapsed_ms)
{
   return elapsed_ms < 0 || elapsed_ms > 100;
}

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
   if (!clock->active || browser_clock_gap(elapsed))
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

// Timer-driven hosts run one field per turn. The caller owns the timer,
// queue and CPU, and clears active when starting a new timeline.
typedef struct {
   double previous_ms;
   double next_ms;
   bool active;
} browser_deadline_clock;

// Called at the start of a field. Return the next absolute deadline so
// work done in this turn counts toward the wait. A late deadline requests
// another turn as soon as possible, never multiple fields in this turn.
static inline double browser_next_deadline(browser_deadline_clock *clock,
      double now_ms, double period_ms, bool recovery)
{
   const double elapsed = now_ms - clock->previous_ms;
   clock->previous_ms = now_ms;
   if (!clock->active || (recovery && browser_clock_gap(elapsed)))
   {
      clock->active = true;
      clock->next_ms = now_ms + period_ms;
   }
   else
   {
      // Preserve fractional phase. The baseline discards lateness once the
      // next field is due. Recovery retains up to one more field of debt.
      const double earliest = recovery ? now_ms - period_ms : now_ms;
      const double next = clock->next_ms + period_ms;
      clock->next_ms = next < earliest ? earliest : next;
   }
   return clock->next_ms;
}
