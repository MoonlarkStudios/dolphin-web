// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {runInNewContext} from 'node:vm';
import {openingSampler} from './boot-images.mjs';

function sampler() {
  class OffscreenCanvas {
    getContext() { return this; }
    clearRect() { this.data = undefined; }
    drawImage(data) {
      assert.equal(this.data, undefined);
      this.data = data;
    }
    getImageData() { return {data:this.data}; }
  }
  return runInNewContext('(' + openingSampler + ')()', {OffscreenCanvas});
}

test('black, solid colors and low contrast do not count as opening pictures', () => {
  const sample = sampler();
  for (const rgb of [[0,0,0], [255,0,0], [10,80,120]])
    assert.equal(sample([...rgb,255, ...rgb,0]), 0);
  assert.equal(sample([90,0,0,255, 100,0,0,255]), 0);
});

test('visible and captured pictures advance independently and ignore alpha-only changes', () => {
  const visible = sampler(), captured = sampler();
  const first = [0,0,0,255, 0,0,11,255];
  assert.equal(visible(first), 1);
  assert.equal(visible([0,0,0,255, 0,0,11,0]), 1);
  assert.equal(captured([0,0,0,255, 0,0,0,255]), 0);
  assert.equal(captured(first), 1);
  assert.equal(captured([0,0,0,255, 0,11,0,255]), 2);
  assert.equal(visible(first), 1);
});
