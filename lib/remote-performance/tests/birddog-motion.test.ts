import assert from 'node:assert/strict';
import test from 'node:test';
import { BirdDogMotion, BirdDogMotionError, BirdDogReadError, type BirdDogPort, type BirdDogPosition } from '../birddog-motion.js';

const framing = { pan: 98, tilt: -3, zoom: 11 };
const presetFraming = { pan: -10, tilt: 5, zoom: 17 };
const presets = [{ id: 'wide', label: 'Wide', slot: 4 }, { id: 'stage', label: 'Stage', slot: 9 }];
const trim = {
  pan: { minimum: -100, maximum: 100, step: 5 },
  tilt: { minimum: -20, maximum: 20, step: 4 },
  zoom: { minimum: 10, maximum: 40, step: 2 },
};

function gate() {
  let open = () => {};
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { open, wait };
}

class SimulatedBirdDog implements BirdDogPort {
  position: BirdDogPosition = framing;
  reads = 0;
  closed = false;
  recalls: number[] = [];
  saves: number[] = [];
  moves: { target: BirdDogPosition; before: BirdDogPosition }[] = [];
  afterRead = () => {};
  finishRecall = async (_signal: AbortSignal) => { this.position = presetFraming; };
  finishMove = async (position: BirdDogPosition) => { this.position = position; };

  async readPosition() {
    this.reads++;
    const position = this.position;
    this.afterRead();
    return position;
  }

  async recall(slot: number, signal: AbortSignal) {
    this.recalls.push(slot);
    await this.finishRecall(signal);
  }

  async save(slot: number) {
    this.saves.push(slot);
  }

  async moveAbsolute(position: BirdDogPosition, _signal: AbortSignal, before: BirdDogPosition) {
    this.moves.push({ target: position, before });
    await this.finishMove(position);
  }

  close() { this.closed = true; }
}

const signal = new AbortController().signal;
const saveWide = { kind: 'save', preset: 'wide' } satisfies Parameters<BirdDogMotion['run']>[0];
const recallStage = { kind: 'recall', preset: 'stage' } satisfies Parameters<BirdDogMotion['run']>[0];

test('an abandoned request causes zero camera traffic', async t => {
  const port = new SimulatedBirdDog();
  const motion = new BirdDogMotion({ port, presets, trim });
  t.after(() => motion.close());

  await assert.rejects(motion.run(recallStage, AbortSignal.abort()), BirdDogMotionError);
  assert.equal(port.reads, 0);
  assert.deepEqual(port.recalls, []);
  assert.deepEqual(port.saves, []);
  assert.deepEqual(port.moves, []);
});

test('only explicitly named, allowlisted slots can be saved', async t => {
  const port = new SimulatedBirdDog();
  const motion = new BirdDogMotion({ port, presets, trim });
  t.after(() => motion.close());

  await assert.rejects(motion.run({ kind: 'save', preset: '4' }, signal), /Unknown BirdDog preset/);
  assert.equal(port.reads, 0);
  assert.deepEqual(port.saves, []);

  await motion.run(saveWide, signal);
  assert.deepEqual(port.saves, [4]);
  assert.deepEqual(port.recalls, []);
  assert.deepEqual(port.moves, []);
});

test('a missed position reply after save requires fresh settling samples without resending save', { timeout: 3000 }, async t => {
  const port = new SimulatedBirdDog();
  const motion = new BirdDogMotion({ port, presets, trim });
  t.after(() => motion.close());
  const firstNewSample = gate();
  port.afterRead = () => {
    if (port.reads === 5) throw new BirdDogReadError('inquiry-timeout', 'fixture position reply lost');
    if (port.reads === 6) firstNewSample.open();
  };
  const saving = motion.run(saveWide, signal);
  await firstNewSample.wait;
  assert.deepEqual(port.saves, [4]);
  await saving;
  assert.equal(port.reads, 8);
  assert.deepEqual(port.saves, [4]);
});

test('framing uses viewport displacement and the current optical zoom', async t => {
  const port = new SimulatedBirdDog();
  port.position = { pan: 0, tilt: 0, zoom: 20 };
  const motion = new BirdDogMotion({ port, presets, trim, framing: [
    { zoom: 10, panPerPicture: 160, tiltPerPicture: 60 },
    { zoom: 30, panPerPicture: 80, tiltPerPicture: 20 },
  ] });
  t.after(() => motion.close());
  await motion.run({ kind: 'aim', across: .25, down: -.25 }, signal);
  assert.deepEqual(port.position, { pan: -30, tilt: -10, zoom: 20 });
  assert.equal(port.reads, 2);
  await motion.run({ kind: 'aim', across: -.5, down: .5 }, signal);
  assert.deepEqual(port.position, { pan: 30, tilt: 10, zoom: 20 });
  await motion.run({ kind: 'zoom', steps: 3.5 }, signal);
  assert.deepEqual(port.position, { pan: 30, tilt: 10, zoom: 27 });
});

