// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {pathToFileURL} from 'node:url';
import {installReserve} from './audio-reserve.mjs';

test('staged producer caps both pulls to the shorter fed FIFO and retains the running reserve', async () => {
  const host = process.env.DOLPHIN_TEST_REGIONS === '1' ? 'host-regions' : 'host';
  const devices = pathToFileURL('libretro-build/' + host + '/devices/');
  const {AudioPcmProducer} = await import(new URL('audio-pcm-producer.js', devices));
  const {AUDIO_PCM_HEADER:H, AUDIO_PCM_STATE_PREFILL, createAudioPcmRing, consumeAudioPcm} =
    await import(new URL('audio-pcm-ring.js', devices));
  const ring = createAudioPcmRing();
  const {header} = ring;
  const play = () => consumeAudioPcm(ring, new Float32Array(128), new Float32Array(128));
  const pulls = [];
  let queued = 0, epoch;
  const core = {
    heapU8:new Uint8Array(4 + 2048 * 4).fill(1),
    audioBuffer:() => 4, audioBufferFrames:() => 2048,
    audioChannels:() => 2, audioSampleRate:() => 48000,
    audioQueuedFifoMs:i => (queued + i * 1920) / 48,
    mixAudio(n) {
      pulls.push(n);
      queued = Math.max(0, queued - n);
      return n;
    }
  };
  const producer = new AudioPcmProducer({api:() => core, setTimer:() => 0});
  installReserve(producer, e => e === epoch, H, AUDIO_PCM_STATE_PREFILL);
  assert.ok(producer.install(ring.sab, {muted:false}).active);
  assert.ok(play().flushed);
  assert.equal(producer.refill(), 4096); // Ordinary boot.
  producer.setMuted(true);
  producer.setMuted(false);
  epoch = header[H.EPOCH];
  assert.equal(producer.refill(), 0); // No writes before the worklet ACK.
  assert.ok(play().flushed);
  pulls.length = 0;
  core.audioQueuedFifoMs = () => 0;
  assert.equal(producer.refill(), 2400); // Start, even without guest samples.
  assert.deepEqual(pulls, [2048, 352]);
  for (let i = 0; i < 4; ++i) assert.equal(play().consumedFrames, 128);
  assert.equal(producer.refill(), 32); // 1888 -> 1920 frames.
  assert.equal(producer.refill(), 0);
  core.audioQueuedFifoMs = i => (queued + i * 1920) / 48;
  queued = 60 * 48;
  assert.equal(producer.refill(), 56 * 48);
  assert.deepEqual(pulls.slice(-2), [2048, 640]);
  assert.equal(queued, 4 * 48);
  assert.equal(producer.refill(), 0);
  queued = 100 * 48;
  producer.timerTick();
  assert.equal(pulls.at(-1), 24 * 48); // No surplus beyond 120 ms.
  assert.equal(header[H.PRODUCER_SURPLUS_FRAMES], 0);
  assert.equal(producer.rateControl, false);
  assert.equal(header[H.RATE_PPM], 0);
  assert.equal(header[H.RESAMPLED_FRAMES], 0);
  assert.equal(header[H.UNDERRUN_EVENTS], 0);
  producer.transition();
  assert.ok(play().flushed);
  assert.equal(producer.refill(), 4096); // A different epoch is unrestricted.
  producer.stop();
});
