import assert from 'node:assert/strict';
import test from 'node:test';
import type { TunerState } from '../../../lib/tuner/model.js';
import { localTunerReference } from '../local-reference.js';

test('hardware tuner observations play each reference once on the browser destination', async context => {
  const played: number[] = [];
  let stops = 0;
  let closed = false;
  const destination = {};
  const audioParam = { setValueAtTime() {}, linearRampToValueAtTime() {} };

  class BrowserAudio {
    readonly destination = destination;
    readonly currentTime = 5;
    state = 'suspended';
    async resume() { this.state = 'running'; }
    async close() { closed = true; }
    createGain() {
      return { gain: audioParam, connect(output: unknown) { assert.equal(output, destination); }, disconnect() {} };
    }
    createOscillator() {
      const frequency = { value: 0 };
      return { frequency, connect(gain: unknown) { return gain; }, disconnect() {},
        start() { played.push(frequency.value); }, stop(at?: number) { if (at === undefined) stops++; } };
    }
  }
  const original = Object.getOwnPropertyDescriptor(globalThis, 'AudioContext');
  Object.defineProperty(globalThis, 'AudioContext', { configurable: true, value: BrowserAudio });
  context.after(() => {
    if (original) Object.defineProperty(globalThis, 'AudioContext', original);
    else Reflect.deleteProperty(globalThis, 'AudioContext');
  });

  const reference = localTunerReference();
  await reference.unlock();
  const state: TunerState = {
    revision: 1, root: 69, scale: 'major', listening: true, complete: false, step: 0,
    targets: [{ midi: 69, letter: 'A', accidental: 0, octave: 4 }, { midi: 81, letter: 'A', accidental: 0, octave: 5 }],
    preview: { kind: 'note', step: 0 }, pitch: { kind: 'reference' },
  };
  reference.update(state);
  reference.update({ ...state, pitch: { kind: 'warming' } });
  reference.update({ ...state, revision: 2, preview: { kind: 'note', step: 1 } });
  assert.deepEqual(played, [440, 880]);
  assert.equal(stops, 1);
  reference.update({ ...state, revision: 3, preview: { kind: 'silent' } });
  assert.equal(stops, 2);
  reference.dispose();
  assert.equal(closed, true);
});
