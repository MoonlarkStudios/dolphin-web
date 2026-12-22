// SPDX-License-Identifier: GPL-2.0-or-later
// The replay compiler uses opaque profile indices. Only this adapter sees
// guest addresses, options, original module membership or live plan objects.
const u32 = n => Number.isInteger(n) && n >= 0 && n <= 0xffff_ffff;
const pc = n => u32(n) && n % 4 === 0;
const check = (ok, what) => { if (!ok) throw Error('Invalid placement ' + what); };

function training({owners,edges}) {
  check(Array.isArray(owners) && owners.length > 0 && owners.length <= 65536 &&
    Array.isArray(edges) && edges.length <= 1000000,'profile');
  const primary = new Map(), owned = new Set();
  for (const [i,o] of owners.entries()) {
    check(u32(o.group) && o.group < owners.length && u32(o.cpuUs) &&
      Array.isArray(o.entries) && o.entries.length > 0 && o.entries.length <= 64 &&
      o.entry === o.entries[0],'owner');
    primary.set(o.entry,i);
    for (const entry of o.entries) {
      check(pc(entry) && !owned.has(entry),'ownership');
      owned.add(entry);
    }
  }
  const arcs = edges.map(({from,to,kind,transfers}) => {
    check(primary.has(from) && primary.has(to) && from !== to &&
      ['direct','indirect'].includes(kind) && u32(transfers) && transfers > 0,'edge');
    return {a:primary.get(from),b:primary.get(to),kind,transfers};
  });
  return {primary,arcs,owners};
}

// Intersect full ranges in physical MEM1, including its cached and uncached
// aliases. The owner must be the only member covering its source.
function overlapping(functions) {
  const spans = [];
  const blocked = new Set();
  for (const f of functions) {
    for (const [start,end] of f.ranges) {
      if (!pc(start) || !pc(end) || start >= end) {
        blocked.add(f);
        continue;
      }
      const first = start & 0x3fff_ffff;
      const limit = first+(end-start);
      spans.push({first,limit,f});
    }
  }
  spans.sort((a,b) => a.first-b.first);
  let furthest;
  for (const span of spans) {
    if (furthest && span.first < furthest.limit) {
      blocked.add(span.f);
      blocked.add(furthest.f);
    }
    if (!furthest || span.limit > furthest.limit) furthest = span;
  }
  return blocked;
}

// The first experiment excludes large functions sharing the translator's
// continuation budget. The post-claim proof checks all owners, including
// untouched neighbors and refused translations.
function eligible(f,o,blocked) {
  if (blocked.has(f) || f.ranges.length !== 1 || !/^[0-9a-f]{16}$/.test(f.hash) ||
      !/^[0-9a-f]{64}$/.test(f.sha256)) return false;
  const [[start,end]] = f.ranges;
  return f.entry === start && start >= 0x80000000 && end <= 0x81800000 &&
    end-start <= 1024 && o.entries.every(p => p >= start && p < end);
}

async function digest(value) {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256',bytes));
  return Array.from(hash,b => b.toString(16).padStart(2,'0')).join('');
}

function transfers(owners,arcs,clusters) {
  const totals = {gained:0,lost:0,indirectGained:0,indirectLost:0};
  for (const {a,b,kind,transfers} of arcs) {
    if (!clusters.has(a) && !clusters.has(b)) continue;
    const before = owners[a].group === owners[b].group;
    const after = clusters.get(a) === clusters.get(b);
    if (before === after) continue;
    const field = kind === 'direct' ? after ? 'gained' : 'lost' :
      after ? 'indirectGained' : 'indirectLost';
    totals[field] += transfers;
  }
  return totals;
}

// The optimizer sorts units by rank, retaining the exact order of members
// inside each unit. Snapshot the translation inputs before scheduling.
function unitKey(module,members) {
  return JSON.stringify([module,members.map(f =>
    [f.entry,f.flags ?? 0,f.hash,f.sha256,f.ranges,f.extraEntries ?? []])]);
}

