// SPDX-License-Identifier: GPL-2.0-or-later
import {createHash} from 'node:crypto';
import {lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

// Keep the port's disc selection, spelling checks and section order. Only
// Dolphin's own profiles decide which games use CPU culling.
export function playerPolicy(policy) {
  const keys = [...policy.keys];
  const section = 'Video_Settings';
  const index = keys.findIndex(k => k.section === section);
  if (index < 0 || keys.some(k => k.key.toLowerCase() === 'cpucull'))
    throw Error('Review the pinned game settings policy');
  keys.splice(index, 0, {section, key:'CPUCull', why:'Skip fully culled draws where Dolphin requests it.'});
  return {...policy, keys};
}

const option = '-DDOLPHIN_WEB_GAMESETTINGS_DIR=';

export function settingsIndex(args, buildDir) {
  const matches = args.filter(arg => arg.startsWith('-DDOLPHIN_WEB_GAMESETTINGS_DIR'));
  if (matches.length !== 1 || matches[0] !== option + resolve(buildDir, 'gamesettings'))
    throw Error('Review the pinned game settings directory');
  return args.indexOf(matches[0]);
}

export function settingsDigest(dir) {
  if (!lstatSync(dir).isDirectory()) throw Error('Invalid game settings directory');
  const hash = createHash('sha256');
  const names = readdirSync(dir).sort();
  if (!names.length) throw Error('No Dolphin game settings were generated');
  for (const name of names) {
    const file = join(dir, name);
    if (!name.endsWith('.ini') || !lstatSync(file).isFile()) throw Error('Unexpected game settings entry');
    hash.update(name + '\0').update(readFileSync(file)).update('\0');
  }
  return hash.digest('hex');
}

// Each INI is a CMake link dependency. Identical builds reuse the directory
// without changing timestamps. Even removing a key changes the link command.
export function stageSettings(root, generate) {
  mkdirSync(root, {recursive:true});
  const scratch = mkdtempSync(join(root, 'settings-'));
  try {
    const next = join(scratch, 'gamesettings');
    generate(next);
    const digest = settingsDigest(next);
    const current = join(root, 'gamesettings-' + digest);
    if (!lstatSync(current, {throwIfNoEntry:false})) renameSync(next, current);
    else if (settingsDigest(current) !== digest) throw Error('Modified game settings in ' + current);
    return current;
  } finally {
    rmSync(scratch, {recursive:true, force:true});
  }
}

export async function configureGameSettings(args, root, source, config) {
  const index = settingsIndex(args, config.buildDir);
  const {loadAllowlist, buildGameSettings} =
    await import(pathToFileURL(resolve(source, 'tools/gamesettings-filter.mjs')));
  const policy = playerPolicy(loadAllowlist());
  const profiles = resolve(config.sourceDir, 'Data/Sys/GameSettings');
  args[index] = option + stageSettings(root, dir => buildGameSettings(profiles, dir, policy));
}
