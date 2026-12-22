// SPDX-License-Identifier: GPL-2.0-or-later
import {readFileSync,statSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {clientReport} from './client-report.mjs';
import {installObserver} from './index.mjs';

export const validateClient = value => clientReport(value);

export function readClient(path) {
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > 16384) throw Error();
    const data = readFileSync(path);
    if (data.length !== stat.size) throw Error();
    return validateClient(JSON.parse(data.toString('utf8')));
  } catch { throw Error('Could not read client observation'); }
}

// Serialized into a local DevTools snippet. No network, clipboard access,
// console logging or persistent storage. The operator chooses what to save.
function devtools(install,project) {
  if (window.dolphinClient) throw Error('Client observer already loaded');
  let session, settings, sync;
  function probe() {
    return project(install({probe:true}));
  }
  function show(report,complete = false) {
    return project({...report,...settings,complete},true);
  }
  function check() {
    if (!session || session !== window.dolphinQualification) throw Error('No active observation');
  }
  function reset() {
    check();
    const r = session.reset();
    sync = settings.syncEnabled && r.capabilities.fence;
    return show(sync ? session.fence() : r);
  }
  function start({overlay = false,motion = false,sync = false} = {}) {
    if (session) throw Error('An observation is already active');
    const e = window.EJS_emulator;
    if (!e?.started || e.paused || !e.Module?.presentation?.stats?.active || window.document.hidden)
      throw Error('Select the active, visible Dolphin player frame');
    settings = {overlay:overlay === true,motionEnabled:motion === true,syncEnabled:sync === true};
    install({overlay:settings.overlay,motion:settings.motionEnabled});
    session = window.dolphinQualification;
    return reset();
  }
  function sample() {
    check();
    return show(session.sample());
  }
  function stop() {
    check();
    if (sync) session.fence();
    const result = session.stop();
    session = undefined;
    return show(result,true);
  }
  window.dolphinClient = {probe,start,reset,sample,stop};
}

export const clientScript = () => '('+devtools+')('+installObserver+','+clientReport+');';

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.stdout.write(clientScript()+'\n');
