// SPDX-License-Identifier: GPL-2.0-or-later
// Offline analysis of retained modules and separate block counters.
// Never instantiate input or put identifiers, words or traces in the report.
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {regionProfile} from '../region-profile.mjs';
import {checkActive, matchPlan} from './active-blocks.mjs';
import {load} from './compare.mjs';
import {browserWeights} from './weights.mjs';

function requireShape(ok) {
  if (!ok) throw Error('Unrecognized retained region');
}

const decoder = new TextDecoder('utf-8', {fatal:true});
function reader(bytes) {
  let at = 0;
  function byte() {
    requireShape(at < bytes.length);
    return bytes[at++];
  }
  function uint() {
    let n = 0;
    for (let mul = 1; mul <= 2 ** 28; mul *= 128) {
      const x = byte();
      n += (x & 127) * mul;
      if (x < 128) {
        requireShape(n <= 0xffffffff);
        return n;
      }
    }
    throw Error('Overlong region integer');
  }
  function signed() {
    let value = 0;
    for (let shift = 0; shift <= 28; shift += 7) {
      const part = byte();
      value |= (part & 127) << shift;
      if (part < 128) {
        if (shift < 28 && (part & 64)) value |= -1 << (shift + 7);
        return value >>> 0;
      }
    }
    throw Error('Invalid region immediate');
  }
  function take(size) {
    const start = at;
    at += size;
    requireShape(at <= bytes.length);
    return bytes.subarray(start, at);
  }
  return {byte, uint, signed, take, vector:() => take(uint()), name:() => decoder.decode(take(uint())),
    more:() => at < bytes.length, position:() => at};
}

function importedFunctions(input) {
  const imports = [];
  for (let i = input.uint(); i; --i) {
    requireShape(input.name() === 'env');
    const name = input.name(), kind = input.byte();
    if (kind === 0) {
      imports.push(name);
      input.uint();
    } else if (kind === 1) {
      requireShape(name === 'table' && input.byte() === 0x70 && input.uint() === 0);
      input.uint();
    } else {
      requireShape(kind === 2 && name === 'memory' && input.uint() === 3);
      input.uint();
      input.uint();
    }
  }
  requireShape(!input.more() && imports.at(-1) === 'region_chain');
  return imports;
}

function namesOf(section) {
  const names = new Map();
  while (section.more()) {
    const kind = section.byte(), input = reader(section.vector());
    if (kind !== 1) continue;
    for (let n = input.uint(); n; --n) {
      const index = input.uint();
      requireShape(!names.has(index));
      names.set(index, input.name());
    }
    requireShape(!input.more());
  }
  requireShape(names.size === new Set(names.values()).size);
  return names;
}

// Decode the pinned assembler's chained modules. These private views never
// leave the analysis process. A function's offsets include its local groups.
export function readRegion(bytes) {
  requireShape(WebAssembly.validate(bytes));
  const mod = reader(bytes);
  mod.take(8);
  const sections = new Map();
  while (mod.more()) {
    const kind = mod.byte(), data = reader(mod.vector());
    const id = kind || data.name();
    if (![2, 10, 'name', 'region-entries', 'metadata.code.branch_hint'].includes(id)) continue;
    requireShape(!sections.has(id));
    sections.set(id, data);
  }
  requireShape(sections.size === 5);
  const imports = importedFunctions(sections.get(2));
  const names = namesOf(sections.get('name'));
  const inner = imports.length + 1;
  requireShape(/^r[0-9a-f]{8}_inner$/.test(names.get(inner)));
  const entries = [], roster = sections.get('region-entries');
  while (roster.more()) {
    const a = roster.take(4);
    const pc = (a[0] | a[1] << 8 | a[2] << 16 | a[3] << 24) >>> 0;
    requireShape(!(pc % 4) && (!entries.length || pc > entries.at(-1)));
    entries.push(pc);
  }
  requireShape(entries.length > 0);
  const bodies = new Map(), code = sections.get(10);
  for (let n = code.uint(); n; --n) {
    const index = imports.length + bodies.size;
    requireShape(names.has(index));
    bodies.set(index, {code:code.vector(), hints:new Map()});
  }
  requireShape(!code.more() && bodies.size === names.size);
  const hints = sections.get('metadata.code.branch_hint');
  let prior = -1;
  for (let n = hints.uint(); n; --n) {
    const index = hints.uint(), body = bodies.get(index);
    requireShape(index > prior && body);
    prior = index;
    let last = -1;
    for (let k = hints.uint(); k; --k) {
      const offset = hints.uint();
      requireShape(offset > last && [4, 13].includes(body.code[offset]) && hints.byte() === 1);
      const likely = hints.byte();
      requireShape(likely <= 1);
      body.hints.set(offset, Boolean(likely));
      last = offset;
    }
  }
  requireShape(!hints.more());
  return {imports, names, entries:Uint32Array.from(entries), bodies, inner};
}

