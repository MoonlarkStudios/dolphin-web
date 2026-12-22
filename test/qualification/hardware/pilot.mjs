// SPDX-License-Identifier: GPL-2.0-or-later
// Calibration and holdout only. This opens no player or guest inputs.
import {chromium} from 'playwright';
import {chromiumOptions} from '../../chromium.mjs';
import {withHardware} from './index.mjs';
import {localPlan} from './isolation.mjs';
import {throughput} from './settings.mjs';
import {withWorker} from './worker.mjs';

const [, , name,cpus] = process.argv;
localPlan(name,cpus);
const options = chromiumOptions();
const context = await chromium.launchPersistentContext('',{...options,
  args:[...options.args,'--disable-gpu','--disable-software-rasterizer']});
const browser = context.browser();
try {
  const {hardware,result} = await withHardware(browser,name,cpus,
    () => withWorker(browser,async w => throughput(await w.triplet())));
  console.log(JSON.stringify({hardware,holdout:100 * result / hardware.before.base}));
} finally {
  await context.close();
}
