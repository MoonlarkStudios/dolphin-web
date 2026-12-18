// SPDX-License-Identifier: GPL-2.0-or-later
// Same clock inputs and production policy on both targets. No wall clock,
// Dolphin, RetroArch or audio device. Only the test reports each decision.
#include "../platform/field-clock.h"
#include "../emulatorjs/platform/pacing.h"

#ifdef __wasm__
__attribute__((import_module("env"), import_name("observe")))
extern void observe(int due, unsigned requested, unsigned accepted, unsigned boosted, unsigned fit);
__attribute__((import_module("env"), import_name("observe_deadlines")))
extern void observe_deadlines(double now, double regular, double recovery);
#else
#include <stdio.h>
static void observe(int due, unsigned requested, unsigned accepted, unsigned boosted, unsigned fit)
{
   printf("%d %u %u %u %u\n", due, requested, accepted, boosted, fit);
}

static void observe_deadlines(double now, double regular, double recovery)
{
   // Preserve every bit of the double when Node reads the native reference.
   printf("%.17g %.17g %.17g\n", now, regular, recovery);
}
#endif

void replay(void)
{
   const int displays[] = {50, 60, 90, 120, 144};
   const int outputs[] = {44100, 48000};
   const double rates[] = {50, 60000.0 / 1001, 72};
   for (unsigned f = 0; f < sizeof(rates) / sizeof(*rates); ++f)
      for (unsigned d = 0; d < sizeof(displays) / sizeof(*displays); ++d)
         for (unsigned r = 0; r < sizeof(outputs) / sizeof(*outputs); ++r)
         {
            browser_field_clock field = {0};
            browser_audio_clock audio = {0};
            const unsigned nominal = (unsigned)(48000 / rates[f] + 0.5);
            double now = 0;
            for (int i = 0; i < 600; ++i)
            {
               // Jitter, a late callback, a hidden tab, a clock rewind
               // and a timeline reset. Vary audio headroom independently.
               now += 1000.0 / displays[d] + (i % 2 ? 0.75 : -0.75);
               if (i == 100) now += 73;
               if (i == 200) now += 60000;
               if (i == 300) now = 0;
               if (i == 400)
               {
                  field.active = false;
                  audio = (browser_audio_clock){0};
               }
               const int due = browser_due_fields(&field, now, rates[f]);
               const int scheduled = (i * 7 % 12) * 256;
               const int partial = i * 31 % 256;
               const unsigned requested = browser_audio_frames(&audio, nominal, 48000,
                     outputs[r], scheduled, partial, 2816);
               const unsigned accepted = browser_audio_fit(requested, 48000, outputs[r],
                     2816 - scheduled, partial);
               const unsigned boosted = browser_audio_refill(&audio, requested, nominal, 48000,
                     outputs[r], scheduled, partial, 2816);
               const unsigned fit = browser_audio_fit(boosted, 48000, outputs[r],
                     2816 - scheduled, partial);
               observe(due, requested, accepted, boosted, fit);
            }
         }

   // Feed both timer policies the same turns, independent of any display.
   for (unsigned f = 0; f < sizeof(rates) / sizeof(*rates); ++f)
   {
      browser_deadline_clock regular = {0}, recovery = {0};
      const double period = 1000.0 / rates[f];
      double now = 0;
      for (int i = 0; i < 600; ++i)
      {
         now += period + (i % 2 ? 0.75 : -0.75);
         if (i == 100) now += 73;
         if (i == 200) now += 60000;
         if (i == 300) now = 0;
         if (i == 400) regular.active = recovery.active = false;
         observe_deadlines(now,
               browser_next_deadline(&regular, now, period, false),
               browser_next_deadline(&recovery, now, period, true));
      }
   }
}

#ifndef __wasm__
int main(void)
{
   replay();
   return ferror(stdout);
}
#endif
