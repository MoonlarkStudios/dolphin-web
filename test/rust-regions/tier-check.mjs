// SPDX-License-Identifier: GPL-2.0-or-later
// Optional synthetic calibration. Run with Node, without any game or player.
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {chromiumOptions} from '../chromium.mjs';

const modes = {normal:'', liftoff:'--liftoff-only', optimizing:'--no-liftoff'};
const names = ['heavy', 'light'];
const intervalUs = 1000;

// Each named function sums or subtracts N..1 modulo 2^32. The varying
// trip counts keep the timer from repeatedly landing in the same loop.
function workload() {
  const vec = a => [a.length, ...a]; // all encoded lengths fit in one byte
  const name = s => vec([...new TextEncoder().encode(s)]);
  const section = (id, a) => [id, ...vec(a)];
  const body = op => vec([1,1,0x7f, 3,0x40, 0x20,1, 0x20,0, op, 0x21,1,
    0x20,0, 0x41,1, 0x6b, 0x22,0, 0x0d,0, 0x0b, 0x20,1, 0x0b]);
  const functions = [2, 0,...name('heavy'), 1,...name('light')];
  const bytes = Uint8Array.of(0,97,115,109,1,0,0,0,
    ...section(1, [1,0x60,1,0x7f,1,0x7f]), ...section(3, [2,0,0]),
    ...section(7, [2,...name('heavy'),0,0,...name('light'),0,1]),
    ...section(10, [2,...body(0x6a),...body(0x6b)]),
    ...section(0, [...name('name'),1,...vec(functions)]));
  const {heavy, light} = new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports;
  for (let i = 0; i < 512; ++i) {
    const n = 200000 + i * 7919 % 100000, m = n * 4;
    if (heavy(m) !== (m * (m + 1) / 2 | 0) || light(n) !== (-n * (n + 1) / 2 | 0))
      throw Error('Incorrect synthetic output');
  }
}

async function capture(mode) {
  const {chromium} = await import('playwright');
  const options = chromiumOptions({softwareGL:true});
  const flags = ['--prof', '--logfile=-', '--no-logfile-per-isolate',
    '--no-log-source-code', '--no-log-source-position',
    '--prof-sampling-interval=' + intervalUs, modes[mode]].filter(Boolean);
  options.args.push('--disable-gpu', '--js-flags=' + flags.join(' '));
  const browser = await chromium.launch(options);
  try {
    const page = await browser.newPage();
    await page.evaluate(workload);
    console.log(browser.version());
  } finally {
    await browser.close();
  }
}

function address(text) {
  if (!/^0x[0-9a-f]+$/i.test(text)) throw Error('Invalid address format');
  return BigInt(text);
}

function analyze(log, mode) {
  const ranges = [], ticks = [];
  let streams = 0;
  for (const line of log.split('\n')) {
    if (/\[err\].*(?:unrecognized flag|unknown flag|error.*flag)/i.test(line))
      throw Error('Unsupported V8 switches');
    const record = /\[out\] (.*)$/.exec(line)?.[1];
    if (!record) continue;
    const fields = record.split(',');
    const [kind, tag, type, time, start, size, name, identity, marker] = fields;
    if (kind === 'profiler' && tag === 'begin') {
      if (Number(type) !== intervalUs) throw Error('Unexpected sampling interval');
      ++streams;
    } else if (kind === 'code-creation') {
      if (!/^\d+$/.test(time) || !/^[1-9]\d*$/.test(size)) throw Error('Malformed code record');
      const lo = address(start);
      const range = {lo, hi:lo + BigInt(size)};
      if (names.includes(name)) {
        if (tag !== 'JS' || type !== '5' || fields.length !== 9 || !['', '*'].includes(marker))
          throw Error('Unknown Wasm tier encoding');
        Object.assign(range, {name, identity:address(identity), tier:marker ? 'optimizing' : 'liftoff'});
      }
      ranges.push(range);
    } else if (kind === 'tick') {
      if (fields.length < 6 || fields.includes('overflow')) throw Error('Incomplete tick stream');
      // Count only the sampled instruction pointer. Stack frames and
      // external callback addresses cannot establish an executing tier.
      ticks.push(fields[3] === '0' ? address(fields[1]) : null);
    } else if (kind === 'code-move' || kind === 'code-delete') {
      throw Error('Code lifetime changed during calibration');
    }
  }
  if (!streams || !ticks.length) throw Error('Missing V8 profiler output');
  // Browser stdout merges isolates and their clocks. Require globally
  // disjoint synthetic ranges for the whole capture, in any record order.
  const targets = ranges.filter(r => r.name);
  for (const r of targets) {
    if (ranges.some(s => s !== r && s.lo < r.hi && r.lo < s.hi))
      throw Error('Ambiguous synthetic code range');
  }
  const expected = mode === 'normal' ? ['liftoff', 'optimizing'] : [mode];
  const result = {mode, streams, ticks:ticks.length, unmatched:ticks.length};
  const identities = new Set();
  for (const name of names) {
    const parts = targets.filter(r => r.name === name);
    if (parts.length !== expected.length || !expected.every(tier => parts.some(r => r.tier === tier)))
      throw Error('Expected tiers unavailable or switches ignored');
    if (new Set(parts.map(r => r.identity)).size !== 1 || identities.has(parts[0].identity))
      throw Error('Ambiguous synthetic function identity');
    identities.add(parts[0].identity);
    const counts = {liftoff:0, optimizing:0};
    for (const {lo, hi, tier} of parts)
      counts[tier] = ticks.filter(pc => pc !== null && lo <= pc && pc < hi).length;
    const leaves = counts.liftoff + counts.optimizing;
    if (!leaves || (mode === 'normal' && !counts.optimizing))
      throw Error('Insufficient synthetic execution samples');
    result[name] = {ranges:parts.length, leaves, ...counts};
    result.unmatched -= leaves;
  }
  if (result.heavy.leaves <= result.light.leaves) throw Error('Unequal work was not resolved');
  return result;
}

if (process.argv[2] === '--capture' && Object.hasOwn(modes, process.argv[3])) {
  await capture(process.argv[3]).catch(() => { process.exitCode = 1; });
} else {
  // Keep Playwright's browser output entirely inside bounded child pipes.
  for (const mode of Object.keys(modes)) {
    const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--capture', mode],
      {env:{...process.env, DEBUG:'pw:browser', DEBUG_COLORS:'0', DEBUG_FILE:''},
        encoding:'utf8', maxBuffer:8 << 20, timeout:60000});
    const version = child.stdout?.trim();
    if (child.status !== 0 || !/^\d+(?:\.\d+){3}$/.test(version))
      throw Error(mode + ' synthetic browser or workload failed');
    console.log(JSON.stringify({version, intervalUs, ...analyze(child.stderr, mode)}));
  }
}
