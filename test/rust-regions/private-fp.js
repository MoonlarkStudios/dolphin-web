// SPDX-License-Identifier: GPL-2.0-or-later
// Test-only. Run after entry ownership is final, on untouched C++ fragments.
const locals = [9,3,127,2,126,1,124,1,127,32,127,16,124,3,127,4,123];
const zero = [128,128,128,128,0];
const sync = [65,0, 32,0, 32,58, 54,2,240,5]; // fifth argument and downcount store
const resume = [32,0,40,2,240,5,33,58, 4,64,65,2,15,11, 11]; // reload, halt, end arm
const has = (bytes, at, expected) => expected.every((b,i) => bytes[at+i] === b);
const invalid = Symbol('unknown FP fragment');
function check(ok) {
  if (!ok) throw invalid;
}

// The fragment has yet to pass installation's normal Wasm validation.
// Bound each immediate before looking for the next opcode.
function reader(code, at) {
  function byte() {
    check(at < code.length);
    return code[at++];
  }
  function leb(signed = false, wide = false) {
    let value = 0;
    for (let shift = 0; ; shift += 7) {
      const b = byte();
      if (wide ? shift === 63 : shift === 28)
        check(wide ? b === 0 || b === 127 : signed ? b <= 7 || b >= 120 && b <= 127 : b <= 15);
      value |= (b & 127) << shift;
      if (b < 128) {
        if (signed && shift < 28 && b & 64) value |= -1 << (shift + 7);
        return value >>> 0; // i64 values are only skipped
      }
    }
  }
  function skip(n) {
    at += n;
    check(at <= code.length);
  }
  return {byte, leb, skip, position:() => at};
}

// All memory immediates in the pinned compiler address memory zero.
// Bit 6 would insert another immediate before the displacement.
function memory(r) {
  check(r.leb() < 64);
  r.leb();
}

function simd(r) {
  const op = r.leb();
  if (op <= 11 || op === 92 || op === 93 || (op >= 84 && op <= 91)) {
    memory(r);
    if (op >= 84 && op <= 91) r.byte();
  } else if (op === 12 || op === 13) r.skip(16);
  else if (op >= 21 && op <= 34) r.byte();
  else check(op <= 0x113);
}

function immediate(r, op, stack, localCount) {
  switch (op) {
    case 2: case 3: case 4: {
      const type = r.byte();
      check(stack.length < 128 && (type === 64 || (type >= 123 && type <= 127)));
      stack.push(op);
      break;
    }
    case 5: check(stack.at(-1) === 4); stack[stack.length-1] = 5; break;
    case 11: stack.pop(); break;
    case 12: case 13: check(r.leb() < stack.length); break;
    case 14:
      for (let n = r.leb() + 1; n; --n) check(r.leb() < stack.length);
      break;
    case 16: case 18: r.leb(); break;
    case 32: case 33: case 34: check(r.leb() < localCount); break;
    case 65: r.leb(true); break;
    case 66: r.leb(true,true); break;
    case 67: r.skip(4); break;
    case 68: r.skip(8); break;
    case 0xfc: check(r.leb() <= 7); break;
    case 0xfd: simd(r); break;
    default:
      if (op >= 40 && op <= 62) { memory(r); }
      else check(op === 0 || op === 1 || op === 15 || op === 26 || op === 27 || (op >= 69 && op <= 196));
  }
}

// EmitFpCall starts an else arm with ascending stores of dirty GPRs.
// Keep every one in the caller. Exclude memory and non-arithmetic helpers.
function arm(code, start, call) {
  if (start < 19 || call - start > 288 || !has(code, call - sync.length, sync) ||
      !has(code, call + 6, resume)) return null;
  let at = start, last = -1;
  while (has(code, at, [32,0,32])) {
    const reg = code[at+3] - 8, slot = 20 + reg*4;
    if (reg <= last || reg > 31 || !has(code, at+4, [54,2,slot]) ||
        (slot >= 128 && code[at+7] !== 1)) return null;
    last = reg;
    at += slot >= 128 ? 8 : 7;
  }
  if (!has(code, at, [32,0,65])) return null;
  const r = reader(code, at+3), word = r.leb(true);
  if (r.byte() !== 65) return null;
  const pc = r.leb(true);
  if ((pc & 3) || r.byte() !== 65 || !r.leb(true) || r.position() !== call - sync.length) return null;
  const op = word >>> 26, xo = (word >>> 1) & 31;
  if (!(op === 4 && xo >= 10 && xo <= 15) &&
      !([4,59,63].includes(op) && [18,20,21,23,24,25,26,28,29,30,31].includes(xo))) return null;
  return {pc, start, call, end:call + 6 + resume.length};
}

