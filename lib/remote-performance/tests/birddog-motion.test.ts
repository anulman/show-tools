import assert from 'node:assert/strict';
import test from 'node:test';
import { BirdDogMotion, BirdDogMotionError, BirdDogReadTimeoutError, type BirdDogPort, type BirdDogPosition } from '../birddog-motion.js';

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

const confirmedOffAir = async () => true;
const saveWide = { kind: 'save', preset: 'wide' } satisfies Parameters<BirdDogMotion['run']>[0];
const recallStage = { kind: 'recall', preset: 'stage' } satisfies Parameters<BirdDogMotion['run']>[0];

test('on-air and unknown tally cause zero camera traffic', async t => {
  const port = new SimulatedBirdDog();
  const motion = new BirdDogMotion({ port, presets, trim });
  t.after(() => motion.close());

  await assert.rejects(motion.run(recallStage, async () => false), BirdDogMotionError);
  await assert.rejects(motion.run(saveWide, async () => { throw new Error('OBS unavailable'); }), /Confirm BirdDog is off air/);
  assert.equal(port.reads, 0);
  assert.deepEqual(port.recalls, []);
  assert.deepEqual(port.saves, []);
  assert.deepEqual(port.moves, []);
});

test('only explicitly named, allowlisted slots can be saved', async t => {
  const port = new SimulatedBirdDog();
  const motion = new BirdDogMotion({ port, presets, trim });
  t.after(() => motion.close());

  await assert.rejects(motion.run({ kind: 'save', preset: '4' }, confirmedOffAir), /Unknown BirdDog preset/);
  assert.equal(port.reads, 0);
  assert.deepEqual(port.saves, []);

  await motion.run(saveWide, confirmedOffAir);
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
    if (port.reads === 5) throw new BirdDogReadTimeoutError('fixture position reply lost');
    if (port.reads === 6) firstNewSample.open();
  };
  const saving = motion.run(saveWide, confirmedOffAir);
  await firstNewSample.wait;
  assert.equal(await motion.confirmSettled(), false);
  assert.deepEqual(port.saves, [4]);
  await saving;
  assert.equal(port.reads, 8);
  assert.deepEqual(port.saves, [4]);
});

test('a write requires stable samples and a fresh off-air check', async t => {
  const port = new SimulatedBirdDog();
  const motion = new BirdDogMotion({ port, presets, trim });
  t.after(() => motion.close());
  port.afterRead = () => {
    if (port.reads === 1) port.position = presetFraming;
  };
  const readsAtTally: number[] = [];

  await assert.rejects(motion.run(saveWide, async () => {
    readsAtTally.push(port.reads);
    return readsAtTally.length === 1;
  }), /Confirm BirdDog is off air/);

  assert.deepEqual(readsAtTally, [0, 4]);
  assert.deepEqual(port.saves, []);
  assert.equal(await motion.confirmSettled(), true);
  assert.equal(port.reads, 7);
});

test('nudge sends one finite absolute move clamped to the configured bounds', async t => {
  const port = new SimulatedBirdDog();
  const motion = new BirdDogMotion({ port, presets, trim });
  t.after(() => motion.close());

  assert.equal(await motion.confirmSettled(), true);
  await motion.run({ kind: 'nudge', pan: 1, tilt: -1, zoom: -1 }, confirmedOffAir);
  assert.deepEqual(port.moves, [{ target: { pan: 100, tilt: -7, zoom: 10 }, before: framing }]);
  await motion.run({ kind: 'nudge', pan: 1, tilt: 0, zoom: -1 }, confirmedOffAir);
  assert.equal(port.moves.length, 1);

  port.position = { ...port.position, pan: 101 };
  await assert.rejects(motion.run({ kind: 'nudge', pan: -1, tilt: 0, zoom: 0 }, confirmedOffAir), /outside the configured trim range/);
  assert.equal(port.moves.length, 1);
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
    if (port.reads === 4) postCompletionRead.open();
  };

  const recall = motion.run(recallStage, confirmedOffAir);
  await accepted.wait;
  assert.deepEqual(port.recalls, [9]);
  assert.equal(await motion.confirmSettled(), false);
  await assert.rejects(motion.run(saveWide, confirmedOffAir), /in progress/);
  assert.equal(port.reads, 3);

  completion.open();
  await postCompletionRead.wait;
  assert.equal(await motion.confirmSettled(), false);
  await assert.rejects(motion.run(saveWide, confirmedOffAir), /in progress/);
  assert.equal(port.reads, 4);
  assert.deepEqual(port.saves, []);

  await recall;
  assert.equal(port.reads, 6);
  assert.equal(await motion.confirmSettled(), true);
  assert.equal(port.reads, 9);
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

  const nudge = motion.run({ kind: 'nudge', pan: -1, tilt: 0, zoom: 0 }, confirmedOffAir);
  await wrongTarget.wait;
  assert.equal(await motion.confirmSettled(), false);
  await assert.rejects(motion.run(saveWide, confirmedOffAir), /in progress/);

  const [{ target }] = port.moves;
  assert.deepEqual(target, { pan: 93, tilt: -3, zoom: 11 });
  port.position = target;
  await nudge;
  assert.equal(port.reads, 10);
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

  const rejected = assert.rejects(motion.run(recallStage, confirmedOffAir), /could not confirm the last change/);
  await accepted.wait;
  await rejected;
  assert.equal(commandSignal?.aborted, true);
  completion.open();
  assert.equal(await motion.confirmSettled(), false);
  await assert.rejects(motion.run(saveWide, confirmedOffAir), /Verify the camera locally/);
  await assert.rejects(motion.run(recallStage, confirmedOffAir), /Verify the camera locally/);

  assert.equal(port.reads, 3);
  assert.deepEqual(port.recalls, [9]);
  assert.deepEqual(port.saves, []);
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
  const settling = motion.confirmSettled();
  await reading.wait;
  motion.close();
  motion.close();

  assert.equal(closed, 1);
  assert.equal(readSignal?.aborted, true);
  assert.equal(await settling, false);
  assert.equal(await motion.confirmSettled(), false);
  await assert.rejects(motion.run(saveWide, confirmedOffAir), /closed/);
});
