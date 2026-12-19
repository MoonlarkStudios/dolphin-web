// SPDX-License-Identifier: GPL-2.0-or-later
import {test} from 'node:test';
import {execFileSync} from 'node:child_process';
import {join, resolve} from 'node:path';
import {readFileSync, writeFileSync} from 'node:fs';
import {fixture} from './build-fixture.mjs';

// Compile the pinned register handler and both sides of the handoff without
// linking the rest of the emulator. Review the boundaries on source upgrades.
function section(text, begin, end) {
  const start = text.indexOf(begin);
  const stop = text.indexOf(end, start);
  if (start < 0 || stop < 0) throw Error('Review FIFO fixture for ' + begin);
  return text.slice(start, stop + end.length);
}

test('guest CTRL writes let the GPU catch up before disabling reads and waiting for ownership', t => {
  const dir = fixture(t);
  const core = resolve(process.env.DOLPHIN_SOURCE || 'vendor/wasm-dolphin', 'vendor/dolphin/Source/Core');
  const guest = name => readFileSync('emulatorjs-build/guest/' + name + '.cpp', 'utf8');
  const cp = guest('CommandProcessor');
  const ctrl = section(cp, 'mmio->Register(base | CTRL_REGISTER,', '}));');
  writeFileSync(join(dir, 'register.inc'), [
    section(guest('Fifo'), 'void FifoManager::CatchUpBeforeReadDisable()', '\n}'),
    section(cp, 'void CommandProcessorManager::SetCpControlRegister()', '\n}'),
    section(cp, 'void CommandProcessorManager::ResetFifo()', '\n}'),
    'void Write(FifoManager& system_, u16 val) ' + section(ctrl, '{', '}')
  ].join('\n'));
  const exe = join(dir, 'fifo');
  execFileSync('c++', ['-std=c++17', '-Wall', '-Wextra', '-Werror', '-I', dir,
    '-isystem', core, 'test/fifo-register.cpp', '-o', exe], {stdio:'inherit'});
  execFileSync(exe, [], {stdio:'inherit'});
});
