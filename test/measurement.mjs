// SPDX-License-Identifier: GPL-2.0-or-later
// A single advisory lock for Linux gameplay studies and the mounted lab.
// It spans worktrees and lab directories for this user. The kernel drops
// the lock on exit. Never unlink the inode while another runner may own it.
import {spawnSync} from 'node:child_process';
import {closeSync,constants,fstatSync,openSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

export async function withMeasurement(run) {
  if (process.platform !== 'linux') return run();
  const {O_CREAT,O_NOFOLLOW,O_RDONLY,O_NONBLOCK} = constants;
  const uid = process.getuid();
  const fd = openSync(join(tmpdir(),'dolphin-web-measurement-'+uid+'.lock'),
    O_CREAT | O_NOFOLLOW | O_RDONLY | O_NONBLOCK,0o600);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== uid || (stat.mode & 0o077) || stat.nlink !== 1)
      throw Error('Expected a private benchmark lock');
    // flock locks the open file description shared with this parent.
    // Only this short process inherits the descriptor, never a browser.
    const result = spawnSync('flock',['-n','-E','73','3'],
      {stdio:['ignore','ignore','ignore',fd],timeout:5000});
    if (result.status === 73) {
      console.error('Another Dolphin Web measurement is active. No trial started.');
      throw Error('Benchmark machine busy');
    }
    if (result.status !== 0) throw Error('Cannot reserve the benchmark machine with flock');
    return await run();
  } finally {
    closeSync(fd);
  }
}