test('nudge sends one finite absolute move clamped to the configured bounds', async t => {
  const port = new SimulatedBirdDog();
  const motion = new BirdDogMotion({ port, presets, trim });
  t.after(() => motion.close());

  await motion.run({ kind: 'nudge', pan: 1, tilt: -1, zoom: -1 }, signal);
  assert.deepEqual(port.moves, [{ target: { pan: 100, tilt: -7, zoom: 10 }, before: framing }]);
  await motion.run({ kind: 'nudge', pan: 1, tilt: 0, zoom: -1 }, signal);
  assert.equal(port.moves.length, 1);

  port.position = { ...port.position, pan: 101 };
  await assert.rejects(motion.run({ kind: 'nudge', pan: -1, tilt: 0, zoom: 0 }, signal), /outside the configured trim range/);
  assert.equal(port.moves.length, 1);
});

test('calibrated zoom accepts the lens rounding by a measured number of units', async t => {
  const port = new SimulatedBirdDog();
  port.finishMove = async position => { port.position = { ...position, zoom: position.zoom - 1 }; };
  const motion = new BirdDogMotion({ port, presets, trim, zoomTolerance: 1 });
  t.after(() => motion.close());
  await motion.run({ kind: 'zoom', steps: 1 }, signal);
  assert.deepEqual(port.position, { ...framing, zoom: 12 });
  assert.equal(port.reads, 2);
});

test('zoom beyond the tolerance fails the adjustment and the next action uses a fresh settled pose', { timeout: 7000 }, async t => {
  const port = new SimulatedBirdDog();
  port.finishMove = async position => { port.position = { ...position, zoom: position.zoom + 2 }; };
  const motion = new BirdDogMotion({ port, presets, trim, zoomTolerance: 1 });
  t.after(() => motion.close());

  await assert.rejects(motion.run({ kind: 'zoom', steps: 1 }, signal), /Desk could not verify its position/);
  assert.deepEqual(port.position, { ...framing, zoom: 15 });
  assert.equal(port.moves.length, 1);
  assert.deepEqual(port.recalls, []);

  const reads = port.reads;
  const rechecking = gate();
  port.afterRead = () => {
    if (port.reads === reads + 2) rechecking.open();
    assert.deepEqual(port.recalls, []);
    if (port.reads === reads + 3) port.afterRead = () => {};
  };
  const recall = motion.run(recallStage, signal);
  await Promise.race([recall, rechecking.wait]);
  assert.deepEqual(port.recalls, []);
  await recall;
  assert.deepEqual(port.recalls, [9]);
  assert.equal(port.moves.length, 1);
});

test('a malformed post-save pose fails the save without replay and blocks writes during a failed recheck', async t => {
  const port = new SimulatedBirdDog();
  const motion = new BirdDogMotion({ port, presets, trim });
  t.after(() => motion.close());
  const warnings = t.mock.method(console, 'warn', () => {});
  port.afterRead = () => {
    if (port.saves.length) throw new BirdDogReadError('invalid-reply', 'raw fixture data');
  };

  await assert.rejects(motion.run(saveWide, signal), /Desk could not verify its position/);
  assert.equal(port.reads, 4);
  const reads = port.reads;
  await assert.rejects(motion.run(recallStage, signal), /Desk could not verify its position/);
  assert.equal(port.reads, reads + 1);
  assert.deepEqual(port.recalls, []);
  assert.deepEqual(port.saves, [4]);
  assert.deepEqual(warnings.mock.calls.map(call => call.arguments), [
    ['BirdDog PTZ unconfirmed', { action: 'save', stage: 'readback', reason: 'invalid-reply' }],
  ]);

  port.afterRead = () => {};
  await motion.run(recallStage, signal);
  assert.deepEqual(port.recalls, [9]);
  assert.deepEqual(port.saves, [4]);
});

test('accepted recall stays busy until completion and fresh position samples', { timeout: 3000 }, async t => {
  const port = new SimulatedBirdDog();
  const motion = new BirdDogMotion({ port, presets, trim });
  t.after(() => motion.close());
  const accepted = gate();
  const completion = gate();
  const postCompletionRead = gate();
  port.finishRecall = async () => {
    accepted.open();
    await completion.wait;
    port.position = presetFraming;
  };
  port.afterRead = () => {
    if (port.reads === 2) postCompletionRead.open();
  };

  const recall = motion.run(recallStage, signal);
  await accepted.wait;
  assert.deepEqual(port.recalls, [9]);
  await assert.rejects(motion.run(saveWide, signal), /in progress/);
  assert.equal(port.reads, 1);

  completion.open();
  await postCompletionRead.wait;
  await assert.rejects(motion.run(saveWide, signal), /in progress/);
  assert.equal(port.reads, 2);
  assert.deepEqual(port.saves, []);

  await recall;
  assert.equal(port.reads, 4);
});

