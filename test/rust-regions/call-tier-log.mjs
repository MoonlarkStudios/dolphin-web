// SPDX-License-Identifier: GPL-2.0-or-later
// One synthetic module. Only the caller, the exercised callee and independent
// index-zero flush functions may be compiled. V8's decision lines
// have no module identity, so reject ambiguity rather than guessing.
import {inlineDecisions} from '../desktop/machine/path-inlining.mjs';

function check(ok) {
  if (!ok) throw Error('Unverified call tier trace');
}

export function callTierLog(lines, {target, leaf, ordinary = leaf, calls, normalFirst}, capped) {
  const {index, bodyBytes} = target;
  // The fixture's first two calls form the pair. The other sites are
  // unexecuted exits. A private copy may differ in both index and size.
  const cap = normalFirst ? 1 : 0, normal = 1-cap;
  const hot = capped ? leaf : ordinary, unused = capped ? ordinary : leaf;
  check(calls[cap]?.tail === true && calls[cap].target === leaf.index &&
    calls[normal]?.tail === false && calls[normal].target === ordinary.index &&
    calls[cap].block === calls[normal].block);
  for (const body of [leaf,ordinary])
    check(Number.isSafeInteger(body.index) && body.index > 0 && body.index !== index &&
      Number.isSafeInteger(body.bodyBytes) && body.bodyBytes > 0);
  if (ordinary.index === leaf.index)
    check(ordinary.bodyBytes === leaf.bodyBytes && ordinary.name === leaf.name);
  const prefix = '[function ' + index + ': ';
  const seen = new Set(), choices = new Map(), inlining = [];
  let pid, module, liftoff, turboFan, nodes, budget, limits, feedback;
  for (const line of lines) {
    check(!/\[err\].*(?:unrecognized flag|unknown flag|error.*flag)/i.test(line));
    const out = /\[pid=(\d+)\]\[out\] (.*)$/.exec(line);
    if (!out) continue;
    const text = out[2];
    pid ??= out[1];
    check(pid === out[1]);
    if (text.startsWith('Compiled function ')) {
      const event = /^Compiled function (0x[\da-f]+)#(\d+) using (Liftoff|TurboFan), .*? bodysize (\d+) codesize (\d+)(?: name (\S+))?$/.exec(text);
      check(event);
      const [, address, id, tier, length, size, name] = event;
      if (+id === 0) continue;
      const body = +id === index ? target : hot;
      module ??= address;
      const key = id + tier;
      check(+id === body.index && module === address && +length === body.bodyBytes &&
        +size > 0 && Number.isSafeInteger(+size) && !seen.has(key) &&
        (!name || name === body.name || name === 'wasm-function#' + id));
      seen.add(key);
      if (tier === 'TurboFan') check(seen.has(id+'Liftoff') && name);
      if (+id !== index) continue;
      if (tier === 'Liftoff') liftoff = +size;
      else {
        check(nodes);
        turboFan = +size;
      }
      continue;
    }
    if (unused.index !== hot.index) check(!text.startsWith('[function ' + unused.index + ': '));
    if (!text.startsWith(prefix)) continue;
    const entry = text.slice(prefix.length);
    // Eligibility can be reported again while another tier is compiling.
    // It is neither an optimization decision nor a second compilation.
    const eligible = /^call #(\d+) inlineable \(monomorphic\)\]$/.exec(entry);
    if (eligible) {
      check(liftoff && calls[+eligible[1]]);
      continue;
    }
    check(liftoff && !nodes);
    const root = /^expanding topmost caller\.\.\. budget=min\((\d+), (\d+)\), size (\d+)->(\d+) queueing (\d+) callee\(s\)\]$/.exec(entry);
    if (root) {
      check(!budget && +root[3] === bodyBytes && +root[4] === bodyBytes && +root[5] === calls.length);
      limits = [+root[1], +root[2]];
      budget = Math.min(...limits);
      check(limits.every(Number.isSafeInteger));
      continue;
    }
    check(budget > 0);
    const choice = /^in function (\d+), considering call #(\d+), case #0, to function (\d+) \(relative_call_count=(\d+\.\d{6}), size=(\d+), score=[\d.]+\)\.\.\. (.+)\]$/.exec(entry);
    if (choice) {
      const [, owner, ordinal, callee, count, size, reason] = choice;
      if (+owner !== index) {
        check(+owner === hot.index); // Decisions inside the exercised callee.
        continue;
      }
      const site = +ordinal, call = calls[site];
      check(call?.target === +callee && !choices.has(site));
      const active = site === (capped ? cap : normal);
      if (site === cap || site === normal)
        check(+size === (site === cap ? leaf : ordinary).bodyBytes);
      // Compiler feedback is a relative weight. Only the independently
      // checked guest result and depth counter give exact call counts.
      check(Number.isFinite(+count) && (+count > 0) === active);
      if (active) feedback = +count;
      let decision;
      if (reason === 'not called often enough') decision = 'frequency';
      else {
        // This fixture has a single used edge, so its first candidate
        // must start at the original body size. Reject another model.
        const step = /^budget=min\((\d+), (\d+)\), size (\d+)->(\d+) (not enough inlining budget|decided to inline! queueing \d+ callee\(s\))$/.exec(reason);
        check(step && active && +step[1] === limits[0] && +step[2] === limits[1] &&
          +step[3] === bodyBytes && +step[4] === bodyBytes + hot.bodyBytes);
        decision = step[5] === 'not enough inlining budget' ? 'budget' : 'inline';
        check((decision === 'budget') === (+step[4] > budget));
      }
      choices.set(site, decision);
      continue;
    }
    const inline = /^inlining direct (tail )?call #(\d+) to function (\d+)\]$/.exec(entry);
    if (inline) {
      inlining.push({tail:!!inline[1],site:+inline[2],target:+inline[3]});
      continue;
    }
    const summary = /^emitted (\d+) nodes\]$/.exec(entry);
    check(summary && +summary[1] > 0);
    nodes = +summary[1];
  }
  check(liftoff && turboFan && seen.has(hot.index+'Liftoff') && choices.size === calls.length);
  const decide = inlineDecisions(calls, inlining);
  const result = decide(calls[0].block, leaf.index, normalFirst, ordinary.index);
  for (const [site, reason] of choices)
    check((reason === 'inline') === inlining.some(row => row.site === site));
  return {liftoff, turboFan, nodes, budget, feedback, ...result,
    capReason:choices.get(cap), normalReason:choices.get(normal)};
}
