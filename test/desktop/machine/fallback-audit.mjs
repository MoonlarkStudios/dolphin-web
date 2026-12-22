// SPDX-License-Identifier: GPL-2.0-or-later
// Connect diagnostic profiles to the two timed orders, preserving the
// public-sample denominator even if a private sibling also consumed CPU.
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {isDeepStrictEqual as equal} from 'node:util';
import {checkStudy} from '../../rust-regions/fallback-study.mjs';
import {load} from './compare.mjs';
import {matchTiming} from './direct-code.mjs';
import {verifyBrowserBuild} from './record.mjs';
import {browserWeights} from './weights.mjs';

const read = file => JSON.parse(readFileSync(file));
const hosts = {A:'browser',B:'bridge',C:'merged',D:'split',H:'direct'};
const total = (bodies, match) => bodies.filter(match).reduce((sum,b) => sum+b.ms,0);

export function audit(folder, timing, scene) {
  checkStudy(timing);
  const suite = read(join(timing,'suite.json'));
  if (!['all','repeatD'].includes(suite.plan)) throw Error('Missing reverse order');
  const samples = new Map();
  for (const [id, host] of Object.entries(hosts)) {
    const sample = load(folder,host,scene);
    const {row,guest,profile} = sample;
    samples.set(id,sample);
    verifyBrowserBuild(row);
    browserWeights(profile,guest.thread);
    if (suite.cpus !== row.cpus || !equal(suite.siblings,row.siblings) ||
        suite.perScene[scene] !== row.inputs) throw Error('Unmatched machine inputs');
    for (const pass of [1,2]) {
      const timed = read(join(timing,[scene,pass,id].join('-')+'.json')).result;
      matchTiming(row.result,timed,id !== 'A');
    }
  }
  const owners = new Map();
  for (const {profile} of samples.values()) for (const b of profile.bodies) {
    if (!b.direct) continue;
    const other = owners.get(b.name);
    if (!b.ops || (other && (!equal(b.ops,other.ops) || !equal(b.entries,other.entries))))
      throw Error('Changed sampled owner');
    owners.set(b.name,b);
  }
  const expected = samples.get('D').row.result.preparation.prepared.rust.changed;
  if (owners.size > expected) throw Error('Extra sampled edits');
  const changedGroups = new Set([...owners.keys()].map(n => n.slice(0,9)));
  const arms = {};
  for (const [id,{guest,profile}] of samples) {
    const s = guest.guestSeconds;
    const {bodies} = profile;
    const thread = guest.thread.all;
    const affected = b => owners.has(b.name);
    for (const b of bodies.filter(affected)) {
      if (!equal(b.ops,owners.get(b.name).ops) || !equal(b.entries,owners.get(b.name).entries) ||
          Boolean(b.direct) !== (id !== 'A')) throw Error('Inconsistent profile roster');
    }
    const cpu = thread.cpuMs / s;
    const publicMs = total(bodies,affected)/s;
    const neighbors = b => !affected(b) && changedGroups.has(b.name.slice(0,9));
    const buckets = Object.fromEntries(Object.entries(thread.cpuProfile.estimatedMs).map(([k,v]) => [k,v/s]));
    arms[id] = {cpu, publicMs, share:100*publicMs/cpu, neighboringMs:total(bodies,neighbors)/s,
      sampledOwners:bodies.filter(affected).length, buckets};
  }
  return {scene, expected, observed:owners.size, arms};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [profiles,timing,scene] = process.argv.slice(2);
  if (process.argv.length !== 5 || !/^[A-E]$/.test(scene)) throw Error('Expected PROFILES TIMING SCENE');
  console.log(JSON.stringify(audit(profiles,timing,scene)));
}
