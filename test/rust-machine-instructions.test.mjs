// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {chromeCounts, instructionCounts} from './rust-regions/machine-instructions.mjs';

function block(index, first, ops) {
  return ['B' + index + ': AO#0  instructions: [' + first + ', ' + (first + ops.length) + ')',
    ' predecessors:', ...ops.flatMap((op, i) => ['  ' + (first + i) + ': gap () ()', '    ' + op]),
    ' successors:'].join('\n') + '\n';
}
const emptyPath = block(0, 0, ['ArchRet #0']);
const native = {skip:process.platform !== 'linux' || process.arch !== 'x64'};

test('native near code counts static instructions, both MOVBE directions and packed FMA forms', native, () => {
  const hex = [
    '0f38f000', '0f38f100', // MOVBE read and write
    'c4e27198c2', 'c4e2f1bac2', 'c4e27199c2', // packed add, packed subtract, scalar add
    '83bd0011000000', '81bd0011000000000000', // GQR0 short and long immediates
    '83bd0411000000', '83bd0011000001', '4883bd0011000000', // other field, value, width
    'e800000000', 'ffd0', // direct and indirect calls
    '0000000000000000', '90', 'cc' // four add instructions and padding
  ].join('');
  assert.deepEqual(instructionCounts(hex, emptyPath).native,
    {bytes:79, instructions:18, calls:2, movbe:2, packedFma:2, gqr0Checks:2});
});

test('Chrome counts loads by displacement, store direction, both forms of calls and exact opcodes', () => {
  const r = '[rax|R|w32]', address = '[rdx|R|w64] [rbx|R|w64]';
  const read = r + ' = X64Movl : MR1I ' + address;
  const write = 'X64Movl : MR1I ' + address;
  const allocated = 'CST#0: 1\n' + block(0, 0, [
    read + ' #4480', read + ' #752', write + ' #752 ' + r, write + ' #752 #0',
    write + ' #4480 ' + r, write + ' #8 #752', read + ' #44800', read + ' #7520',
    r + ' = X64Movl : MRI ' + r + ' #4480'
  ]) + block(1, 9, [
    r + ' = X64F64x2Qfma', r + ' = X64F32x4Qfma', r + ' = X64Rol32 ' + r + ' #8',
    r + ' = X64Ror32 ' + r + ' #8', r + ' = X64Ror', 'ArchCallWasmFunctionIndirect',
    r + ' = ArchCallWasmFunctionIndirect', 'ArchCallWasmFunction'
  ]);
  assert.deepEqual(chromeCounts(allocated),
    {blocks:2, qfma:1, rol32:1, ror32:1, gqr0Reads:1, indirectCalls:2,
      downcountReads:1, downcountWrites:2});
});

test('invalid native bytes cannot silently become counts', native, () => {
  for (const hex of ['', '9', '90 90', '9z', '90ff', '0f', '48', null])
    assert.throws(() => instructionCounts(hex, emptyPath), /native/);
});

test('partial or duplicated selections cannot silently become counts', () => {
  for (const text of ['', null, emptyPath + emptyPath, emptyPath.replace('0: gap', '1: gap'),
    emptyPath.replace('[0, 1)', '[0, 2)'), emptyPath.replace('ArchRet #0', ''), block(0, 0, [])])
    assert.throws(() => chromeCounts(text), /Chrome/);
});