function findPairs(code, relocs) {
  const r = reader(code, 19), stack = [0], calls = [], pcs = new Set();
  let next = 0, start = -1, prior;
  while (stack.length) {
    const at = r.position(), op = r.byte();
    immediate(r, op, stack, 63 + code[17]);
    const end = r.position();
    if (op === 5) start = end;
    let patch;
    while (next < relocs.length && relocs[next].offset < end) {
      const site = relocs[next++], offset = site.offset;
      if (site.kind === 'hint') {
        check(offset === at && (op === 4 || op === 13) && typeof site.likely === 'boolean');
        continue;
      }
      check(!patch && offset > at && offset + 5 === end);
      patch = site;
      if (site.kind === 'heap') {
        check(site.form === 'const' ? op === 65 : site.form === 'offset' && op >= 40 && op <= 62);
      } else {
        check(offset === at + 1 && has(code, offset, zero));
        check(op === 16 ? site.kind === 'import' || site.kind === 'call' :
          op === 18 && (site.kind === 'jump' || site.kind === 'dispatch'));
      }
    }
    if (op !== 16 && op !== 18) continue;
    check(patch);
    if (patch.kind !== 'import' || patch.name !== 'fp') continue;
    check(Object.keys(patch).length === 3);
    const current = arm(code, start, at);
    // The two adjacent else arms must carry byte-identical flushes,
    // instruction, guest PC and cycle prefix. Count distinct guest sites.
    if (prior && current && prior.end + 1 === start &&
        prior.call - prior.start === at - start &&
        has(code, start, code.subarray(prior.start, prior.call))) {
      calls.push(prior.call, at);
      pcs.add(current.pc);
      prior = null;
    } else prior = current;
  }
  check(r.position() === code.length && next === relocs.length);
  return pcs.size >= 4 ? calls : null;
}

// Return new public call opcode offsets for optional execution probes.
// The only deleted bytes are the original downcount stores. Replace the
// zero fifth argument with local 58 and move its store into the shim.
export function outlineFp(f) {
  const {code, relocs} = f ?? {};
  if (f?.layout !== 0x225b3795 || f.cold !== undefined || !(code instanceof Uint8Array) ||
      code.length < 4096 || code.length > 1 << 20 || !Array.isArray(relocs) ||
      relocs.length > 16384 || !has(code,0,locals) || ![2,3].includes(code[17]) || code[18] !== 127 ||
      relocs.filter(r => r?.kind === 'import' && r.name === 'fp').length < 8 ||
      relocs.some(r => !Number.isInteger(r?.offset))) return null;
  const sorted = relocs.slice().sort((a,b) => a.offset - b.offset);
  let calls;
  try { calls = findPairs(code, sorted); }
  catch (error) { if (error === invalid) return null; throw error; }
  if (!calls) return null;

  const output = new Uint8Array(code.length - calls.length*8), sites = [];
  let from = 0;
  for (const call of calls) {
    const cut = call - sync.length, to = cut - sites.length*8;
    output.set(code.subarray(from, cut), from - sites.length*8);
    output.set([32,58], to);
    sites.push(to + 2);
    from = call;
  }
  output.set(code.subarray(from), from - sites.length*8);
  const moved = new Map();
  let i = 0;
  for (const r of sorted) {
    const shim = calls[i] + 1 === r.offset;
    if (shim) ++i;
    const offset = r.offset - i*8;
    moved.set(r, shim ? {kind:'privateFp',offset} : {...r,offset});
  }
  return {fragment:{...f, code:output, relocs:relocs.map(r => moved.get(r))}, pairs:calls.length/2, sites};
}

// Apply directly to the pinned module or after privateAssembler(source).
// Only modules with selected calls need the shim. Keep every function index,
// entry, table element and export stable by appending it after all bodies.
export function privateFpAssembler(source) {
  function patch(anchor, replacement) {
    const parts = source.split(anchor);
    if (parts.length !== 2) throw Error('Unexpected FP assembler source');
    source = parts.join(replacement);
  }
  const owners = source.includes('const LOCAL_FUNCTIONS = 3 + allBodies.length;') ? 'allBodies' : 'fragments';
  const names = 'const helperNames = [...used].sort();';
  patch(names, `const fpShim = fragments.some(f => f.relocs?.some(r => r.kind === "privateFp"));
  if (fpShim) {
    const sig = helpers?.fp;
    if (sig?.params?.length !== 5 || !sig.params.every(t => t === "i32") ||
        sig.results?.length !== 1 || sig.results[0] !== "i32")
      throw Error("Invalid FP helper signature");
    used.add("fp");
  }
  ${names}`);
  patch(`const LOCAL_FUNCTIONS = 3 + ${owners}.length;`,
    `const FP_LOCAL = FIRST + ${owners}.length;
  const LOCAL_FUNCTIONS = 3 + ${owners}.length + Number(fpShim);`);
  const index = 'if (r.kind === "import") index = helperIndex.get(r.name);';
  patch(index, index + `
      else if (r.kind === "privateFp") {
        if (!fpShim || fi >= fragments.length || opcode !== OP.call || Object.keys(r).length !== 2)
          throw Error("Invalid private FP call");
        index = FP_LOCAL;
      }`);
  patch('for (let i = 0; i < LOCAL_FUNCTIONS; i++) uleb(funcs, TYPE_STATE);',
    `for (let i = 0; i < LOCAL_FUNCTIONS; i++)
    uleb(funcs, fpShim && i === LOCAL_FUNCTIONS - 1 ? helperType[helperIndex.get("fp")] : TYPE_STATE);`);
  const bodies = 'for (const b of bodies) { uleb(code, b.length); bodyAt.push(code.length); append(b); }';
  patch(bodies, bodies + `
  if (fpShim) {
    const fp = [0, 32,0,32,4,54,2,240,5, 32,0,32,1,32,2,32,3,65,0,
      OP.call,...paddedUleb(helperIndex.get("fp")),OP.end];
    uleb(code,fp.length); append(fp);
  }`);
  const sub = 'const sub = (id, body) =>';
  patch(sub, 'if (fpShim) fnNames.push([FP_LOCAL, "private_fp"]);\n    ' + sub);
  return source;
}

export async function loadPrivateFpAssembler(source) {
  return import('data:text/javascript,' + encodeURIComponent(privateFpAssembler(source)));
}
