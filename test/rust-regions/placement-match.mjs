// SPDX-License-Identifier: GPL-2.0-or-later
// Reconcile two links against the same replayed preparation study. The
// profiler and isolated player each supply independently captured receipts.
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {isDeepStrictEqual as same} from 'node:util';

const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const sites = value => digest(value?.digest) && [value.fres,value.frsqrte].every(n => Number.isSafeInteger(n) && n >= 0);
const installation = ({modules,entries,total,compiled,refused,deferred,codeBytes,bytes}) =>
  ({modules,entries,total,compiled,refused,deferred,codeBytes,bytes});

export function matchReference({study},directory,scene,combined) {
  if (!directory || !/^[A-E]$/.test(scene)) throw Error('Expected a checked placement study and scene');
  const {identity,profiles,trials,prior} = study;
  const {owners,edges,browser,planDigest:originalDigest} = profiles[scene] ?? {};
  if (!owners) throw Error('Scene absent from placement study');
  const audit = JSON.parse(readFileSync(resolve(directory)+'-audit.json'));
  const evidence = audit.evidence?.[scene];
  if (!evidence || audit.measured !== identity.build || !same(audit.recipes,identity.recipes) ||
      !sites(evidence.tables) || (combined && (identity.design !== 'factorial' ||
        !sites(audit.lowered?.[scene]) || !digest(audit.worker))))
    throw Error('Missing matched placement audit');
  function expected(id) {
    const index = trials.findIndex(t => t.scene === scene && t.id === id);
    const prepared = prior[index].preparation.prepared;
    return {...prepared.placement,planDigest:prepared.planDigest,regions:installation(prepared)};
  }
  return {study,grouped:expected('B'),config:{evidence,control:expected('A'),weighted:expected(combined ? 'D' : 'B'),browser,
    ...(combined && {combined,outputTables:audit.lowered[scene],worker:audit.worker}),
    profileDigest:identity.recipes[scene],originalDigest,data:JSON.stringify({owners,edges})}};
}

// Compare the post-claim compiler output separately from the input. A
// different core link may relocate the two independently checked tables.
// Everything else, including all five stage receipts, must match exactly.
function verifyOutput(config,expected,{batch,outputTables}) {
  if (!(config.combined && config.apply)) {
    if (batch !== undefined || outputTables !== undefined || expected.batch !== undefined)
      throw Error('Qualification failed at unexpected lowering');
    return {};
  }
  const {digest:local,...stats} = batch ?? {};
  const {digest:measured,...reference} = expected.batch ?? {};
  if (!digest(local) || !digest(measured) || !sites(outputTables) ||
      !same(outputTables,config.outputTables) || !same(stats,reference) ||
      (!(outputTables.fres || outputTables.frsqrte) &&
        (local !== measured || outputTables.digest !== measured)))
    throw Error('Qualification failed at placement lowering');
  return {batch,outputTables};
}

export function verifyPlacement(config,observed,regions) {
  const {control,weighted,apply,profileDigest,originalDigest} = config;
  const expected = apply ? weighted : control;
  const {plan,applied,planDigest,audit} = observed;
  const {tables,...proof} = observed.proof ?? {};
  if (applied !== apply || !same(plan,expected.plan))
    throw Error('Qualification failed at placement selection');
  if (!same(installation(regions),expected.regions))
    throw Error('Qualification failed at placement installation');
  if (planDigest !== expected.planDigest)
    throw Error('Qualification failed at placement queue');
  if (!audit || !tables || !same(config.evidence,{...audit,tables}))
    throw Error('Qualification failed at placement audit');
  if (proof?.entries !== expected.proof.entries || proof?.members !== expected.proof.members ||
      proof?.fragments !== expected.proof.fragments || proof?.continuations !== expected.proof.continuations)
    throw Error('Qualification failed at placement roster');
  if (proof?.bytes !== expected.proof.bytes || proof?.relocations !== expected.proof.relocations)
    throw Error('Qualification failed at placement byte totals');
  // Keep the absolute digest for cross-arm comparison in this link.
  // The independently replayed engineering audit matched its original
  // digest before deriving the secondary table-independent fingerprint.
  const {digest,...counts} = proof;
  const {digest:measured,...expectedCounts} = expected.proof;
  if (!/^[0-9a-f]{64}$/.test(digest) || !same(counts,expectedCounts) ||
      (!(tables.fres || tables.frsqrte) && (digest !== measured || digest !== tables.digest)))
    throw Error('Qualification failed at placement translation digest');
  return {proof,plan,applied,planDigest,profileDigest,originalDigest,audit,tables,
    ...verifyOutput(config,expected,observed)};
}
