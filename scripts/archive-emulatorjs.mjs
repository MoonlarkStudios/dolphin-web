// SPDX-License-Identifier: GPL-2.0-or-later
import {execFileSync} from 'node:child_process';
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {gzipSync} from 'node:zlib';
import {digest, readAsset, verifyPackage, version} from './player-package.mjs';

// Only regular files covered by the authenticated manifest. Never walk
// the bundle directory or include the builder's ownership and timestamps.
export function archive(directory) {
  const {manifestSha256} = verifyPackage(directory);
  const manifest = readAsset(join(directory,'manifest.json'));
  if (digest(manifest) !== manifestSha256) throw Error('Changed manifest');
  const {files} = JSON.parse(manifest);
  const names = [...Object.keys(files),'manifest.json'].sort();
  const tar = execFileSync('tar',['--format=ustar','--mtime=@0','--owner=0','--group=0',
    '--numeric-owner','--mode=0644','--no-recursion','--null','-cf','-','-T','-'],{
    cwd:directory,env:{PATH:process.env.PATH,LC_ALL:'C'},
    input:names.join('\0') + '\0',maxBuffer:256 * 1024 * 1024
  });
  // Use the same Node and zlib as the pinned build. Do not embed a path.
  return {bytes:gzipSync(tar,{level:9}),manifestSha256};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 4) throw Error('Expected a package and an output directory');
  const {bytes,manifestSha256} = archive(process.argv[2]);
  const out = join(process.argv[3],'dolphin-web-' + version + '.tar.gz');
  writeFileSync(out,bytes,{flag:'wx'});
  console.log(JSON.stringify({version,archiveSha256:digest(bytes),manifestSha256}));
}