// Produce a separate, compile-only diagnostic module. All imports,
// entries, sibling bodies and names stay unchanged. Only a complete
// replacement and the moved branch hints for this function can differ.
export function replaceRegionBody(bytes,index,{code,hints}) {
  const original = readRegion(bytes);
  const prior = original.bodies.get(index);
  requireShape(prior && code instanceof Uint8Array && hints instanceof Map &&
    prior.hints.size === hints.size);
  const moves = [...hints];
  let next = 0;
  for (const [old,likely] of prior.hints) {
    const [offset,flag] = moves[next++];
    requireShape(flag === likely && code[offset] === prior.code[old]);
  }

  function uint(n) {
    requireShape(Number.isSafeInteger(n) && n >= 0 && n <= 0xffffffff);
    const parts = [];
    do {
      parts.push((n & 127) | (n >= 128 ? 128 : 0));
      n >>>= 7;
    } while (n);
    return Uint8Array.from(parts);
  }
  const vector = data => [uint(data.length),data];
  const input = reader(bytes);
  const chunks = [input.take(8)];
  while (input.more()) {
    const start = input.position();
    const kind = input.byte(), payload = input.vector(), r = reader(payload);
    const id = kind || r.name();
    if (id !== 10 && id !== 'metadata.code.branch_hint') {
      chunks.push(bytes.subarray(start,input.position()));
      continue;
    }
    const size = r.uint();
    const fields = [payload.subarray(0,r.position())];
    for (let i = 0; i < size; ++i) {
      const at = r.position();
      if (id === 10) {
        r.vector();
        if (original.imports.length+i === index) {
          fields.push(...vector(code));
          continue;
        }
      } else {
        const owner = r.uint(), length = r.uint();
        for (let j = 0; j < length; ++j) {
          r.uint();
          r.take(2);
        }
        if (owner === index) {
          fields.push(uint(owner),uint(length));
          for (const [offset,likely] of hints) fields.push(uint(offset),Uint8Array.of(1,Number(likely)));
          continue;
        }
      }
      fields.push(payload.subarray(at,r.position()));
    }
    requireShape(!r.more());
    chunks.push(Uint8Array.of(kind),...vector(Buffer.concat(fields)));
  }
  const result = Buffer.concat(chunks);
  const checked = readRegion(result);
  const body = checked.bodies.get(index);
  requireShape(body.code.equals(code) && body.hints.size === hints.size &&
    moves.every(([offset,likely]) => body.hints.get(offset) === likely));
  return result;
}

// Skip complete immediates before looking for a call or a condition.
// Match the pinned translator's scalar and SIMD instructions. Modules
// have already passed Wasm validation, including LEB widths and types.
function immediate(r, op) {
  switch (op) {
    case 2: case 3: case 4: return r.byte();
    case 12: case 13: case 16: case 18: case 32: case 33: case 34: return r.uint();
    case 14:
      for (let k = r.uint() + 1; k; --k) r.uint();
      break;
    case 65: return r.signed();
    case 66:
      while (r.byte() >= 128) {}
      break;
    case 67: r.take(4); break;
    case 68: r.take(8); break;
    case 0xfc: requireShape(r.uint() <= 7); break;
    case 0xfd: {
      const sub = r.uint();
      if (sub <= 11 || sub === 0x5c || sub === 0x5d) {
        r.uint(); r.uint();
      } else if (sub === 12 || sub === 13) r.take(16);
      else if (sub >= 0x15 && sub <= 0x22) r.byte();
      else if (sub >= 0x54 && sub <= 0x5b) {
        r.uint(); r.uint(); r.byte();
      } else requireShape(sub <= 0x113);
      break;
    }
    default:
      if (op >= 0x28 && op <= 0x3e) {
        r.uint();
        return r.uint();
      }
      requireShape([0,1,5,11,15,26,27].includes(op) || op >= 0x45 && op <= 0xc4);
  }
}

const helpers = {
  read_u32:'integerMemory', read_u8:'integerMemory', read_u16:'integerMemory',
  write_u32:'integerMemory', write_u8:'integerMemory', write_u16:'integerMemory',
  lfs:'floatMemory', lfd:'floatMemory', stfs:'floatMemory',
  interpret:'interpret', system:'system', fp:'fp', fctiwz:'fp', fmr:'fp', fma:'fma',
  fastcheck_gpfifo:'gather'
};