export function placement(profile,apply,policy,proof,join) {
  const {primary,arcs,owners} = training(profile);
  const expected = new Set(), homes = new Map(), original = new Map(), reverse = new Map();
  const chosen = new Map(), charged = new Map(), claimed = new Set(), parents = new WeakMap();
  const proposal = [];
  const plan = {clusters:0,moved:0,gained:0,lost:0,indirectGained:0,indirectLost:0,cpuUs:0};
  let failed = false, closed = false;

  // A caught optimizer error must invalidate the entire receipt.
  function record(fn) {
    return (...args) => {
      check(!failed && !closed,'session');
      failed = true;
      fn(...args);
      failed = false;
    };
  }

  function verifyHome(entry,id) {
    const home = homes.get(entry), group = owners[id].group;
    check(home && (!original.has(group) || original.get(group) === home) &&
      (!reverse.has(home) || reverse.get(home) === group),'original grouping');
    original.set(group,home);
    reverse.set(home,group);
  }

  function group(image,groups) {
    if (!groups.length) return;
    const indices = groups.flat();
    check(indices.length && new Set(indices).size === indices.length &&
      indices.every(i => u32(i) && image.functions[i]),'input units');
    const blocked = overlapping(indices.map(i => image.functions[i]));
    const members = new Map();
    for (const unit of groups) {
      for (const index of unit) {
        const f = image.functions[index];
        check(!homes.has(f.entry),'duplicate member');
        homes.set(f.entry,unit);
        const id = primary.get(f.entry);
        if (id === undefined) continue;
        verifyHome(f.entry,id);
        if (eligible(f,owners[id],blocked)) members.set(id,index);
      }
    }
    if (members.size) propose(image,groups,members);
    // Experimental joins must preserve the underlying proposal and be
    // covered by the very same scheduling and post-claim proof.
    if (join) {
      check(apply,'join control');
      join.group(image,groups,members,primary);
    }
    for (const unit of groups) {
      const key = unitKey(image.id,unit.map(i => image.functions[i]));
      check(unit.length && !expected.has(key),'proposed unit');
      expected.add(key);
    }
  }

  function propose(image,groups,members) {
    // Provide the entire graph, with only this image's movable members
    // enabled. Locked endpoints still price displaced local links.
    check(policy.begin_v1(owners.length) === 1,'initialization');
    for (const [i,o] of owners.entries())
      check(policy.member_v1(i,o.group,+members.has(i),o.cpuUs) === 1,'member submission');
    for (const {a,b,transfers} of arcs)
      check(policy.edge_v1(a,b,transfers) === 1,'edge submission');
    check(policy.plan_v1() === 1,'policy');
    const units = new Map(), removed = new Set();
    for (const [i,o] of owners.entries()) {
      const cluster = policy.cluster_v1(i) >>> 0;
      if (!cluster) continue;
      check(cluster <= 8 && members.has(i) && !chosen.has(i),'selection');
      const index = members.get(i);
      if (!units.has(cluster)) units.set(cluster,[]);
      units.get(cluster).push(index);
      removed.add(index);
      chosen.set(i,plan.clusters+cluster);
      plan.cpuUs += o.cpuUs;
    }
    const added = [];
    for (let c = 1; c <= units.size; ++c) {
      const unit = units.get(c);
      check(unit?.length >= 2 && unit.length <= 24,'cluster');
      added.push(unit);
      proposal.push([image.id,unit.map(i => {
        const f = image.functions[i];
        return [f.entry,f.sha256,f.ranges,f.extraEntries ?? []];
      })]);
    }
    plan.clusters += units.size;
    plan.moved += removed.size;
    if (!apply || !removed.size) return;
    const kept = groups.map(g => g.filter(i => !removed.has(i))).filter(g => g.length);
    groups.splice(0,groups.length,...kept,...added);
  }

  // claimEntries makes a shallow copy retaining the exact code object.
  function continuation(entry,fragment) {
    proof.continuation(entry,fragment);
    check(!parents.has(fragment.code),'continuation identity');
    parents.set(fragment.code,entry);
  }

  function capture(unit,result,fragments) {
    check(expected.delete(unitKey(unit.module,unit.members)),'realized unit');
    proof.capture(unit,result,fragments);
    for (const f of fragments) {
      const i = primary.get(f.entry);
      const o = owners[i], parent = parents.get(f.code) ?? f.entry;
      check(o && !claimed.has(i) && f.entries.length === o.entries.length &&
        f.entries.every((e,k) => e === o.entries[k]),'training roster');
      if (parent !== f.entry) {
        const source = unit.members.find(m => m.entry === parent);
        check(source?.ranges.some(([start,end]) => f.entry >= start && f.entry < end),
          'continuation source');
      }
      claimed.add(i);
      verifyHome(parent,i);
      check(!chosen.has(i) || parent === f.entry,'selected primary');
      const cluster = chosen.get(primary.get(parent));
      if (cluster !== undefined) charged.set(i,cluster);
    }
  }

  async function report({audit = false} = {}) {
    closed = true;
    check(!failed && !expected.size && claimed.size === owners.length,'coverage');
    join?.verify();
    const totals = {...plan,...transfers(owners,arcs,chosen)};
    check(!plan.clusters || totals.gained+totals.indirectGained > totals.lost+totals.indirectLost,
      'net transfers');
    const receipt = await proof.report();
    check(receipt.members === homes.size && receipt.claimed === claimed.size,'member count');
    const result = {applied:apply,plan:{...totals,digest:await digest(proposal)},proof:receipt};
    // Preserve the frozen proposal, even if including the continuations of
    // its selected members reverses the predicted gain. Audit both arms.
    if (audit) {
      const actual = transfers(owners,arcs,charged);
      let cpuUs = 0;
      for (const id of charged.keys()) cpuUs += owners[id].cpuUs;
      result.audit = {continuations:charged.size-chosen.size,...actual,
        net:actual.gained+actual.indirectGained-actual.lost-actual.indirectLost,cpuUs};
    }
    return result;
  }
  return {group:record(group),capture:record(capture),continuation:record(continuation),report};
}
