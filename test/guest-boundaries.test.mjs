// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {checkBoundaries} from './guest-boundaries.mjs';

const one = n => ({sites:1, total:n, top1:n, top8:n});
const empty = {sites:0, total:0, top1:0, top8:0, classes:{spr:0, rfi:0, other:0}};
const boundaries = {mtspr_xer:one(10), mfspr_other:one(1), rfi:one(7), mfmsr:one(2)};
const exit = {sites:5, total:23, top1:10, top8:23, classes:{spr:11, rfi:7, other:2, load:3}};
const reject = (rows, summary) =>
  assert.throws(() => checkBoundaries(rows, summary), /region boundaries/);

test('system boundaries conserve selected classes independently of unrelated exits', () => {
  checkBoundaries({}, empty);
  checkBoundaries({}, {...one(4), classes:{...empty.classes, load:4}});
  checkBoundaries(boundaries, exit);
  reject({...boundaries, rfi:one(2), mfmsr:one(7)}, exit);
  reject({...boundaries, mfspr_other:undefined}, exit);
  reject({...boundaries, mfmsr:{...one(2), sites:2, top1:1}}, exit);
  reject(boundaries, {...exit, classes:{...exit.classes, spr:12}});
  reject(boundaries, {...exit, top1:11});
  reject(boundaries, undefined);
});

test('only known aggregate labels and exact counter fields are accepted', () => {
  for (const rows of [null, undefined, [], 0, {unknown:one(1)}, {rfi:one(0)}])
    reject(rows, empty);
  for (const key of ['pc','opcode','constructor','mtspr','mfspr_7','mfspr_lr_extra','isync'])
    reject({...boundaries, [key]:one(1)}, exit);
  for (const change of [{address:1}, {top8:undefined}, {sites:0}, {top1:7.2}, {total:NaN},
    {top1:-1}, {total:Number.MAX_SAFE_INTEGER + 1}])
    reject({...boundaries, rfi:{...one(7), ...change}}, exit);
});

test('boundary concentration respects top ranks, ties and 64-bit totals', () => {
  const summary = row => ({...row, classes:{...empty.classes, spr:row.total}});
  const wide = {sites:9, total:9 * 0xffffffff, top1:0xffffffff, top8:8 * 0xffffffff};
  checkBoundaries({mfspr_gqr:wide}, summary(wide));
  const bucket = {sites:10, total:55, top1:10, top8:52};
  checkBoundaries({mtspr_srr1:bucket}, summary(bucket));
  for (const change of [{sites:8}, {sites:12}, {top8:30}, {top8:56}, {top1:6}, {top1:46}]) {
    const row = {...bucket, ...change};
    reject({mtspr_srr1:row}, summary(row));
  }
});
