// SPDX-License-Identifier: GPL-2.0-or-later
// Static V8 x64 allocation evidence. Gap moves are scheduled parallel
// assignments. Final encoding can elide them or introduce extra moves.
import {chromeCounts} from '../../rust-regions/machine-instructions.mjs';

const stack = /^\[(?:fp_)?stack:(-?\d+)\|\w+\]$/;
const register = /^\[\w+\|R\|\w+\]$/;

function moves(group, result) {
  for (const move of group.split(';')) {
    // Bare destinations in V8's gap dump are eliminated moves.
    if (!move.includes('=')) continue;
    const [to, from, extra] = move.trim().split(' = ');
    if (extra !== undefined || !from) throw Error('Malformed parallel move');
    if (stack.test(to) && register.test(from)) ++result.spills;
    else if (register.test(to) && stack.test(from)) ++result.reloads;
    else if (stack.test(to) && stack.test(from)) ++result.stackCopies;
    else if (stack.test(to)) ++result.otherStackWrites;
    else if (move.includes('stack:')) throw Error('Unknown stack move');
  }
}

// Only indexed load/store instructions with explicit pinned-state
// displacements. Address register provenance does not survive this dump.
// Do not assign zero-displacement accesses to the PC.
function stateTransfer(line, output, state, onF64Store) {
  const mem = /\bX64Mov(l|dqu|sd) : MR1I \S+ \S+ #(-?\d+)(?:\s|$)/.exec(line);
  if (!mem) return;
  const offset = +mem[2], action = output ? 'Reads' : 'Writes';
  if (mem[1] === 'l') {
    if (offset === 4) ++state['npc' + action];
    if (offset >= 20 && offset <= 144 && !(offset % 4)) ++state['gpr' + action];
  } else if (offset >= 160 && offset < 672 && !(offset % (mem[1] === 'dqu' ? 16 : 8))) {
    ++state['fpr' + action];
    if (!output && mem[1] === 'sd') onF64Store?.(offset);
  }
}

// Match immediate comparisons to actual installed entries only. Keep the
// private set internal so two independent compilations can be intersected.
export function allocation(text, entries, onF64Store) {
  const chrome = chromeCounts(text);
  const slots = new Set(), compared = new Set();
  const stackMoves = {spills:0, reloads:0, stackCopies:0, otherStackWrites:0,
    instructionInputs:0, instructionOutputs:0};
  const control = {instructions:0, edges:0, decisionExcess:0, conditional:0, jumps:0, switches:0,
    returns:0, loopHeaders:0, deferred:0, noFrame:0};
  const calls = {direct:0, indirect:chrome.indirectCalls, directTail:0, indirectTail:0};
  const stateLike = {npcReads:0, npcWrites:0, gprReads:0, gprWrites:0, fprReads:0, fprWrites:0};
  let comparisons = 0, successors = 0, pending = false;
  for (const line of text.split('\n')) {
    if (/^B\d+:/.test(line)) {
      if (line.includes('(deferred)')) ++control.deferred;
      if (line.includes('(no frame)')) ++control.noFrame;
      if (line.includes('loop blocks:')) ++control.loopHeaders;
      continue;
    }
    if (/^\s*successors:/.test(line)) {
      if (!/^\s*successors:(?: B\d+)*\s*$/.test(line)) throw Error('Unknown successor format');
      const edges = new Set(line.match(/B\d+/g));
      for (const target of edges) {
        if (+target.slice(1) >= chrome.blocks) throw Error('Missing successor');
      }
      control.edges += edges.size;
      control.decisionExcess += Math.max(0, edges.size - 1);
      ++successors;
      continue;
    }
    if (!pending) {
      if (!/^\s*\d+: gap /.test(line)) continue;
      const gap = /^\d+: gap \(([^()]*)\) \(([^()]*)\)$/.exec(line.trim());
      if (!gap) throw Error('Unknown allocated gap');
      moves(gap[1], stackMoves);
      moves(gap[2], stackMoves);
      pending = true;
    } else {
      pending = false;
      ++control.instructions;
      const [, output, op] = /^\s*(?:(\S+) = )?(\w+)\b/.exec(line);
      const writes = Number(stack.test(output));
      stackMoves.instructionOutputs += writes;
      stackMoves.instructionInputs += (line.match(/stack:/g)?.length ?? 0) - writes;
      if (line.includes('&& branch if ')) ++control.conditional;
      switch (op) {
        case 'ArchRet': ++control.returns; break;
        case 'ArchJmp': ++control.jumps; break;
        case 'ArchTableSwitch': ++control.switches; break;
        case 'ArchCallWasmFunction': ++calls.direct; break;
        case 'ArchTailCallWasm': ++calls.directTail; break;
        case 'ArchTailCallWasmIndirect': ++calls.indirectTail; break;
        case 'X64Cmp32': {
          const match = /&& branch if (?:not )?equal \S+ #(-?\d+) /.exec(line);
          if (match && entries.has(+match[1] >>> 0)) {
            compared.add(+match[1] >>> 0);
            ++comparisons;
          }
          break;
        }
      }
      stateTransfer(line, output, stateLike, onF64Store);
    }
    for (const match of line.matchAll(/\[(?:fp_)?stack:(\d+)\|\w+\]/g)) slots.add(+match[1]);
  }
  if (successors !== chrome.blocks) throw Error('Missing successor lists');
  const dispatcher = {entries:entries.size, comparisons, distinct:compared.size,
    repeated:comparisons - compared.size};
  const frame = {bytes:null, referencedSlots:slots.size, highestSlot:slots.size ? Math.max(...slots) : null};
  return {compared, counts:{chrome, control, calls, stateLike, dispatcher, stackMoves, frame}};
}
