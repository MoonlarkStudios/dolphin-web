// SPDX-License-Identifier: GPL-2.0-or-later
import {clockParameter, renderedFrame} from './render-clock.js';
import {Consumer} from './ring.js';
import {Timeline} from './timeline.js';

class DeliveryProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() { return [clockParameter]; }

  constructor(options) {
    super();
    if (sampleRate !== 48000) throw Error('Delivery probe requires 48 kHz');
    const {buffer, timeline} = options.processorOptions;
    this.stopped = options.processorOptions.stopped;
    this.consumer = new Consumer(buffer, new Timeline(timeline));
  }

  process(_inputs, outputs, parameters) {
    if (Atomics.load(this.stopped, 0)) return false;
    const frame = renderedFrame(parameters, outputs[0][0].length);
    if (frame < 0) return true;
    return this.consumer.render(frame, outputs[0][0], outputs[0][1], currentFrame);
  }
}

registerProcessor('dolphin-delivery', DeliveryProcessor);