const has = (code, at, bytes) => bytes.every((value,i) => value === code[at+i]);

// Match a complete fixed instruction sequence in an already validated
// arm. A matching byte string inside an immediate is never a witness.
export function countSequence(code,pattern) {
  const r = reader(code);
  let count = 0;
  while (r.more()) {
    const at = r.position();
    const op = r.byte();
    if (op === pattern[0] && has(code,at,pattern)) ++count;
    immediate(r,op);
  }
  return count;
}
const align = [0x20,1,0x41,3,0x71,0x45,0x71];
const halt = [4,0x40,0x41,2,15,11];
const registerTarget = [0x41,0x7c,0x71,0x21,57,0x1a];

// EmitFpCall passes four constants before EmitCallImport synchronizes
// downcount. Classify the guest opcode, not just the helper name. In
// particular, some stores and paired loads also use the fp import.
function fpCall(bytes) {
  const input = reader(bytes);
  requireShape(input.byte() === 32 && input.byte() === 0);
  function constant() {
    requireShape(input.byte() === 65);
    return input.signed();
  }
  const word = constant(), pc = constant();
  constant();
  requireShape(!(pc % 4) && constant() === 0 &&
    has(bytes, input.position(), [32,0,32,58,54,2,0xf0,5]) && input.position()+8 === bytes.length);
  const op = word >>> 26, xo = word >>> 1 & 31;
  const math = (op === 4 && xo >= 10 && xo <= 15) ||
    ([4,59,63].includes(op) && [18,20,21,23,24,25,26,28,29,30,31].includes(xo));
  const memory = (op >= 48 && op <= 57) || op === 60 || op === 61;
  return {pc, word, math, memory};
}

// Track the union of disfavored if arms. A br_if has no lexical arm.
// The outer branch delimiters and its predicate stay outside its count.
export function readSites(code, imports, hints, classifyFp = false, onCall, onDirect) {
  return walkSites(code,imports,hints,{classifyFp,onCall,onDirect});
}

// The label heads and all instruction boundaries come from the same walk.
// The top-level callback includes the closing end, but no nested arms.
export function walkSites(code, imports, hints, {classifyFp, onCall, onDirect, onTop, onFp, onF64Store, onInstruction}) {
  const r = reader(code);
  for (let n = r.uint(); n; --n) { r.uint(); r.byte(); }
  const counts = {}, tails = new Set(), blocks = [];
  const stack = [{op:0}];
  let cold = 0, coldBytes = 0, seen = 0, active, firstLabel = -1, lastLabel = -1;
  let pointer = false, next = 0, bodyDepth;
  const recent = new Uint32Array(8), fpSites = new Set();
  function record(kind) {
    counts[kind] = (counts[kind] ?? 0) + 1;
    if (active) active[kind] = (active[kind] ?? 0) + 1;
  }
  while (r.more()) {
    const at = r.position(), op = r.byte(), arg = immediate(r, op);
    const top = stack.at(-1), hint = hints.get(at);
    requireShape(top);
    onInstruction?.(active,at,op,arg,r.position());
    if (active && stack.length === bodyDepth) onTop?.(active,at,op,arg,r.position());
    if (hint !== undefined) {
      requireShape((op === 4 || op === 13) && typeof hint === 'boolean');
      ++seen;
    }
    if (op === 5 || op === 11) {
      if (top.cold) --cold;
      if (op === 5) requireShape(top.op === 4 && !top.otherwise);
    }
    if (cold) coldBytes += r.position() - at;

    if (op === 14) record('table');
    if (op === 0x39) onF64Store?.(arg);
    if (op === 16 || op === 18) onDirect?.(active,arg,op === 18);
    if (op === 16) {
      if (arg < imports.length) {
        const kind = helpers[imports[arg]];
        requireShape(typeof kind === 'string');
        record(kind);
        record('helper');
        if ((classifyFp || onFp) && imports[arg] === 'fp') {
          const site = fpCall(code.subarray(recent[next], at));
          onFp?.(active,site,cold > 0,top.alternate);
          const {pc, math, memory} = site;
          if (memory) record('fpMemory');
          if (math) {
            record('fpMath');
            if (cold) record('hintedMath');
            if (fpSites.has(pc)) record('duplicateMath');
            fpSites.add(pc);
          }
        }
        if (cold) {
          record('hintedHelper');
          if (kind === 'fp') record('hintedFp');
        }
      } else {
        record('guestCall');
        if (active) onCall?.(active,arg);
      }
    } else if (op === 18) {
      tails.add(arg);
      if (arg === imports.length + 1) record('inner');
    } else if (op === 32 && arg === 1 && has(code, at, align)) {
      record('alignment');
    } else if (op === 0x28 && pointer && code[at+1] === 2) {
      if (arg === 736) record('msr');
      if (arg === 748) record('exceptions');
      if (arg >= 4480 && arg < 4512 && !(arg % 4)) record('gqr');
      if ((arg === 864 || arg === 868) && has(code, r.position(), registerTarget))
        record(arg === 864 ? 'lr' : 'ctr');
    }
    recent[next] = at;
    next = (next + 1) % 8;
    pointer = op === 32 && arg === 0;

    // The original loop contains $D then one nested block per entry.
    // An end of $bi opens body i. The end of $D closes the last body.
    if (op >= 2 && op <= 4) {
      if (op === 4 && hint === false && has(code, at, halt)) record('halt');
      if (op === 3 && stack.length === 2 && !blocks.length) {
        let n = 0;
        while (has(code, r.position() + 2*n, [2,0x40])) ++n;
        if (n >= 2) {
          requireShape(n <= 65);
          for (let i = 1; i < n; ++i) blocks.push({});
          firstLabel = r.position();
          lastLabel = firstLabel + 2 * (n-1);
        }
      }
      const label = at >= firstLabel && at <= lastLabel ? (lastLabel - at) / 2 : undefined;
      const frame = {op, hint, label, cold:hint === false};
      if (onFp && op === 4) {
        // The previous instruction boundary rules out a matching pair
        // of bytes inside some other instruction's immediate.
        frame.constantTrue = recent[(next+6)%8] === at-2 && has(code,at-2,[65,1]);
        frame.thenStart = r.position();
      }
      stack.push(frame);
      if (hint === false) ++cold;
    } else if (op === 5) {
      top.otherwise = true;
      if (onFp) top.alternate = {
        constantTrue:top.constantTrue,then:code.subarray(top.thenStart,at)
      };
      top.cold = top.hint === true;
      if (top.cold) ++cold;
    } else if (op === 11) {
      stack.pop();
      if (top.label !== undefined) {
        active = blocks[top.label];
        bodyDepth = stack.length;
        fpSites.clear();
      }
    }
  }
  requireShape(!cold && !stack.length && seen === hints.size);
  return {counts, tails, blocks, coldBytes};
}

