// SPDX-License-Identifier: GPL-2.0-or-later
// Diagnostic only. Compare the inputs to assembly independently of unit
// boundaries and translation order. No source or guest PCs leave the worker.
import {installRam} from './expressions.js';

const encode = new TextEncoder();
const u32 = n => Number.isInteger(n) && n >= 0 && n <= 0xffff_ffff;
const pc = n => u32(n) && n % 4 === 0;
const same = (a,b) => Array.isArray(a) && a.length === b.length && a.every((v,i) => v === b[i]);
const check = (ok,what) => { if (!ok) throw Error('Invalid placement proof ' + what); };

async function digest(bytes) {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256',bytes));
  return Array.from(hash,b => b.toString(16).padStart(2,'0')).join('');
}

// Apply the pinned assembler's siteHolds checks to the unassembled body.
// Only the live base varies. Preserve every byte of a memarg's displacement.
function normalize(code,{offset:at,name,form},bases) {
  const signed = form === 'const';
  check((signed || form === 'offset') && (name === 'ram_base' || name === 'l1_base'),'heap site');
  const top = code[at+4];
  check(code[at] >= 128 && code[at+1] >= 128 && code[at+2] >= 128 && code[at+3] >= 128 &&
    (top & 0xf0) === (signed && (top & 8) ? 0x70 : 0),'heap immediate');
  const value = (code[at] & 127) | ((code[at+1] & 127) << 7) |
    ((code[at+2] & 127) << 14) | ((code[at+3] & 127) << 21) | (top << 28);
  const delta = (value - bases[name === 'ram_base' ? 0 : 1]) >>> 0;
  check(signed ? code[at-1] === 0x41 && delta === 0 : delta < 65536,'heap value');
  installRam(code,at,delta);
}

// Keep original order, including duplicate hints. Patching overlapping
// immediates could otherwise mask an invalid live value.
function relocations({code,relocs}) {
  const offsets = new Set();
  return relocs.map(({kind,offset,name,targetPc,likely,form}) => {
    check(u32(offset) && offset < code.length,'relocation offset');
    if (kind === 'hint') {
      check(typeof likely === 'boolean','branch hint');
      return [kind,offset,likely];
    }
    check(offset > 0 && offset+5 <= code.length,'immediate');
    for (let i = offset-4; i <= offset+4; ++i) check(!offsets.has(i),'overlap');
    offsets.add(offset);
    if (kind === 'heap') return [kind,offset,name,form];
    if (kind === 'dispatch') return [kind,offset];
    if (kind === 'import') {
      check(typeof name === 'string' && name.length && name.length <= 128,'import');
      return [kind,offset,name];
    }
    check((kind === 'call' || kind === 'jump') && pc(targetPc),'guest transfer');
    return [kind,offset,targetPc];
  });
}

function snapshot(module,owner,f,claimed) {
  const header = encode.encode(JSON.stringify([module,owner,f.entry,f.layout,f.entries,claimed,
    relocations(f),f.code.length]));
  const bytes = new Uint8Array(header.length+f.code.length);
  bytes.set(header);
  const body = bytes.subarray(header.length);
  body.set(f.code);
  for (const r of f.relocs) if (r.kind === 'heap') normalize(body,r,f.heapBases);
  return bytes;
}

// Commit the complete changed owner before optional execution markers.
// Heap addresses depend on this process. All other bytes and relocation
// metadata, including the new MEM1 constant, must match on every launch.
export function placedSnapshot(fragment) {
  return snapshot(0,fragment.entry,fragment,fragment.entries);
}

function memberRecord(module,{entry,flags = 0,ranges,extraEntries = [],hash,sha256},reason) {
  check(pc(entry) && u32(flags) && /^[0-9a-f]{16}$/.test(hash) && /^[0-9a-f]{64}$/.test(sha256) &&
    Array.isArray(ranges) && ranges.length && ranges.every(r => Array.isArray(r) && r.length === 2 &&
      r.every(pc) && r[0] < r[1]) && Array.isArray(extraEntries) && extraEntries.every(pc),'member');
  return JSON.stringify([module,entry,flags,ranges,extraEntries,hash,sha256,reason]);
}

