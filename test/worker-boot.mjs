// SPDX-License-Identifier: GPL-2.0-or-later
import {gpuBudgets} from './profile.mjs';

// The idle budget applies only to the emulated GPU thread. Keep an
// untouched control distinct from explicitly setting the native default.
export function workerBootOptions({cpuThread, gpuIdle, syncOnIdle}) {
  if (gpuIdle !== undefined && !gpuBudgets.has(gpuIdle))
    throw Error('Expected GPU idle policy ' + [...gpuBudgets.keys()].join(', '));
  if (cpuThread === false && (gpuIdle !== undefined || syncOnIdle !== undefined))
    throw Error('GPU thread controls require separate CPU and video threads');
  return {
    ...(cpuThread !== undefined && {cpuThread}),
    ...(gpuIdle !== undefined && {gpuSpinUs:gpuBudgets.get(gpuIdle)}),
    ...(syncOnIdle !== undefined && {syncOnIdle})
  };
}

// Playwright serializes this function into a fresh demo page before disc
// selection. Apply settings before callMain, once per player instance.
export function requestWorkerBoot({cpuThread, gpuSpinUs, syncOnIdle, paceTranslation, audio48k}) {
  if ('EJS_dolphinWebGPU' in window) throw Error('Expected a fresh worker trial');
  async function setCpuThread(FS) {
    const {identifyDisc} = await import('/disc.js');
    const id = await identifyDisc(document.querySelector('footer input[type=file]').files[0]);
    if (!/^[A-Z0-9]{6}$/.test(id)) throw Error('Expected a retail disc ID');
    const dir = '/dolphin-user/GameSettings';
    FS.mkdirTree(dir);
    const path = dir + '/' + id + '.ini';
    if (FS.analyzePath(path).exists) throw Error('Unexpected local game settings');
    const text = '[Core]\nCPUThread = ' + (cpuThread ? 'True' : 'False') + '\n';
    FS.writeFile(path, text);
    if (FS.readFile(path, {encoding:'utf8'}) !== text) throw Error('CPU threading request failed');
  }
  Object.defineProperty(window, 'EJS_dolphinWebGPU', {
    configurable:true,
    set(options) {
      if (!options?.worker || !options.direct) throw Error('Expected the direct WebGPU worker');
      const start = async args => {
        const {Module} = args;
        if (cpuThread !== undefined) await setCpuThread(Module.FS);
        if (gpuSpinUs !== undefined) Module._DolphinWeb_SetGpuSpinBudget(gpuSpinUs);
        if (syncOnIdle !== undefined) Module.dolphinSyncOnSkipIdle = syncOnIdle;
        if (audio48k) {
          // Match the 48 kHz device clock in both arms without resampling
          // in the worklet or changing the regular player's configuration.
          const file = '/home/web_user/.config/retroarch/retroarch.cfg';
          const cfg = Module.FS.readFile(file, {encoding:'utf8'});
          if (/^\s*audio_out_rate\s*=/m.test(cfg)) throw Error('Unexpected existing output rate');
          Module.FS.writeFile(file, cfg + '\naudio_out_rate = 48000\n');
        }
        if (paceTranslation) Module.dolphinPaceTranslation = true;
        window.workerBootApplied = true;
        return options.start(args);
      };
      Object.defineProperty(window, 'EJS_dolphinWebGPU', {
        configurable:true, writable:true, value:{...options, start}
      });
    }
  });
}

// The pinned core exposes the effective SyncOnSkipIdle setting in bit 0.
// It has no corresponding readback for the spin budget or CPUThread.
export function checkWorkerBoot(requested) {
  if (requested && window.workerBootApplied !== true) throw Error('Missing worker boot request');
  const emulator = window.EJS_emulator;
  if (!emulator?.started || !emulator.Module?.presentation?.stats.active)
    throw Error('Inactive worker at boot');
  const bits = emulator.Module._DolphinWeb_PacingConfig();
  if (!Number.isInteger(bits)) throw Error('Missing Dolphin pacing settings');
  return Boolean(bits & 1);
}
