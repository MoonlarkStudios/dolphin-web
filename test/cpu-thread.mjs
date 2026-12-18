// SPDX-License-Identifier: GPL-2.0-or-later
// Serialized by Playwright before disc selection in a fresh worker demo.
// Install a single local setting before callMain. Preserve every other
// layer, including the packaged global profile and browser worker setup.
export function requestCpuThread(enabled) {
  if (typeof enabled !== 'boolean' || 'EJS_dolphinWebGPU' in window)
    throw Error('Expected a fresh CPU threading trial');
  Object.defineProperty(window, 'EJS_dolphinWebGPU', {
    configurable:true,
    set(options) {
      const start = async args => {
        const {identifyDisc} = await import('/disc.js');
        const id = await identifyDisc(document.querySelector('footer input[type=file]').files[0]);
        if (!/^[A-Z0-9]{6}$/.test(id)) throw Error('Expected a retail disc ID');
        const {FS} = args.Module;
        const dir = '/dolphin-user/GameSettings';
        FS.mkdirTree(dir);
        const path = dir + '/' + id + '.ini';
        if (FS.analyzePath(path).exists) throw Error('Unexpected local game settings');
        const text = '[Core]\nCPUThread = ' + (enabled ? 'True' : 'False') + '\n';
        FS.writeFile(path, text);
        if (FS.readFile(path, {encoding:'utf8'}) !== text) throw Error('CPU threading request failed');
        window.cpuThreadRequested = enabled;
        return options.start(args);
      };
      Object.defineProperty(window, 'EJS_dolphinWebGPU', {
        configurable:true, writable:true, value:{...options, start}
      });
    }
  });
}