export function placementProof(tables,claims) {
  const portable = [];
  const members = new Set(), published = new Set(), parents = new WeakMap();
  const sources = [], bodies = [];
  const totals = {members:0,refused:0,fragments:0,continuations:0,claimed:0,entries:0,bytes:0,relocations:0};
  let pending = 0, session, closed = false, failed = false;

  // The optimizer can catch individual unit failures. Never issue a digest
  // for the remaining subset following a failed capture.
  function record(fn) {
    return (...args) => {
      check(!failed && !closed,'state');
      try {
        fn(...args);
      } catch (error) {
        failed = true;
        throw error;
      }
    };
  }

  // The translator calls this on each accepted continuation, including
  // resumed work. Overlapping source ranges do not establish ownership.
  function continuation(entry,fragment) {
    check(pc(entry) && entry !== fragment.entry && !parents.has(fragment) && ++pending <= 65536,
      'continuation');
    parents.set(fragment,entry);
  }

  function capture({module,members:unit},result,fragments) {
    check(u32(module) && unit.length && unit.length <= 100 &&
      totals.members+unit.length <= 65536 && result.fragments.length <= unit.length*32,'unit');
    const refused = new Map();
    for (const {entry,reason} of result.refused) {
      check(['hash-mismatch','untranslatable','too-large'].includes(reason) && !refused.has(entry),
        'refusal');
      refused.set(entry,reason);
    }
    const primary = new Set();
    for (const member of unit) {
      const entry = member.entry;
      check(!members.has(entry),'duplicate member');
      members.add(entry);
      sources.push(memberRecord(module,member,refused.get(entry) ?? null));
      if (!refused.delete(entry)) primary.add(entry);
    }
    check(!refused.size,'unknown refusal');
    totals.members += unit.length;
    totals.refused += result.refused.length;

    const local = new Set(), translated = new Set();
    let index = 0;
    for (const f of result.fragments) {
      check(f.code instanceof Uint8Array && f.code.length && Array.isArray(f.relocs) &&
        ++totals.fragments <= 65536 && (totals.bytes += f.code.length) <= 256*1024*1024 &&
        (totals.relocations += f.relocs.length) <= 4*1024*1024,'translation size');
      check(u32(f.layout) && f.layout && Array.isArray(f.heapBases) && f.heapBases.length === 2 &&
        f.heapBases.every(n => pc(n) && n),'layout');
      const key = [f.layout,...f.heapBases];
      session ??= key;
      check(same(key,session),'session');
      const owner = parents.get(f) ?? f.entry;
      check(primary.has(owner) && pc(f.entry) && Array.isArray(f.entries) &&
        f.entries.length <= 64 && f.entries.includes(f.entry) && f.entries.every(pc) &&
        new Set(f.entries).size === f.entries.length,'fragment');
      if (parents.delete(f)) {
        --pending;
        ++totals.continuations;
      } else {
        check(!translated.has(owner),'duplicate primary');
        translated.add(owner);
      }

      // Mirror claimEntries and bind its *actual* result to each translation,
      // including fully dropped fragments. Across modules Dolphin's first
      // installation wins, so reject ambiguous global ownership entirely.
      let entries = [];
      if (!local.has(f.entry)) {
        entries = f.entries.filter(e => !local.has(e));
        const out = fragments[index++];
        check(out && out.entry === f.entry && out.code === f.code && out.relocs === f.relocs &&
          out.layout === f.layout && out.heapBases === f.heapBases && same(out.entries,entries),'claim');
        for (const entry of entries) {
          check(!published.has(entry),'duplicate public entry');
          published.add(entry);
          local.add(entry);
        }
      }
      // Snapshot before assembly can transfer the backing buffer. Only
      // fixed-size hashes of the normalized translations survive each unit.
      const bytes = snapshot(module,owner,f,entries);
      const original = digest(bytes).catch(() => { failed = true; });
      bodies.push(original);
      // claimEntries can remove secondary entries. The original hash is
      // reusable only when the entire ownership list reaches assembly.
      if (claims && entries.length) claims.set(fragments[index-1],{
        module,owner,full:entries.length === f.entries.length ? original : undefined
      });
      if (tables) {
        const copy = tables.copy(bytes,f.code.length);
        portable.push(copy ? digest(copy).catch(() => { failed = true; }) : original);
      }
    }
    check(index === fragments.length && translated.size === primary.size,'coverage');
    totals.claimed += index;
    totals.entries += local.size;
  }

  async function report() {
    closed = true;
    check(!pending && !failed && totals.members,'incomplete');
    const hashes = await Promise.all(bodies);
    check(!failed,'hashing');
    const summary = JSON.stringify([sources.sort(),hashes.sort()]);
    const result = {digest:await digest(encode.encode(summary)),...totals};
    if (tables) {
      const sites = await tables.verify();
      const copies = await Promise.all(portable);
      check(!failed,'table comparison');
      const key = JSON.stringify([sources,copies.sort()]);
      result.tables = {...sites,digest:await digest(encode.encode(key))};
    }
    return result;
  }

  return {capture:record(capture),continuation:record(continuation),report};
}

