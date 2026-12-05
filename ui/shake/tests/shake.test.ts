import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import christmas from '../../../songs/christmas.js';
import tribulations from '../../../songs/tribulations.js';
import { readPhoneShakeCalibration, savePhoneShakeCalibration } from '../../practice/phone-calibration.js';
import { TAMBOURINE_DEFAULTS, type MotionReading, type MotionSurface } from '../../practice/phone-motion.js';
import { createShakeMotion, shakeInstrument, type ShakeMotionStatus } from '../shake-motion.js';

const tambourine = shakeInstrument(tribulations);
const bells = shakeInstrument(christmas);
assert(tambourine && bells);

function fixture(t: TestContext, permission: MotionSurface['permission'] = async () => 'granted') {
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const storage = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  } });
  t.after(() => {
    if (saved) Object.defineProperty(globalThis, 'localStorage', saved);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  });
  let reading: ((sample: MotionReading) => void) | undefined;
  let permissionRequests = 0;
  const statuses: ShakeMotionStatus[] = [];
  const hits: { slot: number; run: string; command: string }[] = [];
  const motion = createShakeMotion({ changed: status => statuses.push(status), surface: {
    secure: true, available: true,
    permission() { permissionRequests++; return permission(); },
    listen(receive) { reading = receive; return () => { reading = undefined; }; },
    hide() { return () => {}; },
  } });
  t.after(() => motion.suspend());
  const send = t.mock.fn(async (slot: number, { expectedRunId, commandId }: { expectedRunId: string; commandId: string }) => {
    hits.push({ slot, run: expectedRunId, command: commandId });
  });
  return {
    motion, hits, statuses, send,
    permissionRequests: () => permissionRequests,
    listening: () => reading !== undefined,
    read: (x: number, time: number) => reading?.({ x, y: 0, z: 0, time, gravity: false }),
    sample: (sample: MotionReading) => reading?.(sample),
    target: (instrument: NonNullable<ReturnType<typeof shakeInstrument>>, runId?: string, scope = 'attempt-one') => ({
      instrument, runId, scope, send,
    }),
    save: (id: string) => savePhoneShakeCalibration(id, { tuning: TAMBOURINE_DEFAULTS, direction: undefined }),
  };
}

test('loads only the chart instruments for Tribulations and Christmas and validates their recordings', () => {
  assert.deepEqual(tambourine.slots, [0, 1, 2, 3]);
  assert.deepEqual(bells.slots, [0, 1, 2, 2]);
  assert.equal(shakeInstrument({ ...christmas, id: 'other-song' }), undefined);
  assert(christmas.compiled);
  assert.equal(shakeInstrument({ ...christmas, compiled: { ...christmas.compiled, externalSamples: [] } }), undefined);
});

test('permission starts on enable, calibration stays silent, and a later run receives identified hits', async t => {
  const f = fixture(t);
  f.motion.observe(f.target(tambourine));
  const enabled = f.motion.enable();
  assert.equal(f.permissionRequests(), 1, 'permission starts within the enable gesture');
  await new Promise<void>(resolve => setImmediate(resolve));
  for (const time of [0, 60, 120, 180, 220, 280, 320]) f.read(0, time);
  f.read(15, 360);
  for (const time of [400, 460, 530]) f.read(0, time);
  await enabled;
  assert.equal(f.statuses.at(-1)?.kind, 'enabled');
  assert(readPhoneShakeCalibration('tambourine', TAMBOURINE_DEFAULTS));
  f.read(18, 550);
  assert.equal(f.hits.length, 0);

  f.motion.observe(f.target(tambourine, 'host:1'));
  f.read(0, 600);
  f.read(18, 640);
  assert.deepEqual(f.hits.map(({ slot, run }) => [slot, run]), [[3, 'host:1']]);
  assert.match(f.hits[0].command, /^phone-motion\/.+\/1$/);

  f.read(0, 660);
  f.read(8, 680);
  f.motion.observe(f.target(tambourine, 'host:2'));
  f.read(0, 700);
  assert.equal(f.hits.length, 1, 'a pending stroke cannot move into a later run');
  f.read(18, 720);
  assert.deepEqual(f.hits.map(({ slot, run }) => [slot, run]), [[3, 'host:1'], [3, 'host:2']]);
  assert.notEqual(f.hits[0].command, f.hits[1].command);
  assert.equal(f.permissionRequests(), 1, 'starting a new run keeps the phone armed');
});

