// SPDX-License-Identifier: GPL-2.0-or-later
import {Consumer} from './ring.js';
import {Timeline} from './timeline.js';

class DeliveryProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    if (sampleRate !== 48000) throw Error('Delivery probe requires 48 kHz');
    const {buffer, timeline} = options.processorOptions;
    this.stopped = options.processorOptions.stopped;
    this.consumer = new Consumer(buffer, new Timeline(timeline));
  }

  process(_inputs, outputs) {
    if (Atomics.load(this.stopped, 0)) return false;
    return this.consumer.render(currentFrame, outputs[0][0], outputs[0][1]);
  }
}

registerProcessor('dolphin-delivery', DeliveryProcessor);
