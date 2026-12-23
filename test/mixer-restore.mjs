// SPDX-License-Identifier: GPL-2.0-or-later
import {test} from 'node:test';
import {execFileSync} from 'node:child_process';
import {copyFileSync, mkdirSync, writeFileSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {fixture} from './build-fixture.mjs';

function checkMixer(t, probe = false) {
  const source = resolve(process.env.DOLPHIN_SOURCE || 'vendor/wasm-dolphin', 'vendor/dolphin');
  const dir = fixture(t);
  const exe = join(dir, 'mixer');
  // The mixer, resampler and PointerWrap are real. Replace unrelated host services.
  for (const header of ['AudioCommon/SurroundDecoder.h', 'AudioCommon/WaveFile.h',
                         'Common/Config/Config.h', 'Core/Config/MainSettings.h', 'Core/Core.h', 'Core/System.h']) {
    const path = join(dir, header);
    mkdirSync(dirname(path), {recursive:true});
    writeFileSync(path, '#include "mixer-host.h"\n');
  }
  const guest = 'emulatorjs-build/guest';
  const flags = [];
  const mixer = join(probe ? dir : guest, 'Mixer.cpp');
  if (probe) {
    copyFileSync(join(guest, 'Mixer.cpp'), mixer);
    execFileSync('git', ['apply', '--no-index', '--whitespace=error-all',
      resolve('test/audio-mixer.patch')], {cwd:dir, stdio:'inherit'});
    flags.push('-DDOLPHIN_GUEST_MIXER', '-DDOLPHIN_AUDIO_PRODUCTION');
  }
  execFileSync('c++', ['-std=c++20', '-O1', '-Wall', '-Wextra', '-Werror', ...flags,
    '-I', dir, '-I', 'test', '-I', join(guest, 'headers'), '-isystem', join(source, 'Source/Core'),
    '-isystem', join(source, 'Externals/fmt/fmt/include'),
    'test/mixer-restore.cpp', mixer, '-o', exe], {stdio:'inherit'});
  execFileSync(exe, [], {stdio:'inherit'});
}

test('the pinned Dolphin mixer discards old PCM without changing restored parameters', t => checkMixer(t));
test('the diagnostic rewind guard preserves the last window and seeded playback',
  t => checkMixer(t, true));
