// SPDX-License-Identifier: GPL-2.0-or-later
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';

const script = fileURLToPath(new URL('contender.mjs',import.meta.url));

function start(cpu) {
  const child = spawn('taskset',['-c',String(cpu),process.execPath,script,String(cpu)],{
    env:{PATH:process.env.PATH},stdio:['ignore','ignore','inherit','ipc']
  });
  // Disconnecting the IPC-only channel ourselves can suppress the
  // ChildProcess 'close' event. Wait for kernel process exit instead.
  const exited = new Promise(resolve => {
    child.once('exit',code => resolve(code));
    child.once('error',() => { if (!child.pid) resolve(null); });
  });
  function waitFor(value) {
    return new Promise((resolve,reject) => {
      const fail = () => finish(false);
      const receive = message => finish(message === value);
      const timeout = setTimeout(fail,5000);
      function finish(ok) {
        clearTimeout(timeout);
        child.off('message',receive);
        child.off('exit',fail);
        child.off('error',fail);
        if (ok) resolve();
        else reject(Error('Contender startup or update failed'));
      }
      child.once('exit',fail);
      child.once('error',fail);
      child.once('message',receive);
    });
  }
  const ready = waitFor('ready');
  return {cpu,pid:child.pid,ready,
    async set(duty) {
      if (!child.connected) throw Error('Contender was lost');
      const done = waitFor(duty);
      child.send(duty);
      return done;
    },
    async stop() {
      if (child.connected) child.disconnect();
      const timer = setTimeout(() => child.kill('SIGKILL'),2000);
      try {
        return (await exited) === 0;
      } finally {
        clearTimeout(timer);
      }
    }};
}

export async function withContenders(plan, action) {
  const owners = [];
  try {
    if (plan.target < 100)
      for (const cpu of plan.ids) owners.push(start(cpu));
    await Promise.all(owners.map(o => o.ready));
    async function set(duty) {
      await Promise.all(owners.map(o => o.set(duty)));
      await delay(150);
    }
    return await action({owners,set});
  } finally {
    const stopped = await Promise.all(owners.map(o => o.stop()));
    if (!stopped.every(Boolean)) throw Error('Contender cleanup failed');
  }
}
