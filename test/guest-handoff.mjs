// SPDX-License-Identifier: GPL-2.0-or-later
// Mirrors guest-handoff.h. No attempt moves the initial software FIFO target.
const maxUs = 500, sliceUs = 50, epsilon = 0.001;
const outcomes = ['none', 'drained', 'blocked', 'control', 'reached', 'timeouts', 'interrupted'];
const counters = ['offers', ...outcomes.slice(1), 'attempts', 'progressed', 'neededChunks',
  'advancedChunks', 'byVi', 'byViChunks', 'pauses', 'requestedUs'];
const times = ['elapsedUs', 'overshootUs', 'maxUs'];
const empty = () => Object.fromEntries([...counters, ...times].map(k => [k, 0]));
const count = n => Number.isSafeInteger(n) && n >= 0;
const duration = n => Number.isFinite(n) && n >= 0;
const modes = ['fresh', 'duplicate', 'unpaired'];

export function preViBudget(text, {variant, scheduling}) {
  if (text === undefined) return 0;
  if (!scheduling || !variant?.unmatched || variant.mode !== 29 || variant.build !== 'direct-regions' ||
      typeof text !== 'string' || !/^(0|[1-9]\d{0,2})$/.test(text) || Number(text) > maxUs)
    throw Error('Use BENCH_PRE_VI_US=0 to 500 with scheduled direct mode 29 diagnostics only');
  return Number(text);
}

function check(value) {
  if (!value) throw Error('Invalid pre-VI FIFO handoff evidence');
}

function checkGroup(g, budget, paired = true) {
  check(g && counters.every(k => count(g[k])) && times.every(k => duration(g[k])));
  const n = g.attempts, ready = n + g.control;
  check(n === g.reached + g.timeouts + g.interrupted &&
    g.offers === ready + g.blocked + g.drained && (budget ? !g.control : !n));
  check(g.progressed >= g.reached && g.progressed <= n && g.advancedChunks >= g.progressed &&
    Boolean(g.advancedChunks) === Boolean(g.progressed) && g.neededChunks >= ready &&
    Boolean(g.neededChunks) === Boolean(ready) && g.neededChunks - g.advancedChunks >= ready - g.reached &&
    g.byVi <= ready && g.byViChunks >= g.byVi && g.neededChunks - g.byViChunks >= ready - g.byVi);
  if (paired) check(g.byVi >= g.reached && g.byViChunks >= g.advancedChunks);
  else check(!g.byVi && !g.byViChunks);
  check(g.pauses >= n && g.pauses <= n * Math.ceil(budget / sliceUs) &&
    g.requestedUs >= n * Math.min(budget, sliceUs) && g.requestedUs >= g.pauses &&
    g.requestedUs <= Math.min(n * budget, g.pauses * sliceUs));
  check(g.maxUs <= g.elapsedUs + epsilon && g.elapsedUs <= n * g.maxUs + epsilon &&
    g.overshootUs <= g.elapsedUs + epsilon && g.maxUs <= budget + g.overshootUs + epsilon &&
    g.elapsedUs <= n * budget + g.overshootUs + epsilon &&
    g.overshootUs <= n * Math.max(0, g.maxUs - budget) + epsilon);
}

// Each observed forecast is counted once, even if it was replaced or
// never produced an interrupt. Such costs never enter either paired group.
export function summarizeHandoff({handoff, deadline}, intervals, expectedUs) {
  check(handoff && handoff.budgetUs === expectedUs && Array.isArray(handoff.rows) &&
    handoff.rows.length === intervals.length * 9);
  const result = {budgetUs:expectedUs, total:empty(), fresh:empty(), duplicate:empty(), unpaired:empty()};
  for (const [i, {picture}] of intervals.entries()) {
    const row = handoff.rows.slice(9 * i, 9 * i + 9);
    const [vi, paired, code, needed, advanced, byVi, pauses, requested, elapsed] = row;
    const [id, edge, , , copy, token, copyVi, tokenVi] = deadline.slice(i * 8, i * 8 + 8);
    const outcome = outcomes[code];
    check(row.slice(0, 8).every(count) && duration(elapsed) && vi === id && outcome &&
      paired <= 1 && (!paired || (code && edge === 4)) && advanced <= needed &&
      (paired ? byVi >= advanced && byVi <= needed : !byVi));
    if (!code) {
      // The first prediction may precede the end of warmup.
      check((!i || edge !== 4) && row.slice(1).every(n => !n));
      continue;
    }
    const attempt = code >= 4;
    check(Boolean(needed) === (outcome !== 'drained') &&
      (attempt ? expectedUs && (advanced === needed) === (outcome === 'reached') &&
        pauses && pauses <= Math.ceil(expectedUs / sliceUs) && requested > (pauses - 1) * sliceUs &&
        requested >= Math.min(expectedUs, sliceUs) && requested <= Math.min(expectedUs, pauses * sliceUs) &&
        (outcome !== 'timeouts' || requested + elapsed > expectedUs - 1)
        : !(advanced || pauses || requested || elapsed) && (!expectedUs || outcome !== 'control')));
    if (paired && needed === byVi)
      check((copy !== 2 || copyVi === 1) && (token !== 2 || tokenVi === 1));
    for (const g of [result.total, result[paired ? picture.kind : 'unpaired']]) {
      ++g.offers;
      ++g[outcome];
      if (!attempt && outcome !== 'control') continue;
      g.neededChunks += needed;
      g.byVi += Number(paired && needed === byVi);
      g.byViChunks += byVi;
      if (!attempt) continue;
      ++g.attempts;
      g.progressed += Number(advanced > 0);
      g.advancedChunks += advanced;
      g.pauses += pauses;
      g.requestedUs += requested;
      g.elapsedUs += elapsed;
      g.overshootUs += Math.max(0, elapsed - expectedUs);
      g.maxUs = Math.max(g.maxUs, elapsed);
    }
  }
  return result;
}

export function validateHandoff(deadline, expectedUs, wallMs = Infinity) {
  const h = deadline.handoff;
  check(h && count(h.budgetUs) && h.budgetUs <= maxUs &&
    (expectedUs === undefined || h.budgetUs === expectedUs));
  for (const name of modes) {
    checkGroup(h[name], h.budgetUs, name !== 'unpaired');
    if (name !== 'unpaired') check(h[name].offers <= deadline[name].edge.candidate);
  }
  const sum = key => modes.reduce((n, name) => n + h[name][key], 0);
  check(h.total && times.every(k => duration(h.total[k])) && counters.every(k => h.total[k] === sum(k)) &&
    ['elapsedUs', 'overshootUs'].every(k => Math.abs(h.total[k] - sum(k)) <= epsilon) &&
    h.total.maxUs === Math.max(...modes.map(name => h[name].maxUs)) &&
    h.total.elapsedUs <= wallMs * 1000 + epsilon &&
    h.total.offers + 1 >= deadline.fresh.edge.candidate + deadline.duplicate.edge.candidate &&
    h.total.offers <= deadline.fresh.fields + deadline.duplicate.fields);
}
