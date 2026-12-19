// SPDX-License-Identifier: GPL-2.0-or-later
import {packageWorker} from '../package-worker.mjs';

await packageWorker('libretro-build/region-split', [
  'DolphinWeb_AotTranslateSplitForTest',
  'DolphinWeb_AotTranslate', 'DolphinWeb_AotQueueRegion'
]);
