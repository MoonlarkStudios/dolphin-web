// SPDX-License-Identifier: GPL-2.0-or-later
// Local qualification only. Read the expected manifest independently
// of the nginx instance under test. Never evaluate code from an image.
import {execFileSync} from 'node:child_process';
import {isDeepStrictEqual as same} from 'node:util';

function requirePin(ok) {
  if (!ok) throw Error('Incompatible ROMD image pin');
}

const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

// Follow the selected image, including a rollback to a player that predates
// entry digests. Never accept an alternate origin or path from discovery.
export function playerEntry(origin,settings) {
  if (!Object.hasOwn(settings,'entrySha256')) return origin+'/';
  requirePin(hash(settings.entrySha256));
  return origin+'/?v='+settings.entrySha256;
}

function checkDistribution({version,manifestSha256,archiveSha256,sourceCommit,...distribution}) {
  requirePin(typeof sourceCommit === 'string' && /^[a-f0-9]{40}$/.test(sourceCommit) &&
    hash(archiveSha256) && hash(manifestSha256));
  // Private builds have no distribution metadata. A published package must
  // bind both archives to the exact version, even on an offline replay.
  if (!Object.keys(distribution).length) return;
  const base = 'https://github.com/MoonlarkStudios/dolphin-web/releases/download/v'+
    version+'/dolphin-web-'+version;
  const {archiveUrl,sourceUrl,sourceBytes,sourceSha256,...extra} = distribution;
  requirePin(!Object.keys(extra).length && archiveUrl === base+'.tar.gz' &&
    sourceUrl === base+'-source.tar.gz' && Number.isSafeInteger(sourceBytes) &&
    sourceBytes > 0 && sourceBytes <= 512*1024*1024 && hash(sourceSha256));
}

export function imagePin(local,revision,read) {
  if (revision === undefined) return local.dolphin;
  requirePin(typeof revision === 'string' && /^[a-f0-9]{40}$/.test(revision));
  const {dolphin:current,...portal} = local;
  const {dolphin,...image} = read(revision);
  requirePin(same(image,portal) && current && dolphin &&
    typeof dolphin.version === 'string' && /^4\.2\.3-[1-9]\d*$/.test(dolphin.version) &&
    dolphin.version.split('-')[0] === portal.version);
  checkDistribution(dolphin);
  if (dolphin.version === current.version) requirePin(same(dolphin,current));
  return dolphin;
}

export function readImagePin(root,revision) {
  const git = (...args) => execFileSync('git',['--no-replace-objects','cat-file',...args],
    {cwd:root,encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:10000,maxBuffer:65536});
  requirePin(git('-t',revision).trim() === 'commit');
  return JSON.parse(git('blob',revision+':web/tools/emulatorjs/pin.json'));
}
