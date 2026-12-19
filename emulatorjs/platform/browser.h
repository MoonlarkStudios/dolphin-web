// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once
#include <stdbool.h>

// One RetroArch instance per browser runtime. Start only after loading
// content. The core must support synchronous browser callbacks and keep
// its execution resources alive until frontend shutdown.
bool Browser_Start(int (*can_run)(void));
int Browser_Fence(void);
void Browser_ResetClock(void);
bool Browser_Dispatch(void (*callback)(void*), void* context);
unsigned Browser_AudioFrames(unsigned nominal);
unsigned Browser_AudioDemand(unsigned nominal, int source_rate);
void Browser_ClearAudio(void);
bool Browser_ResetResampler(void);
const char *Browser_AudioStats(void);
void Browser_Tick(void);
bool Browser_DeferExit(void);