// Apply the compiler only to proven assembly inputs. Keep the optimizer's
// own fragments intact for installation, invalidation and the raw proof.
export function placementBatch(bind,tables,pipeline,checked,outputTables) {
  const portable = [];
  const claims = new WeakMap(), hashes = [];
  const study = bind(placementProof(tables,claims));
  let failed = false, closed = false;

  function lower(fragments) {
    try {
      check(!failed && !closed && fragments.length,'batch state');
      return fragments.map(f => {
        const claim = claims.get(f);
        check(claim && claims.delete(f),'batch ownership');
        const out = pipeline.lower(f);
        check(out.entry === f.entry && out.entries === f.entries && out.heapBases === f.heapBases &&
          out.layout === f.layout && out.relocs.length === f.relocs.length,'batch identity');
        // Post-claim identity is independent of the optional cross-link
        // comparison. The latter only normalizes a verified diagnostic copy.
        // A separate audit rehashes even unchanged claims to catch a
        // pipeline that accidentally mutates a fragment in place.
        const reusable = !outputTables && out === f && claim.full;
        const bytes = reusable ? null : snapshot(claim.module,claim.owner,out,out.entries);
        const raw = reusable || digest(bytes).catch(() => { failed = true; });
        hashes.push(raw);
        if (outputTables) {
          const copy = outputTables.copy(bytes,out.code.length);
          portable.push(copy ? digest(copy).catch(() => { failed = true; }) : raw);
        }
        return out;
      });
    } catch (error) {
      // The optimizer may catch a failed assembly and continue to other units.
      failed = true;
      throw error;
    }
  }

  async function report(options) {
    closed = true;
    const result = await study.report(options);
    const {matched,...stats} = pipeline.report();
    const bodies = await Promise.all(hashes);
    check(!failed && bodies.length && bodies.length === result.proof.claimed &&
      stats.fragments === bodies.length && matched === (checked ? bodies.length : undefined),'batch coverage');
    result.batch = {...stats,digest:await digest(encode.encode(JSON.stringify(bodies.sort())))};
    if (outputTables) {
      const sites = await outputTables.verify();
      const copies = await Promise.all(portable);
      check(!failed && copies.length === bodies.length,'output table comparison');
      result.outputTables = {...sites,digest:await digest(encode.encode(JSON.stringify(copies.sort())))};
    }
    return result;
  }

  return {...study,lower,report};
}