test('stationary samples at the wrong position cannot verify a nudge', { timeout: 3000 }, async t => {
  const port = new SimulatedBirdDog();
  const motion = new BirdDogMotion({ port, presets, trim });
  t.after(() => motion.close());
  const wrongTarget = gate();
  port.finishMove = async () => {};
  port.afterRead = () => {
    if (port.reads === 7) wrongTarget.open();
  };

  const nudge = motion.run({ kind: 'nudge', pan: -1, tilt: 0, zoom: 0 }, signal);
  await wrongTarget.wait;
  await assert.rejects(motion.run(saveWide, signal), /in progress/);

  const [{ target }] = port.moves;
  assert.deepEqual(target, { pan: 93, tilt: -3, zoom: 11 });
  port.position = target;
  await nudge;
  assert.equal(port.reads, 8);
});

test('a timed out command latches the fence even if completion arrives late', { timeout: 7000 }, async t => {
  const port = new SimulatedBirdDog();
  const motion = new BirdDogMotion({ port, presets, trim });
  t.after(() => motion.close());
  const accepted = gate();
  const completion = gate();
  let commandSignal: AbortSignal | undefined;
  port.finishRecall = async signal => {
    commandSignal = signal;
    accepted.open();
    await completion.wait;
    port.position = presetFraming;
  };

  const rejected = assert.rejects(motion.run(recallStage, signal), /command completion is unknown/);
  await accepted.wait;
  await rejected;
  assert.equal(commandSignal?.aborted, true);
  completion.open();
  await assert.rejects(motion.run(saveWide, signal), /Verify the camera locally/);
  await assert.rejects(motion.run(recallStage, signal), /Verify the camera locally/);

  assert.equal(port.reads, 1);
  assert.deepEqual(port.recalls, [9]);
  assert.deepEqual(port.saves, []);
});

test('confirmed completion at the deadline leaves position recovery available', async t => {
  const port = new SimulatedBirdDog();
  const motion = new BirdDogMotion({ port, presets, trim });
  t.after(() => motion.close());
  let now = performance.now();
  t.mock.method(performance, 'now', () => now);
  port.finishRecall = async () => {
    port.position = presetFraming;
    now += 5001;
  };

  await assert.rejects(motion.run(recallStage, signal), /Desk could not verify its position/);
  assert.equal(port.reads, 1);
  await motion.run(saveWide, signal);
  assert.deepEqual(port.recalls, [9]);
  assert.deepEqual(port.saves, [4]);
});

test('a save without confirmed completion blocks repeat saves and recalls', async t => {
  const port = new SimulatedBirdDog();
  const motion = new BirdDogMotion({ port, presets, trim });
  t.after(() => motion.close());
  const warnings = t.mock.method(console, 'warn', () => {});
  port.save = async slot => {
    port.saves.push(slot);
    throw new Error('raw fixture data');
  };

  await assert.rejects(motion.run(saveWide, signal), /command completion is unknown/);
  await assert.rejects(motion.run(saveWide, signal), /command completion is unknown/);
  await assert.rejects(motion.run(recallStage, signal), /command completion is unknown/);
  assert.equal(port.reads, 3);
  assert.deepEqual(port.saves, [4]);
  assert.deepEqual(port.recalls, []);
  assert.deepEqual(warnings.mock.calls.map(call => call.arguments), [
    ['BirdDog PTZ unconfirmed', { action: 'save', stage: 'command', reason: 'exchange-failed' }],
  ]);
});

test('closing an active read aborts its request and prevents further traffic', async () => {
  const reading = gate();
  let readSignal: AbortSignal | undefined;
  let closed = 0;
  const port: BirdDogPort = {
    readPosition: async signal => {
      readSignal = signal;
      reading.open();
      return new Promise(() => {});
    },
    recall: async () => { assert.fail('unexpected recall'); },
    save: async () => { assert.fail('unexpected save'); },
    moveAbsolute: async () => { assert.fail('unexpected move'); },
    close: () => { closed++; },
  };
  const motion = new BirdDogMotion({ port, presets, trim });
  const settling = assert.rejects(motion.run(recallStage, signal), BirdDogMotionError);
  await reading.wait;
  motion.close();
  motion.close();

  assert.equal(closed, 1);
  assert.equal(readSignal?.aborted, true);
  await settling;
  await assert.rejects(motion.run(saveWide, signal), /closed/);
});
