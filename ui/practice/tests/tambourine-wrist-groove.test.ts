import assert from 'node:assert/strict';
import test from 'node:test';
import type { MotionReading, TambourineSlot } from '../phone-motion.js';
import { tambourineWristGrooveDetector } from '../tambourine-wrist-groove.js';

type Frame = readonly [wristRate: number, downAcceleration?: number];
type Axes = NonNullable<MotionReading['rotation']>;

// Synthetic strokes follow the wrist-rate and braking envelopes of the labeled replay.
const accent: readonly Frame[] = [
  [0], [140, 5], [850, 1], [1250, 25], [1450, 50], [950, 35], [-65, -48],
];
const light: readonly Frame[] = [
  [90, 12], [170, 14], [335, 12], [475, 8], [310, -12], [-70, -34],
];
const quietReturn: readonly Frame[] = [
  [-490, 3], [-440, 2], [-250, 2], [-80, 2], [95, 3],
];

function fixture(turn = (axes: Axes) => axes) {
  const slots: TambourineSlot[] = [];
  const detect = tambourineWristGrooveDetector(slot => slots.push(slot), () => .8);
  let time = 0;
  function send(frames: readonly Frame[]) {
    for (const [wristRate, downAcceleration = 0] of frames) {
      const motion = turn({ x: 0, y: 0, z: -downAcceleration });
      detect({ ...motion, gravity: false, time,
        rotation: turn({ x: 0, y: 0, z: wristRate }),
        accelerationIncludingGravity: turn({ x: 0, y: 0, z: 9.81 - downAcceleration }) });
      time += 17;
    }
  }
  function rest(frames = 12) {
    for (let frame = 0; frame < frames; frame++) send([[0]]);
  }
  rest();
  return { slots, send, rest, reset: detect.reset, skip: (milliseconds: number) => { time += milliseconds; } };
}

test('stillness, wrist-only movement, and linear handling stay silent', () => {
  const { slots, send, rest } = fixture();
  rest();
  send(accent.map(([wristRate]) => [wristRate]));
  send(quietReturn);
  rest();
  send(accent.map(([, downAcceleration]) => [20, downAcceleration]));
  assert.deepEqual(slots, []);
});

test('strong and light strikes each play once and pair with one quiet return', () => {
  const { slots, send } = fixture();
  send(accent.slice(0, -1));
  assert.deepEqual(slots, []);
  send(accent.slice(-1));
  assert.deepEqual(slots, [1]);

  send([[-220, 2]]);
  assert.deepEqual(slots, [1]);
  send(quietReturn.slice(0, -1));
  assert.deepEqual(slots, [1]);
  send(quietReturn.slice(-1));
  assert.deepEqual(slots, [1, 2]);

  send(light);
  assert.deepEqual(slots, [1, 2, 0]);
  send(quietReturn);
  assert.deepEqual(slots, [1, 2, 0, 2]);
});

test('a strike times out without playing an unpaired return', () => {
  const { slots, send, rest } = fixture();
  send(accent);
  rest(22);
  assert.deepEqual(slots, [1]);

  send(quietReturn);
  assert.deepEqual(slots, [1]);
  send(light);
  send(quietReturn);
  assert.deepEqual(slots, [1, 0, 2]);

  rest(30);
  send(accent);
  assert.deepEqual(slots, [1, 0, 2, 1]);
});

test('a gap drops an unfinished strike', () => {
  const { slots, send, skip } = fixture();
  send(accent.slice(0, -1));
  skip(500);
  send(accent.slice(-1));
  assert.deepEqual(slots, []);
  send(accent);
  assert.deepEqual(slots, [1], 'a gap discards the stroke and preserves readiness');
});

test('transport reset drops a pending return without requiring another quiet grip', () => {
  const { slots, send, reset } = fixture();
  send(accent);
  reset();
  send(quietReturn);
  assert.deepEqual(slots, [1], 'the old return cannot become a hit in the new run');
  send(light);
  send(quietReturn);
  assert.deepEqual(slots, [1, 0, 2]);
});

test('the same wrist phrase plays the same samples in a rotated grip', () => {
  const { slots, send } = fixture(({ x, y, z }) => ({ x: z, y: x, z: y }));
  send(accent);
  send(quietReturn);
  send(light);
  send(quietReturn);
  assert.deepEqual(slots, [1, 2, 0, 2]);
});

test('the first clear stroke can be a light hit without calibration', () => {
  const { slots, send } = fixture();
  send(light);
  send(quietReturn);
  assert.deepEqual(slots, [0, 2]);
});
