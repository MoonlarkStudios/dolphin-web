import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const patterns = {
  version: /^\d+\.\d+\.\d+-\d+$/,
  sourceCommit: /^[a-f0-9]{40}$/,
  manifestSha256: /^[a-f0-9]{64}$/,
  archiveSha256: /^[a-f0-9]{64}$/,
};

// These values become workflow outputs, so accept only exact, single-line identities.
export function candidateOutputs(candidate) {
  if (Object.keys(candidate).sort().join() !== Object.keys(patterns).sort().join())
    throw Error('Unexpected candidate fields');
  for (const [field, pattern] of Object.entries(patterns))
    if (typeof candidate[field] !== 'string' || !pattern.test(candidate[field]))
      throw Error('Invalid candidate ' + field);
  return [
    'revision=' + candidate.sourceCommit,
    'manifest=' + candidate.manifestSha256,
    'archive=' + candidate.archiveSha256,
  ].join('\n');
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  console.log(candidateOutputs(JSON.parse(readFileSync(new URL('candidate.json', import.meta.url), 'utf8'))));
