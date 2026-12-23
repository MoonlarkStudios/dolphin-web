import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { candidateOutputs } from '../release/candidate.mjs';

const pin = JSON.parse(readFileSync('release/candidate.json', 'utf8'));

test('the recorded candidate supplies the workflow outputs', () => {
  assert.equal(execFileSync(process.execPath, ['release/candidate.mjs'], {encoding:'utf8'}),
    `revision=${pin.sourceCommit}\nmanifest=${pin.manifestSha256}\narchive=${pin.archiveSha256}\n`);
});

test('incomplete, abbreviated or multiline candidate identities are refused', () => {
  const {archiveSha256, ...incomplete} = pin;
  for (const invalid of [incomplete, {...pin, extra:'value'},
    {...pin, sourceCommit:pin.sourceCommit.slice(0, 12)}, {...pin, sourceCommit:'main'},
    {...pin, archiveSha256:archiveSha256.toUpperCase()}, {...pin, version:'4.2.3'},
    {...pin, manifestSha256:pin.manifestSha256 + '\nrevision=main'}])
    assert.throws(() => candidateOutputs(invalid), /candidate/);
});
