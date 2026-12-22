// SPDX-License-Identifier: GPL-2.0-or-later
// Compile a retained module in a fresh sandboxed browser. Do not execute it.
import {join} from 'node:path';
import {machineChrome} from '../../rust-regions/machine-chrome.mjs';
import {inspect, paired} from './compare.mjs';

const [native, browser, scene, index, out, option] = process.argv.slice(2);
if (!out || !/^[1-9]\d*$/.test(index) || (option !== undefined && option !== '--no-inline') ||
    process.argv.length > 8) throw Error('Expected NATIVE_DIR BROWSER_DIR SCENE RANK OUT [--no-inline]');
const pair = paired(native, browser, scene);
const rank = Number(index);
const row = pair.rows[rank - 1];
if (!row?.body.digest || row.exact.length !== 1)
  throw Error('Expected one native match for a retained browser body');
const {body} = row;
await machineChrome(join(pair.folder, body.digest + '.wasm'), body.index, out,
  {noInline:option === '--no-inline'});
console.log(JSON.stringify(await inspect(pair, rank, out)));
