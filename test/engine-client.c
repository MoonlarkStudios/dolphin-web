// SPDX-License-Identifier: GPL-2.0-or-later
// Build separately as C to check both linkage and game metadata layout
// against the C++ implementation.
#include "../engine/engine.h"
#include <assert.h>
#include <string.h>

void boot_from_c(uint32_t queued) {
  dolphin_game game = {0};
  assert(dolphin_engine_boot("disc", queued, &game) == DOLPHIN_OK);
  assert(!strcmp(game.id, "ABCDEF") && game.pal && game.initial_frame == 19);
  assert(dolphin_engine_ready());
}