test('follows a calibrated song on the same host and asks to resume after losing the target', async t => {
  const f = fixture(t);
  f.save(tambourine.id);
  f.save(bells.id);
  f.motion.observe(f.target(tambourine, 'host:1'));
  await f.motion.enable();
  f.read(0, 0);
  f.read(18, 170);
  f.motion.observe(f.target(bells, 'host:4'));
  f.read(0, 200);
  f.read(18, 250);
  assert.deepEqual(f.hits.map(({ slot, run }) => [slot, run]), [[3, 'host:1'], [2, 'host:4']]);
  assert.equal(f.permissionRequests(), 1);

  f.motion.observe(undefined);
  assert.deepEqual(f.statuses.at(-1), { kind: 'paused', resume: true, message: undefined });
  assert.equal(f.listening(), false);
  f.motion.observe(f.target(bells, 'new-host:1', 'attempt-two'));
  f.read(18, 400);
  assert.equal(f.hits.length, 2);
  await f.motion.enable();
  assert.equal(f.permissionRequests(), 2);
  f.read(0, 410);
  f.read(18, 600);
  assert.equal(f.hits.at(-1)?.run, 'new-host:1');
});

test('suspending while permission is pending cancels the old attempt and requires a new gesture', async t => {
  const grants: ((permission: string) => void)[] = [];
  const f = fixture(t, () => new Promise<string>(resolve => { grants.push(resolve); }));
  f.save(bells.id);
  f.motion.observe(f.target(bells, 'host:1'));
  const old = f.motion.enable();
  f.motion.suspend();
  const current = f.motion.enable();
  assert.equal(grants.length, 2);
  grants[1]('granted');
  await current;
  assert.equal(f.listening(), true);
  assert.equal(f.permissionRequests(), 2);
  grants[0]('granted');
  await old;
  assert.equal(f.listening(), true);
  f.motion.suspend();
  assert.equal(f.listening(), false);
});

test('both song instruments span every playable bar, including formerly unmarked verses', () => {
  for (const [song, voiceId] of [[christmas, 'sleigh-bells'], [tribulations, 'tambourine']] as const) {
    assert(song.compiled);
    const samples = song.compiled.externalSamples?.filter(sample => sample.voiceId === voiceId) ?? [];
    assert(samples.length >= 3);
    for (const sample of samples) {
      assert.deepEqual(sample.begin, { bar: 1, beat: 0 });
      assert.deepEqual(sample.end, { bar: song.compiled.chart.annotatedThroughBar + 1, beat: 0 });
      assert.equal(sample.additionalWindows, undefined);
    }
  }
});

test('recalibrating bypasses the saved fit, pauses sends, and logs the resumed hit and acknowledgment', async t => {
  const f = fixture(t);
  f.save(bells.id);
  const target = f.target(bells, 'host:1');
  f.motion.observe({ ...target, position: { bar: 20, beat: 2, playing: false } });
  await f.motion.enable();
  f.read(0, 0);
  f.read(18, 170);
  assert.equal(f.hits.length, 0);
  f.motion.observe({ ...target, position: { bar: 20, beat: 2, playing: true } });
  const refit = f.motion.enable(true);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(f.statuses.at(-1)?.kind, 'enabling');
  for (const time of [200, 260, 320, 380, 420, 480, 520]) f.read(0, time);
  f.read(10, 560);
  for (const time of [600, 660, 730]) f.read(0, time);
  await refit;
  assert.equal(f.hits.length, 0, 'calibration does not play samples');
  assert.equal(readPhoneShakeCalibration(bells.id, TAMBOURINE_DEFAULTS)?.tuning.shake, 5.5);
  f.read(0, 800);
  f.read(18, 1000);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(f.hits.length, 1);
  f.motion.observe(f.target(bells));
  assert.match(f.motion.logText() ?? '', /skipped: count-in/);
  assert.match(f.motion.logText() ?? '', /Recalibration requested/);
  assert.match(f.motion.logText() ?? '', /slot=2 bar=20 beat=2/);
  assert.match(f.motion.logText() ?? '', /Desk acknowledged/);
});

test('sleigh bells still trigger when motion never settles and the stream has gaps', async t => {
  const f = fixture(t);
  savePhoneShakeCalibration(bells.id, { tuning: TAMBOURINE_DEFAULTS, direction: 'gravity', wristAccent: .9747 });
  f.motion.observe({ ...f.target(bells, 'christmas:1'), position: { bar: 12, beat: 1, playing: true } });
  await f.motion.enable();
  for (const [time, x, y, z, rx, ry, rz] of [
    [29474, .89, .07, -1.25, -54.17, 85.15, -17.73],
    [30482, -2.63, .27, 1.03, 76.32, -285.42, -192],
    [30549, 17.19, 19.66, -12.75, -123.73, 257.59, 86.20],
    [32165, .47, 26.76, -25.93, -149.12, 484.10, 53.21],
    [32232, -62.55, 98.65, -47.68, -1364.36, 1532.80, 1474.02],
    [33487, -138.37, 46.66, -134.07, -765.90, 1245.19, 876.95],
    [34326, -61.48, -21.81, -85.20, -539.73, 1256.14, 136.60],
  ]) f.sample({ time, x, y, z, gravity: false, rotation: { x: rx, y: ry, z: rz },
    accelerationIncludingGravity: { x: x - 4, y: y - 8, z: z - 4 } });
  assert(f.hits.length >= 3, `The motion trace must trigger bells, received ${f.hits.length}`);
  assert.match(f.motion.logText() ?? '', /slot=2 bar=12/);
});
