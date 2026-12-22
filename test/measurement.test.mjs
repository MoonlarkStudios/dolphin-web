// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {withMeasurement} from './measurement.mjs';

function attempt(mode,dir,cwd) {
  return spawnSync(process.execPath,[fileURLToPath(import.meta.url),mode],
    {cwd,env:{...process.env,TMPDIR:dir},encoding:'utf8',timeout:10000});
}

if (process.argv[2] === 'contender') {
  await withMeasurement(() => process.exit(42));
} else if (process.argv[2] === 'owner') {
  await assert.rejects(withMeasurement(async () => {
    await new Promise(resolve => setImmediate(resolve));
    const child = attempt('contender',tmpdir(),tmpdir());
    assert.equal(child.status,1);
    assert.match(child.stderr,/Benchmark machine busy/);
    throw Error('test failure');
  }),/test failure/);
  await withMeasurement(() => process.exit(0));
} else {
  test('measurement ownership spans directories and releases on failure and exit',
    {skip:process.platform !== 'linux'},() => {
      const dir = mkdtempSync(join(tmpdir(),'measurement-'));
      try {
        const result = attempt('owner',dir);
        assert.equal(result.status,0,result.stderr);
        const next = attempt('contender',dir);
        assert.equal(next.status,42,next.stderr);
      } finally {
        rmSync(dir,{recursive:true,force:true});
      }
    });
}