const labels = ['helper','hintedHelper','interpret','system','integerMemory','floatMemory','gather',
  'fp','hintedFp','fpMemory','fpMath','hintedMath','duplicateMath','fma','alignment','halt',
  'exceptions','gqr','msr','guestCall','ctr','lr'];

const bin = () => ({owners:0, percent:0});
function credit(group, percent) {
  ++group.owners;
  group.percent += percent;
}

// Modules were saved for the first 100 ranks. A retained module also
// contains other sampled functions. Require their exact unique assembly
// names, function indices and byte lengths before including their weights.
export function* retained(bodies, getModule, trackCalls = false, onFp) {
  const profiles = new Map(bodies.map(b => [b.name, b]));
  requireShape(profiles.size === bodies.length);
  const digests = new Set(), seen = new Set();
  for (const [i, b] of bodies.entries()) {
    if (i >= 100 && b.digest === undefined) continue;
    requireShape(/^[a-f0-9]{64}$/.test(b.digest));
    digests.add(b.digest);
  }
  for (const digest of digests) {
    const bytes = getModule(digest);
    requireShape(createHash('sha256').update(bytes).digest('hex') === digest);
    const m = readRegion(bytes);
    const members = trackCalls && new Set(m.entries);
    function called(block,index) {
      const name = m.names.get(index);
      if (index === m.inner+1 && /^r[0-9a-f]{8}_exit$/.test(name)) block.exitCall = true;
      else if (index > m.inner+1 && /^r[0-9a-f]{8}_f[0-9a-f]{8}$/.test(name))
        block.localCall = true;
    }
    let anchored = false;
    for (const [index, name] of m.names) {
      const body = profiles.get(name);
      if (!body) continue;
      const {code, hints} = m.bodies.get(index);
      requireShape(!seen.has(body) && index === body.index && body.wasmBytes === code.length &&
        (body.digest === undefined || body.digest === digest));
      if (body.digest) anchored = true;
      seen.add(body);
      const sites = walkSites(code, m.imports, hints, {
        classifyFp:true, onCall:trackCalls ? called : undefined, onFp
      });
      requireShape(sites.blocks.length > 0 && sites.blocks.length <= 64);
      yield {body, sites, innerBytes:m.bodies.get(m.inner).code.length, entries:m.entries.length,
        ...(trackCalls && {contains:pc => members.has(pc)})};
    }
    requireShape(anchored);
  }
  requireShape(bodies.every(b => !b.digest || seen.has(b)));
}

