// SPDX-License-Identifier: GPL-2.0-or-later
import {test} from 'node:test';
import {execFileSync} from 'node:child_process';
import {join, resolve} from 'node:path';
import {fixture} from './build-fixture.mjs';

test('GLSL release shaders match the pinned SPIRV-Tools optimizer word for word', t => {
  const source = resolve(process.env.DOLPHIN_SOURCE || 'vendor/wasm-dolphin');
  const sdk = resolve(process.env.WASM_TOOLCHAIN_DIR || join(source, '.tools'));
  const glslang = join(source, 'vendor/dolphin/Externals/glslang/glslang');
  const libs = 'libretro-build/cmake/Externals/glslang/glslang';
  const tools = join(libs, 'External/spirv-tools/source');
  const output = join(fixture(t), 'compare.cjs');
  execFileSync(join(sdk, 'emsdk/upstream/emscripten/em++'), [
    '-std=c++17', '-pthread', '-msimd128', '-O1', '-sINITIAL_MEMORY=67108864',
    '-I', glslang, '-I', join(glslang, 'SPIRV'), '-I', join(glslang, 'External/spirv-tools/include'),
    'test/spirv-debug.cpp', join(glslang, 'glslang/ResourceLimits/ResourceLimits.cpp'),
    join(libs, 'glslang/libglslang.a'), join(tools, 'opt/libSPIRV-Tools-opt.a'),
    join(tools, 'libSPIRV-Tools.a'), '-o', output
  ], {stdio:'inherit'});
  execFileSync(process.execPath, [output], {stdio:'inherit'});
});
