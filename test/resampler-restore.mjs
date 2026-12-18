// SPDX-License-Identifier: GPL-2.0-or-later
import {test} from 'node:test';
import {execFileSync} from 'node:child_process';
import {mkdirSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {fixture} from './build-fixture.mjs';

test('restoring replaces RetroArch CC history without freeing a live driver on allocation failure', t => {
  const dir = fixture(t);
  const ra = resolve('vendor/ejs-retroarch');
  const common = join(ra, 'libretro-common');
  const exe = join(dir, 'resampler');
  mkdirSync(join(dir, 'emscripten'));
  writeFileSync(join(dir, 'emscripten/emscripten.h'), '// Emulated by openal-fixture.h\n');
  // CC ignores external configuration. Keep the real allocator and driver lookup.
  mkdirSync(join(dir, 'file'));
  writeFileSync(join(dir, 'file/config_file_userdata.h'),
    ['get_float', 'get_int', 'get_float_array', 'get_int_array', 'get_string', 'free']
      .map(name => '#define config_userdata_' + name + ' NULL\n').join(''));
  const flags = ['-std=gnu11', '-O2', '-DEMULATORJS', '-DHAVE_CC_RESAMPLER', '-I', dir,
    '-DHAVE_REWIND', '-DHAVE_DSP_FILTER', '-DHAVE_AUDIOMIXER',
    '-isystem', ra, '-isystem', join(common, 'include')];
  const obj = join(dir, 'restore.o');
  execFileSync('cc', [...flags, '-Wall', '-Wextra', '-Werror', '-c', 'test/resampler-restore.c', '-o', obj],
    {stdio:'inherit'});
  // The EmulatorJS make flags select the portable CC kernel, even on an x86 build host.
  execFileSync('cc', [...flags, '-U__SSE__', obj, join(common, 'audio/resampler/audio_resampler.c'),
    join(common, 'memmap/memalign.c'), join(ra, 'audio/drivers_resampler/cc_resampler.c'), '-o', exe],
    {stdio:'inherit'});
  execFileSync(exe, [], {stdio:'inherit'});
});