// Each matching owner contributes once per category. Never assign CPU
// to a branch, a helper call, or a block based on its number of visits.
export function summarizeSites(rows, total, counters) {
  requireShape(Number.isFinite(total) && total > 0);
  const groups = Object.fromEntries(labels.map(k => [k, {
    ...bin(), sites:0, marked:bin(), reached:bin(), repeated:bin(), starts:0
  }]));
  const covered = {...bin(), bytes:0, coldBytes:0, marked:bin(), starts:0, misses:0, early:0};
  const dispatch = () => ({...bin(), marked:bin(), withMiss:bin(), misses:0});
  const screens = {top100:bin(), cold:bin(), substantial:bin(), large:bin(),
    sparse:dispatch(), largeInner:dispatch(), largerThanOwner:dispatch()};
  for (const {body, sites, innerBytes, entries} of rows) {
    const {counts, blocks, coldBytes} = sites;
    const {wasmBytes, ms} = body;
    const percent = 100 * ms / total;
    const probe = counters.get(body.name);
    credit(covered, percent);
    covered.bytes += wasmBytes;
    covered.coldBytes += coldBytes;
    if (probe) {
      requireShape(blocks.length === probe.hits.length);
      credit(covered.marked, percent);
      covered.starts += probe.hits.reduce((a,b) => a+b, 0);
      covered.misses += probe.misses;
      covered.early += probe.early;
    }
    if (body.digest) credit(screens.top100, percent);
    if (coldBytes) credit(screens.cold, percent);
    if (coldBytes >= 256 && 4*coldBytes >= wasmBytes) credit(screens.substantial, percent);
    if (coldBytes >= 1024) credit(screens.large, percent);
    function mark(group) {
      credit(group, percent);
      if (!probe) return;
      credit(group.marked, percent);
      if (probe.misses) credit(group.withMiss, percent);
      group.misses += probe.misses;
    }
    if (blocks.length >= 8 && !counts.table) mark(screens.sparse);
    if (counts.inner && entries >= 1024) mark(screens.largeInner);
    if (counts.inner && innerBytes > wasmBytes) mark(screens.largerThanOwner);
    for (const [key, group] of Object.entries(groups)) {
      const n = counts[key];
      if (!n) continue;
      credit(group, percent);
      group.sites += n;
      if (n >= 4) credit(group.repeated, percent);
      if (!probe) continue;
      credit(group.marked, percent);
      let starts = 0;
      for (let i = 0; i < blocks.length; ++i) if (blocks[i][key]) starts += probe.hits[i];
      if (starts) credit(group.reached, percent);
      group.starts += starts;
    }
  }
  requireShape(covered.percent <= 100.001 && covered.coldBytes <= covered.bytes);
  return {covered, screens, groups};
}

function census(control, probe) {
  const {folder, guest, profile} = control;
  matchPlan(control.row, probe.row);
  browserWeights(profile, guest.thread);
  const {cpuMs, samples, percent} = regionProfile(guest.thread);
  const {preparation, rustHits} = probe.row.result;
  const verified = checkActive(profile.bodies, cpuMs, probe.profile, preparation.prepared.rust, rustHits);
  const counters = new Map(probe.profile.bodies.map(row => [row.name, row]));
  const rows = retained(profile.bodies, digest => readFileSync(join(folder, digest + '.wasm')));
  const report = summarizeSites(rows, cpuMs, counters);
  requireShape(report.covered.starts <= verified.all.visits && report.covered.early <= verified.early &&
    report.covered.misses <= verified.all.misses);
  return {samples, percent, owners:profile.bodies.length, ...report};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [browser, probes, scene] = process.argv.slice(2);
  if (!probes || process.argv.length > 5 || (scene !== undefined && !/^[A-E]$/.test(scene)))
    throw Error('Expected BROWSER_DIR COUNTER_DIR [SCENE]');
  const results = [];
  let identity;
  for (const key of scene ?? 'DABEC') {
    try {
      const control = load(browser, 'browser', key), probe = load(probes, 'multi', key);
      const {row} = control;
      const current = JSON.stringify([row.build, probe.row.build, row.result.browser, row.cpus, row.siblings]);
      identity ??= current;
      requireShape(current === identity);
      results.push({scene:key, ...census(control, probe)});
    } catch {
      throw Error('Invalid or incomplete fallback evidence for scene ' + key);
    }
  }
  for (const result of results) console.log(JSON.stringify(result));
}
