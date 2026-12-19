// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {test} from 'node:test';
import {fixture} from './build-fixture.mjs';

const timeout = "fatal: unable to access 'https://github.com/example/repo.git/': SSL connection timeout";
const failed = 'git submodule update --init --recursive --depth 1 failed';

function prepare(t, output, {git = 0, second = 0, existing = false} = {}) {
  const dir = fixture(t);
  const stub = (name, body) => writeFileSync(join(dir, name),
    '#!/bin/bash\necho "' + name + ' $*" >> calls\n' + body, {mode:0o700});
  writeFileSync(join(dir, 'calls'), '');
  if (existing) mkdirSync(join(dir, 'vendor/dolphin'), {recursive:true});
  stub('node', `if [[ -d vendor/dolphin ]]; then exit ${second}; fi
mkdir -p vendor/dolphin
echo "$LOG" >&2
exit ${output ? 1 : 0}`);
  stub('git', 'exit ' + git);
  stub('sleep', 'exit 0');
  const result = spawnSync('bash', ['.github/scripts/prepare-dolphin.sh'], {encoding:'utf8',
    env:{PATH:dir + ':/usr/bin:/bin', DOLPHIN_SOURCE:dir, RUNNER_TEMP:dir, LOG:output}});
  assert.ifError(result.error);
  return {status:result.status, calls:readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n').filter(Boolean)};
}

const fetch = 'node tools/fetch-dolphin.mjs';
const resume = [fetch, 'sleep 5', 'git -C vendor/dolphin submodule update --init --recursive --depth 1'];
const interrupted = [timeout, 'fatal: Direct fetching of that commit failed', failed].join('\n');

test('CI resumes one interrupted submodule transfer and requires a successful locked fetch', t => {
  assert.deepEqual(prepare(t, ''), {status:0, calls:[fetch]});
  assert.deepEqual(prepare(t, interrupted), {status:0, calls:[...resume, fetch]});
  assert.deepEqual(prepare(t, interrupted, {git:3}), {status:3, calls:resume});
  assert.deepEqual(prepare(t, interrupted, {second:2}), {status:2, calls:[...resume, fetch]});
});

test('CI leaves existing trees alone and fails immediately on other source errors', t => {
  assert.deepEqual(prepare(t, '', {existing:true}), {status:1, calls:[]});
  for (const output of [failed, timeout, 'Object mismatch', interrupted + '\nTree mismatch',
    interrupted.replace('SSL connection timeout', 'SSL certificate problem')])
    assert.deepEqual(prepare(t, output), {status:1, calls:[fetch]});
});
