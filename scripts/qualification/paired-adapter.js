// SPDX-License-Identifier: GPL-2.0-or-later
// Installed as backend.js only for an explicit paired-single lab.
import {pairedCompiler} from './paired-body.js';

export const abi = 'paired_v1';
export const pass = 'paired';
export const file = 'paired-worker.wasm';
export const labels = ['hot','cold','fallback','interpreted'];
export const eligible = packet => packet[12] === 51 && packet[11] === 12;
export const compiler = pairedCompiler;
