// SPDX-License-Identifier: GPL-2.0-or-later
// Local qualification only. Read the expected manifest independently
// of the nginx instance under test. Never evaluate code from an image.
import {execFileSync} from 'node:child_process';
import {isDeepStrictEqual as same} from 'node:util';

function requirePin(ok) {
  if (!ok) throw Error('Incompatible ROMD image pin');
}

export function imagePin(local,revision,read) {
  if (revision === undefined) return local.dolphin;
  requirePin(typeof revision === 'string' && /^[a-f0-9]{40}$/.test(revision));
  const {dolphin:current,...portal} = local;
  const {dolphin,...image} = read(revision);
  const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
  requirePin(same(image,portal) && current && dolphin &&
    same(Object.keys(dolphin).sort(),['archiveSha256','manifestSha256','sourceCommit','version']) &&
    typeof dolphin.version === 'string' && /^4\.2\.3-[1-9]\d*$/.test(dolphin.version) &&
    dolphin.version.split('-')[0] === portal.version &&
    typeof dolphin.sourceCommit === 'string' && /^[a-f0-9]{40}$/.test(dolphin.sourceCommit) &&
    hash(dolphin.archiveSha256) && hash(dolphin.manifestSha256));
  if (dolphin.version === current.version) requirePin(same(dolphin,current));
  return dolphin;
}

export function readImagePin(root,revision) {
  const git = (...args) => execFileSync('git',['--no-replace-objects','cat-file',...args],
    {cwd:root,encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:10000,maxBuffer:65536});
  requirePin(git('-t',revision).trim() === 'commit');
  return JSON.parse(git('blob',revision+':web/tools/emulatorjs/pin.json'));
}
