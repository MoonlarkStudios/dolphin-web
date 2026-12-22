// SPDX-License-Identifier: GPL-2.0-or-later
// Static counts only. Native near code includes padding. The selected Chrome
// function includes all arms, before final machine encoding.
import {spawnSync} from 'node:child_process';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

function disassemble(bytes) {
  const work = mkdtempSync(join(tmpdir(), 'dolphin-near-'));
  try {
    const path = join(work, 'near.bin');
    writeFileSync(path, bytes, {flag:'wx', mode:0o600});
    // -D alone collapses runs of zeroes. Never pass the input to a shell,
    // execute it or attach the disassembly to a thrown child-process error.
    const result = spawnSync('/usr/bin/objdump', [
      '-D','-b','binary','-m','i386:x86-64','-Mintel','--no-show-raw-insn','--disassemble-zeroes',path
    ], {stdio:['ignore','pipe','pipe'], encoding:'utf8', env:{LC_ALL:'C'}, timeout:10000,
      maxBuffer:32 << 20});
    if (result.error || result.status !== 0 || result.stderr) throw Error('Native disassembly failed');
    return result.stdout;
  } finally {
    rmSync(work, {recursive:true, force:true});
  }
}

export function nativeCounts(hex) {
  if (typeof hex !== 'string' || hex.length % 2 || !/^[a-fA-F0-9]+$/.test(hex))
    throw Error('Invalid native near bytes');
  const bytes = Buffer.from(hex, 'hex');
  const result = {bytes:bytes.length, instructions:0, calls:0, movbe:0, packedFma:0, gqr0Checks:0};
  let last = -1;
  for (const line of disassemble(bytes).split('\n')) {
    const match = /^\s*([\da-f]+):\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    const offset = parseInt(match[1], 16), op = match[2];
    if (offset <= last || offset >= bytes.length || (last < 0 ? offset !== 0 : offset - last > 15) ||
        !/^[a-z]/.test(op) || op.includes('(bad)') || /^(?:rex\S*|data16|addr32|rep\S*|lock)$/.test(op))
      throw Error('Invalid native instruction');
    last = offset;
    ++result.instructions;
    if (/^call\s/.test(op)) ++result.calls;
    if (/^movbe\s/.test(op)) ++result.movbe;
    // Packed FMA3, including the negated and subtract forms. Scalar
    // FMAs end in ss/sd, so they never contribute here.
    if (/^vfn?m(?:add|sub|addsub|subadd)(?:132|213|231)p[sd]\s/.test(op)) ++result.packedFma;
    if (/^cmp\s+DWORD PTR \[rbp\+0x1100\],0x0$/.test(op)) ++result.gqr0Checks;
  }
  if (last < 0 || bytes.length - last > 15) throw Error('Incomplete native disassembly');
  return result;
}

export function chromeCounts(text) {
  if (typeof text !== 'string') throw Error('Missing Chrome instruction sequence');
  const result = {blocks:0, qfma:0, rol32:0, ror32:0, gqr0Reads:0, indirectCalls:0,
    downcountReads:0, downcountWrites:0};
  let next = 0, end = 0, pending = false;
  for (const line of text.split('\n')) {
    const block = /^B(\d+): .*instructions: \[(\d+), (\d+)\)/.exec(line);
    if (block) {
      if (pending || +block[1] !== result.blocks || +block[2] !== next || next !== end || +block[3] < next)
        throw Error('Inconsistent Chrome block');
      ++result.blocks;
      end = +block[3];
      continue;
    }
    const gap = /^\s*(\d+): gap /.exec(line);
    if (gap) {
      if (pending || +gap[1] !== next || next >= end) throw Error('Inconsistent Chrome instruction number');
      pending = true;
      ++next;
      continue;
    }
    if (!pending) continue;
    pending = false;
    const op = /^\s*(?:(\S+) = )?(\w+)\b/.exec(line);
    if (!op) throw Error('Incomplete Chrome instruction');
    switch (op[2]) {
      case 'X64F64x2Qfma': ++result.qfma; break;
      case 'X64Rol32': ++result.rol32; break;
      case 'X64Ror32': ++result.ror32; break;
      case 'ArchCallWasmFunctionIndirect': ++result.indirectCalls; break;
      case 'X64Movl': {
        // MR1I has two address registers and a displacement. A store
        // additionally has a value operand, which may itself be immediate.
        const displacement = /X64Movl : MR1I \S+ \S+ #(-?\d+)(?:\s|$)/.exec(line)?.[1];
        if (displacement === '4480' && op[1]) ++result.gqr0Reads;
        if (displacement === '752') {
          if (op[1]) ++result.downcountReads;
          else ++result.downcountWrites;
        }
        break;
      }
    }
  }
  if (pending || !next || next !== end) throw Error('Missing Chrome instructions');
  return result;
}

export function instructionCounts(nearHex, selectionText) {
  const chrome = chromeCounts(selectionText);
  return {native:nativeCounts(nearHex), chrome};
}
