// SPDX-License-Identifier: GPL-2.0-or-later
import {packageWorker} from '../package-worker.mjs';

await packageWorker('libretro-build/audio-production', [
  'DolphinGuestAudioProduction', 'DolphinGuestService', 'DolphinGuestServiceStats',
  'DolphinWeb_RegionTransfers',
  'DolphinWeb_AotTranslate', 'DolphinWeb_AotQueueRegion'
]);
