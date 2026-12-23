// SPDX-License-Identifier: GPL-2.0-or-later
import {clockParameter, renderedFrame} from './render-clock.js';
import {sampleProduction} from './production.js';
import {signalOf, Timeline} from './timeline.js';

// Parallel tap on the OpenAL listener gain. The normal output remains
// connected to the destination and this branch contributes no audio.
class DeliveryMeter extends AudioWorkletProcessor {
  static get parameterDescriptors() { return [clockParameter]; }

  constructor({processorOptions}) {
    super();
    this.stopped = processorOptions.stopped;
    this.timeline = new Timeline(processorOptions.timeline);
    this.production = processorOptions.production;
    if (this.production && this.production.capacity !== this.timeline.capacity)
      throw Error('Production and timeline capacities differ');
  }

  process(inputs, outputs, parameters) {
    if (Atomics.load(this.stopped, 0)) return false;
    const frame = renderedFrame(parameters, outputs[0][0].length);
    if (frame < 0) return true;
    const input = inputs[0];
    const output = outputs[0];
    for (let c = 0; c < output.length; ++c) output[c].fill(0);
    const played = input?.[0]?.length ?? 0;
    // Publish counters before the corresponding timeline slot.
    if (this.production) sampleProduction(this.production);
    return this.timeline.write(frame, output[0].length, played > 0 && signalOf(input), 0, played, 0, 0, currentFrame);
  }
}

registerProcessor('delivery-meter', DeliveryMeter);
