import { Schema } from 'effect';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { terseCaptureFixture, terseCaptureInput } from './fixtures/terse-capture.js';
import { prepareDeclaredExternalAssets } from '../external-assets.js';
import { encodeCompiledProgram } from '../compiled-native.js';
import { compileSheetsSong, type CompiledSong } from '../compiled-song.js';
import { importSheetMusicXml } from '../sheet-musicxml.js';
import { readMusicXmlSong } from '../musicxml-song.js';
import { NativePerformance } from '../wasm-performance.js';
import { PF } from '../wasm-abi.js';
import { TunerStateSchema } from '../../tuner/schema.js';
import christmas from '../../../songs/christmas.js';
import someoneGreat from '../../../songs/someone-great.js';
import tribulations from '../../../songs/tribulations.js';

const module = await WebAssembly.compile(await readFile(new URL('../../../ui/practice/wasm/manual-clock.wasm', import.meta.url)));
function engine(program: readonly number[], profiles?: Parameters<NativePerformance['prepareVoiceEffects']>[0], sampleRate = 8000) {
  let memory: WebAssembly.Memory;
  const instance = new WebAssembly.Instance(module, { env: { abort() { throw new Error('WASM aborted'); }, emscripten_notify_memory_growth() {} },
    wasi_snapshot_preview1: { fd_write(_fd: number, _vectors: number, _count: number, written: number) { new DataView(memory.buffer).setUint32(written, 0, true); return 0; }, fd_close: () => 0, fd_seek: () => 0, proc_exit(code: number) { throw new Error(`WASM exited ${code}`); } } });
  assert(instance.exports.memory instanceof WebAssembly.Memory); memory = instance.exports.memory;
  if (typeof instance.exports._initialize === 'function') instance.exports._initialize();
  return new NativePerformance({ api: instance.exports, sampleRate, mode: PF.PRACTICE, compiledProgram: program, clickGain: 0, initialVoiceEffects: profiles });
}
function dryGuitarProgram(song: CompiledSong) {
  return Array.from(encodeCompiledProgram({
    ...song,
    voices: song.voices.map(voice => voice.id === 'guitar' ? { ...voice, guitarEffect: 'off' } : voice),
  }));
}
function render(native: NativePerformance, frames: number, input = .25) {
  const out = [new Float32Array(frames), new Float32Array(frames)];
  native.process(new Float32Array(frames).fill(input), out, frames);
  return out[0];
}
function until(native: NativePerformance, bar: number, beat = 1) {
  for (let frames = 0; frames < 400000; frames++) {
    const state = native.state();
    if (state.bar === bar && state.beat === beat && state.phase === 'playing') return;
    render(native, 1);
  }
  throw new Error('Requested chart position not reached');
}
function press(native: NativePerformance) { native.control({ id: 'cueButton', value: 1 }); }
function release(native: NativePerformance) { native.control({ id: 'cueButton', value: 0 }); }

test('terse word store, chart parity, finite retrigger, grouped replacement, held release and gated reuse execute in WASM', async () => {
  const song = await terseCaptureFixture();
  assert.equal(song.executable, true, JSON.stringify(song.diagnostics));
  const native = engine(Array.from(encodeCompiledProgram(song)));
  try {
    native.prepareLiveEffects([]); native.setMicrophone(true);
    native.start({ runId: 'terse-wasm', bpm: 120, countInBars: 1, startBar: 1, endBar: 10 });
    until(native, 1, 3); render(native, 2000); press(native); release(native);
    until(native, 1, 4); render(native, 2000); press(native); release(native);
    until(native, 2); render(native, 2000); press(native); release(native);
    until(native, 2, 2);
    assert.equal(native.compiledTake(0).frames, 4000); assert.equal(native.compiledTake(1).frames, 4000);
    assert.equal(native.state().compiledTakes?.[1].playback, 'idle', 'cx retains second source without launch');
    until(native, 3); press(native); release(native);
    assert.equal(native.state().compiledTakes?.[1].playback, 'playing', 'odd chart count uses count-one source');
    render(native, 4001);
    assert.equal(native.state().compiledTakes?.[1].playback, 'idle', 'word does not loop');
    press(native); release(native);
    assert.equal(native.state().compiledTakes?.[0].playback, 'playing', 'even chart count uses count-four source');
    until(native, 4); press(native); release(native);
    until(native, 5); press(native); release(native);
    assert.equal(native.state().compiledTakes?.[2].playback, 'idle', 'named strum is stored');
    until(native, 6); press(native); release(native);
    until(native, 7); press(native); release(native);
    assert.equal(native.state().compiledTakes?.[2].playback, 'playing', 'explicit group p replaces pick autoplay with strum');
    assert.equal(native.state().compiledTakes?.[3].playback, 'idle', 'pick remains stored after group replacement');
    until(native, 8); press(native);
    assert.equal(native.state().compiledTakes?.[1].playback, 'playing'); render(native, 12000);
    assert.equal(native.state().compiledTakes?.[1].playback, 'playing', 'held prepared region sustains');
    release(native); render(native, 1);
    assert.equal(native.state().compiledTakes?.[1].playback, 'idle', 'release reaches native held player');
    press(native); render(native, 64); release(native);
    assert.equal(native.state().compiledTakes?.[2].playback, 'idle', 'gate release stops prepared instrument');
    until(native, 8, 4); press(native); render(native, 64);
    assert.equal(native.state().compiledTakes?.[2].playback, 'playing', 'gated mode accepts repeated press outside original cue window');
    release(native); until(native, 9); press(native); release(native); render(native, 1);
    assert.equal(native.state().compiledTakes?.[2].playback, 'idle', 'explicit grouped x stops named sources');
  } finally { native.dispose(); }
});

test('external sample triggers overlap inside the canonical window and stop on transport stop', () => {
  const program = [PF.COMPILED_MAGIC, PF.COMPILED_VERSION, 4, 4, 120, 4, 25, 25, 0, 0, 0, 0, 0, 1, 2, 3,
    PF.COMPILED_EXTERNAL_MAGIC, 1, 0, 2, 0, 4, 0];
  const native = engine(program);
  try {
    native.prepareExternalSample(0, new Float32Array(8000).fill(.2));
    native.prepareLiveEffects([]); native.start({ runId: 'terse-wasm', bpm: 120, countInBars: 1, startBar: 1, endBar: 4 });
    assert.throws(() => native.triggerExternal(0));
    native.control({ id: 'external', slot: 0 }, 'outside-window'); assert(render(native, 10).every(value => value === 0));
    until(native, 2); native.control({ id: 'external', slot: 0 }, 'manual-shake/1'); render(native, 1000); native.control({ id: 'external', slot: 0 }, 'manual-shake/2');
    native.control({ id: 'external', slot: 0 }, 'manual-shake/2');
    assert(render(native, 64).every(value => Math.abs(value - .4) < 1e-6), 'finite tails overlap');
    native.setMicrophone(false); assert(render(native, 64).every(value => Math.abs(value - .4) < 1e-6), 'microphone loss preserves independent external tails');
    native.stop(); assert(render(native, 100).every(value => value === 0));
    assert.throws(() => native.prepareExternalSample(0, new Float32Array([NaN])));
  } finally { native.dispose(); }
});

test('Someone Great shaker selects the pitched pickup sample and ignores strikes in a rest', async () => {
  const song = someoneGreat.compiled;
  assert(song);
  const bar = song.chart.bars.find(measure => measure.label === '44')?.bar;
  const sample = song.externalSamples?.find(entry => entry.asset?.license.preparation?.startsWith('MIDI 96;'));
  assert(bar && sample);
  const assets = await prepareDeclaredExternalAssets(song.externalSamples);
  const audition = (slot: number) => {
    const native = engine(Array.from(encodeCompiledProgram(song)));
    try {
      for (const asset of assets) native.prepareExternalWav(asset.slot, asset.bytes);
      native.start({ runId: 'glockenspiel', bpm: 120, countInBars: 1, startBar: bar, endBar: bar + 1 });
      until(native, bar);
      native.control({ id: 'external', slot: 63 });
      assert(render(native, 128, 0).every(value => value === 0), 'pickup bar starts with a rest');
      for (let frame = 128; frame < 14000; frame += 128) render(native, 128, 0);
      native.control({ id: 'external', slot });
      return render(native, 256, 0);
    } finally { native.dispose(); }
  };
  const fromPhone = audition(63);
  assert(fromPhone.some(value => Math.abs(value) > .01));
  assert.deepEqual(fromPhone, audition(sample.slot));
});

test('the two live phone instruments sound in previously excluded bars', async () => {
  for (const [entry, voiceId, bars] of [
    [christmas, 'sleigh-bells', [1, 20, 55, 109]],
    [tribulations, 'tambourine', [1, 60, 136, 160]],
  ] as const) {
    const song = entry.compiled;
    assert(song);
    const native = engine(Array.from(encodeCompiledProgram(song)), undefined, 48000);
    try {
      const assets = await prepareDeclaredExternalAssets(song.externalSamples?.filter(sample => sample.voiceId === voiceId) ?? []);
      assert(assets.length);
      for (const { slot, bytes } of assets) native.prepareExternalWav(slot, bytes);
      native.prepareLiveEffects([]);
      for (const bar of bars) {
        native.start({ runId: `whole-song-motion-${bar}`, bpm: 120, countInBars: 0, startBar: bar, endBar: bar });
        until(native, bar);
        native.triggerExternal(assets[0].slot);
        assert(render(native, 512, 0).some(value => Math.abs(value) > 1e-6), `${voiceId} at bar ${bar}`);
        native.stop();
      }
    } finally {
      native.dispose();
    }
  }
});

test('manual per-note instrument hits select supplied order, skip missed notes and never autoplay', () => {
  const program = [PF.COMPILED_MAGIC, PF.COMPILED_VERSION, 4, 4, 120, 4, 25, 25, 0, 0, 0, 0, 0, 1, 2, 3,
    PF.COMPILED_NOTES_MAGIC, 4,
    0, 0, 1, 0, 25, 0, 1, 1, 1, 25, 0, 2, 1, 2, 25, 0, 3, 1, 3, 25];
  const native = engine(program);
  try {
    for (let slot = 0; slot < 4; slot++) native.prepareExternalSample(slot, new Float32Array(64).fill((slot + 1) / 10));
    native.prepareLiveEffects([]); native.start({ runId: 'note-bank', bpm: 120, countInBars: 1, startBar: 1, endBar: 4 });
    until(native, 1); assert(render(native, 1).every(value => value === 0), 'unpressed expected note is silent');
    native.control({ id: 'L1' }); assert(render(native, 64).every(value => Math.abs(value - .1) < 1e-6));
    render(native, 3935); native.control({ id: 'L1' });
    assert(render(native, 64).every(value => Math.abs(value - .2) < 1e-6), 'next supplied note sounds immediately');
    until(native, 1, 4); native.control({ id: 'L1' });
    assert(render(native, 64).every(value => Math.abs(value - .4) < 1e-6), 'truly missed third note is skipped');
    native.control({ id: 'knob', value: 20 }); assert(render(native, 64).every(value => value === 0), 'knob does not trigger audio chorus');
  } finally { native.dispose(); }
});

test('unpressed groups finish capture and wait for a manual press to recover loop playback', async () => {
  const song = await terseCaptureFixture();
  const native = engine(Array.from(encodeCompiledProgram(song)));
  try {
    native.prepareLiveEffects([]); native.setMicrophone(true);
    native.start({ runId: 'missed-group', bpm: 120, countInBars: 1, startBar: 4, endBar: 10 });
    until(native, 7);
    assert.equal(native.compiledTake(2).frames, 16000, 'unpressed arm and cx preserve the complete strum source');
    assert.equal(native.state().compiledTakes?.[3].playback, 'playing', 'missed c completes with its declared autoplay');
    assert.equal(native.state().compiledTakes?.[2].playback, 'idle', 'missed explicit strum play stays silent');
    until(native, 7, 2); press(native); release(native);
    assert.equal(native.state().compiledTakes?.[2].playback, 'playing', 'late press recovers the missed loop');
    assert.equal(native.state().compiledTakes?.[3].playback, 'idle', 'recovery replaces the active take without replaying the commit');
  } finally { native.dispose(); }
});

test('loop launch reconstructs the source phase instead of resetting a late attack to frame zero', () => {
  const cue = (bar: number, beat: number, kind: number, take: number, commit: number, selection: number, launch = 0) =>
    [0, 0, bar, beat, kind, 0, 0, take, commit, selection, 0, launch, 0, 0, -1, 0];
  const program = [PF.COMPILED_MAGIC, PF.COMPILED_VERSION, 4, 5, 120, 5, 25, 25, 1, 3, 1, 0, 0, 1, 2, 3,
    0, 1, 2.5, 2, 2.5, 1, 2, 2.5, 0,
    ...cue(1, 2.5, PF.ARM, 0, -1, -1), ...cue(2, 2.5, PF.COMMIT, -1, 0, 0, 1), ...cue(3, 3, PF.PLAY, -1, -1, 0),
    0, 0, 1];
  const native = engine(program);
  try {
    native.prepareLiveEffects([]); native.setMicrophone(true);
    native.start({ runId: 'source-phase', bpm: 120, countInBars: 1, startBar: 1, endBar: 5 });
    until(native, 1, 3); render(native, 2000);
    render(native, 2000 - native.compiledTake(0).frames, .1); render(native, 14000, .8);
    until(native, 3, 4); native.control({ id: 'L1' });
    assert(Math.abs(native.compiledTake(0).phase - 2000) <= 1, '3& source origin advances half a beat by attack count four');
    assert(Math.abs(render(native, 1)[0] - .8) < 1e-6, 'late launch reaches the corresponding stored source frame');
  } finally { native.dispose(); }
});

test('late guitar presses recover the latest gate, loop, or stop', () => {
  const cue = (bar: number, beat: number, kind: number, take: number, commit: number, selection: number, mode = 0) =>
    [0, 0, bar, beat, kind, 0, 0, take, commit, selection, 0, 0, mode, 0, -1, 0];
  const program = [PF.COMPILED_MAGIC, PF.COMPILED_VERSION, 4, 6, 120, 6, 25, 25, 1, 5, 2, 0, 0, 1, 2, 3,
    0, 1, 0, 2, 0, 1, 2, 0, 0,
    ...cue(1, 0, PF.ARM, 0, -1, -1), ...cue(2, 0, PF.COMMIT, -1, 0, 0),
    ...cue(2, 2, PF.PLAY, -1, -1, 1, PF.GATED_MODE),
    ...cue(4, 0, PF.PLAY, -1, -1, 0), ...cue(5, 0, PF.STOP, -1, -1, 0),
    0, 0, 1, 1, 0, 1, PF.COMPILED_WINDOW_MAGIC, 1, 1, .25, .75, .5];
  const native = engine(program);
  try {
    native.prepareLiveEffects([]); native.setMicrophone(true);
    native.start({ runId: 'late-gate', bpm: 120, countInBars: 0, startBar: 1, endBar: 6 });
    until(native, 1); native.control({ id: 'L1' }); native.releaseChannel('L1');
    until(native, 3);
    const pressGuitar = () => native.control({ id: 'L1' });
    const releaseGuitar = () => native.releaseChannel('L1');
    const playback = () => native.state().compiledTakes?.[0].playback;
    assert.equal(playback(), 'playing', 'unpressed gate leaves the loop running until the player acts');
    pressGuitar(); render(native, 64);
    assert.equal(playback(), 'playing', 'the late press starts the gated note');
    releaseGuitar();
    assert.equal(playback(), 'idle', 'release ends the gated note and the old loop stays off');
    pressGuitar(); render(native, 64); releaseGuitar();
    assert.equal(playback(), 'idle', 'the gate responds to subsequent holds');
    until(native, 4, 2); pressGuitar(); releaseGuitar();
    assert.equal(playback(), 'playing', 'the following loop cue supersedes the gate');
    until(native, 5, 2); pressGuitar(); releaseGuitar(); render(native, 64);
    assert.equal(playback(), 'idle', 'the next late press applies the stop');
    pressGuitar(); releaseGuitar(); render(native, 64);
    assert.equal(playback(), 'idle', 'a later press cannot reenter the old gate');
  } finally { native.dispose(); }
});

for (const missedGate of [false, true]) test(`named stop supersedes a gate from a different bank control (missed gate ${missedGate})`, () => {
  const cue = (button: number, bar: number, kind: number, take: number, commit: number, selection: number, mode = 0, launch = 0) =>
    [button, 0, bar, 0, kind, 0, 0, take, commit, selection, 0, launch, mode, 0, -1, 0];
  const program = [PF.COMPILED_MAGIC, PF.COMPILED_VERSION, 4, 5, 120, 5, 25, 25, 1, 4, 2, 0, 0, 1, 2, 3,
    0, 1, 0, 2, 0, 1, 2, 0, 0,
    ...cue(0, 1, PF.ARM, 0, -1, -1), ...cue(0, 2, PF.COMMIT, -1, 0, 0, 0, 1),
    ...cue(1, 3, PF.PLAY, -1, -1, 1, 3), ...cue(0, 4, PF.STOP, -1, -1, 1),
    0, 0, 1, 1, 0, 1, PF.COMPILED_WINDOW_MAGIC, 1, 1, .25, .75, .5];
  const native = engine(program);
  try {
    native.prepareLiveEffects([]); native.setMicrophone(true);
    native.start({ runId: 'gate-exit', bpm: 120, countInBars: 1, startBar: 1, endBar: 5 });
    until(native, 1); native.control({ id: 'L1' });
    until(native, 2); native.control({ id: 'L1' });
    until(native, 3);
    if (!missedGate) { native.control({ id: 'L2' }); render(native, 10); native.releaseChannel('L2'); }
    until(native, 4); native.control({ id: 'L1' }); render(native, 10);
    assert.equal(native.state().compiledTakes?.[0].playback, 'idle');
    until(native, 4, 2); press(native); render(native, 1);
    assert.equal(native.state().compiledTakes?.[0].playback, 'idle', 'blank shared presses cannot reenter a stopped gate');
  } finally { native.dispose(); }
});

test('manual note bank starts fresh on each practice loop without autoplay', () => {
  const native = engine([PF.COMPILED_MAGIC, PF.COMPILED_VERSION, 4, 4, 120, 4, 25, 25, 0, 0, 0, 0, 0, 1, 2, 3,
    PF.COMPILED_NOTES_MAGIC, 1, 0, 0, 1, 0, 25]);
  try {
    native.prepareExternalSample(0, new Float32Array(64).fill(.2)); native.prepareLiveEffects([]);
    native.start({ runId: 'note-wrap', bpm: 120, countInBars: 1, startBar: 1, endBar: 1, loop: true });
    until(native, 1); native.control({ id: 'L1' });
    assert(render(native, 64).every(value => value > .19));
    assert(render(native, 15936).every(value => value === 0), 'unpressed notes in the next loop remain silent');
    native.control({ id: 'L1' });
    assert(render(native, 64).every(value => value > .19), 'same supplied note is available again after wrap');
  } finally { native.dispose(); }
});

test('later capture tempo cannot change an immutable source phase conversion', () => {
  const cue = (button: number, bar: number, beat: number, kind: number, take: number, commit: number, selection: number, launch = 0) =>
    [button, button, bar, beat, kind, 0, 0, take, commit, selection, 0, launch, 0, 0, -1, 0];
  const native = engine([PF.COMPILED_MAGIC, PF.COMPILED_VERSION, 4, 6, 120, 6, 25, 25, 2, 5, 2, 0, 0, 1, 2, 3,
    0, 1, 0, 2, 0, 1, 2, 0, 0, 1, 3, 0, 4, 0, 1, 4, 0, 1,
    ...cue(0, 1, 0, PF.ARM, 0, -1, -1), ...cue(0, 2, 0, PF.COMMIT, -1, 0, 0, 1),
    ...cue(1, 3, 0, PF.ARM, 1, -1, -1), ...cue(1, 4, 0, PF.COMMIT, -1, 1, 1, 1),
    ...cue(0, 5, 1, PF.PLAY, -1, -1, 0), 0, 0, 1, 1, 1, 1]);
  try {
    native.prepareLiveEffects([]); native.setMicrophone(true);
    native.start({ runId: 'take-tempos', bpm: 120, countInBars: 1, startBar: 1, endBar: 6 });
    until(native, 1); native.control({ id: 'L1' });
    until(native, 2); native.control({ id: 'L1' }); native.control({ id: 'tempo' });
    render(native, 6000); native.control({ id: 'tempo' });
    assert.equal(native.state().bpm, 80);
    until(native, 3); native.control({ id: 'L2' });
    until(native, 4); native.control({ id: 'L2' });
    assert.equal(native.compiledTake(1).frames, 24000);
    until(native, 5, 2); native.control({ id: 'L1' });
    assert.equal(native.compiledTake(0).phase, 4000, 'one original chart count remains 4000 source frames');
  } finally { native.dispose(); }
});

test('native packet rejects groups spread across distinct press positions', () => {
  const cue = (bar: number, beat: number, button = 0) => [button, button, bar, beat, PF.STOP, 0, 0, -1, -1, -1, 0, 0, 0, 0, 0, 0];
  for (const second of [cue(2, 0), cue(1, 1), cue(1, 0, 1)]) {
    assert.throws(() => engine([PF.COMPILED_MAGIC, PF.COMPILED_VERSION, 4, 4, 120, 4, 25, 25, 0, 2, 0, 0, 0, 1, 2, 3,
      ...cue(1, 0), ...second]), /Invalid compiled song/);
  }
});

test('early acceptance quantizes a next-bar action from its authored measure', () => {
  const program = [PF.COMPILED_MAGIC, PF.COMPILED_VERSION, 4, 5, 120, 5, 25, 25, 1, 2, 1, 0, 0, 1, 2, 3,
    0, 3, 0, 4, 0, 1, 4, 0, 0,
    0, 0, 2, 0, PF.ARM, 1, 0, 0, -1, -1, 0, 0, 0, 0, -1, 0,
    0, 0, 3, 3.5, PF.COMMIT, 1, 0, -1, 0, 0, 0, 0, 0, 0, -1, 0,
    0, 0, 1];
  const native = engine(program);
  try {
    native.prepareLiveEffects([]); native.setMicrophone(true);
    native.start({ runId: 'early-next-bar', bpm: 120, countInBars: 1, startBar: 1, endBar: 5 });
    until(native, 1, 4); render(native, 3900); native.control({ id: 'L1' });
    until(native, 2); assert.equal(native.compiledTake(0).frames, 0, 'early physical press does not move the authored execution bar');
    until(native, 3); render(native, 1); assert(native.compiledTake(0).frames > 0);
  } finally { native.dispose(); }
});

test('held pitch uses signed velocity, forgets a stale baseline and resets on real release', async () => {
  const native = engine(Array.from(encodeCompiledProgram(await terseCaptureFixture())));
  try {
    native.prepareLiveEffects([]); native.setMicrophone(true);
    native.start({ runId: 'signed-bend', bpm: 120, countInBars: 1, startBar: 1, endBar: 10 });
    until(native, 1, 3); render(native, 2000); native.control({ id: 'R1' });
    until(native, 1, 4); render(native, 2000); native.control({ id: 'R1' });
    until(native, 2, 2); native.control({ id: 'knob', value: 100 });
    until(native, 8); native.control({ id: 'R1' }); native.control({ id: 'knob', value: 0 });
    const phase = () => native.compiledTake(1).phase;
    const before = phase(); render(native, 100); assert.equal(phase() - before, 100, 'stationary down baseline has decayed to zero');
    native.control({ id: 'knob', value: 100 }); const up = phase(); render(native, 100);
    assert(phase() - up >= 118 && phase() - up <= 119, 'positive signed velocity clamps at plus three semitones');
    native.control({ id: 'knob', value: -100 }); const down = phase(); render(native, 100);
    assert(phase() - down >= 84 && phase() - down <= 85, 'negative signed velocity clamps at minus three semitones');
    native.control({ id: 'R1', edge: 'release' }); render(native, 1);
    assert.equal(native.state().compiledTakes?.[1].playback, 'idle');
  } finally { native.dispose(); }
});

test('two named source profiles on one bank preserve independent capture, effects, selection and stopping', () => {
  const cue = (bar: number, kind: number, take: number, commit: number, selection: number, launch = 0) =>
    [0, 0, bar, 0, kind, 0, 0, take, commit, selection, 0, launch, 0, 0, -1, 0];
  const program = [PF.COMPILED_MAGIC, PF.COMPILED_VERSION, 4, 7, 120, 7, 25, 25, 2, 6, 2, 0, 0, 1, 2, 3,
    0, 1, 0, 2, 0, 1, 2, 0, 0, 0, 3, 0, 4, 0, 1, 4, 0, 1,
    ...cue(1, PF.ARM, 0, -1, -1), ...cue(2, PF.COMMIT, -1, 0, 0),
    ...cue(3, PF.ARM, 1, -1, -1), ...cue(4, PF.COMMIT, -1, 1, 1, 1),
    ...cue(5, PF.PLAY, -1, -1, 1), ...cue(6, PF.STOP, -1, -1, 0),
    0, 0, 1, 1, 1, 1, PF.COMPILED_PROFILES_MAGIC, 1, 1, 4];
  const profiles = Array.from({ length: 6 }, (_, profile) => ({ profile, effects: profile === 4
    ? [{ kind: 'slapback' as const, delayMs: 40, feedback: 0, wet: .5 }] : [] }));
  const native = engine(program, profiles);
  try {
    native.setMicrophone(true); native.start({ runId: 'independent-source-profiles', bpm: 120, countInBars: 1, startBar: 1, endBar: 7 });
    until(native, 1); native.control({ id: 'L1' });
    until(native, 2); native.control({ id: 'L1' });
    until(native, 3); native.control({ id: 'L1' });
    assert(render(native, 128).every(value => Math.abs(value - .25) < 1e-6), 'new source recording leaves unrelated dry playback running');
    until(native, 4); native.control({ id: 'L1' });
    assert.equal(native.state().compiledTakes?.[1].playback, 'idle', 'store-only effected source stays silent');
    until(native, 5); native.control({ id: 'L1' });
    const mixed = render(native, 640).slice(400);
    assert(mixed.every(value => Math.abs(value - .625) < 1e-6), 'new source uses its own slapback rack while the dry source continues');
    assert.equal(native.state().compiledTakes?.[0].playback, 'playing');
    assert.equal(native.state().compiledTakes?.[1].playback, 'playing');
    until(native, 6); native.control({ id: 'L1' }); render(native, 1);
    assert.equal(native.state().compiledTakes?.[0].playback, 'idle');
    assert.equal(native.state().compiledTakes?.[1].playback, 'playing', 'named stop does not stop another profile on its bank');
  } finally { native.dispose(); }
});

test('an opted-in layer stack records later passes and switches every available layer between two and four bars', async () => {
  const { source, mapping } = terseCaptureInput();
  const values = source.values.map(row => [...row.slice(0, 2), ...Array<string>(24).fill('')]);
  values[1][5] = '120';
  values[3][2] = 'Organ';
  const set = (row: number, bar: number, value: string) => { values[row - 1][bar + 1] = value; };
  for (let bar = 1; bar <= 24; bar++) set(5, bar, String(bar));
  for (let bar = 1; bar <= 16; bar++) set(12, bar, `/${(bar - 1) % 4 + 1}/-`);
  set(20, 1, '1r(one)');
  set(20, 4, 'cb');
  set(20, 5, '1r(two)');
  set(20, 8, 'cb');
  set(20, 9, '1r(three)');
  set(20, 12, 'c(three)b+r(four)b');
  set(20, 16, 'cx(four)b~1..4+pb~1..2');
  set(20, 18, '1x');
  set(20, 19, '1p~1..2');
  set(20, 21, '1p');
  const chart = await compileSheetsSong({ ...source, range: 'A1:Z24', values }, {
    ...mapping, endBar: 24, sourceBindings: [], controls: [mapping.controls[2]],
    capturePolicies: [{ voiceId: 'guitar', retention: 'layer', gain: 1 }],
    layerGroups: [{ id: 'organ', voiceId: 'guitar', armCells: ['C20', 'G20', 'K20', 'N20'], availability: 'ready' }],
  });
  assert(chart.executable, JSON.stringify(chart.diagnostics));
  const native = engine(dryGuitarProgram(chart));
  try {
    native.prepareLiveEffects([]);
    native.setMicrophone(true);
    native.start({ runId: 'available-layer-stack', bpm: 120, countInBars: 0, startBar: 5, endBar: 24 });
    until(native, 5);
    const origin = native.processedFrames;
    const to = (bar: number, input = 0) => {
      const frame = origin + (bar - 5) * 16000;
      while (native.processedFrames < frame) render(native, Math.min(512, frame - native.processedFrames), input);
      assert.equal(native.state().bar, bar);
    };
    const hit = () => native.control({ id: 'L1' });
    const sample = (expected: number) => {
      const actual = render(native, 64, 0);
      assert(actual.slice(-24).every(value => Math.abs(value - expected) < 1e-6), `expected output ${expected}, heard ${actual.at(-1)}`);
    };

    hit();
    to(7, .125);
    to(9, .25);
    sample(.125);
    to(12);
    hit();
    to(13);
    to(15, .25);
    to(16, .375);
    hit();
    to(17, .375);
    assert.deepEqual(chart.takes.map((_, i) => native.compiledTake(i).frames > 0), [false, true, true, true]);
    sample(.375);
    to(18);
    hit();
    to(19);
    hit();
    sample(.375);
    to(21);
    hit();
    sample(.375);
    to(23);
    sample(.625);
  } finally { native.dispose(); }
});

test('bare follow switches retained loops at the downbeat and recovers the written phase on restart', async () => {
  const { source, mapping } = terseCaptureInput();
  const values = source.values.map(row => [row[0], row[1], ...Array<string>(15).fill('')]);
  values[1][5] = '120';
  values[3][3] = 'Piano';
  values[4][1] = values[4][2] = 'Lead-in';
  values[19][1] = 'follow';
  const set = (row: number, bar: number, value: string) => { values[row - 1][bar + 2] = value; };
  for (let bar = 1; bar <= 14; bar++) set(5, bar, String(bar));
  for (let bar = 2; bar <= 3; bar++) set(12, bar, '!');
  for (const bar of [4, 5, 8, 12, 13, 14]) set(12, bar, "!'");
  for (const bar of [6, 7]) set(12, bar, '-');
  for (const bar of [9, 10]) set(12, bar, "-'");
  set(20, 1, 'r(roll)4&');
  set(20, 3, 'c(roll)b~1..2^&');
  set(20, 5, 'x(roll)b+r(straight)4&');
  set(20, 7, 'cx(straight)b~1..2^&+p(roll)b');
  const chart = await compileSheetsSong({ ...source, range: 'A1:Q24', values }, {
    ...mapping, endBar: 14, leadInColumn: 3, sourceBindings: [], controls: [mapping.controls[2]],
    capturePolicies: [{ voiceId: 'guitar', retention: 'variant', gain: 1 }],
  });
  assert(chart.executable, JSON.stringify(chart.diagnostics));
  const native = engine(dryGuitarProgram(chart));
  try {
    native.prepareLiveEffects([]);
    native.setMicrophone(true);
    native.start({ runId: 'follow-voices', bpm: 120, countInBars: 0, startBar: 1, endBar: 14 });
    until(native, 1);
    const origin = native.processedFrames;
    const to = (bar: number, input = 0, count = 0) => {
      const frame = origin + (bar - 1) * 16000 + count * 4000;
      while (native.processedFrames < frame) render(native, Math.min(512, frame - native.processedFrames), input);
    };
    const hit = () => native.control({ id: 'L1' });
    const expectAudio = (expected: number) => {
      const actual = render(native, 64, 0).slice(-24);
      assert(actual.every(value => Math.abs(value - expected) < 1e-6), `expected ${expected}, heard ${actual.at(-1)}`);
    };

    hit();
    to(1, 0, 3.5);
    to(2, .0625);
    to(3, .125);
    hit();
    to(3, .1875, 3.5);
    to(4, .375);
    expectAudio(.125);
    to(5);
    hit();
    to(5, 0, 3.5);
    to(6, .5);
    assert.equal(native.state().compiledTakes?.[0].playback, 'idle');
    to(7, .25);
    hit();
    to(8, .3125);
    expectAudio(.125);
    to(9);
    expectAudio(.25);
    to(10);
    expectAudio(.3125);
    to(11);
    expectAudio(0);
    to(12);
    expectAudio(.125);

    native.stop();
    native.start({ runId: 'follow-resume', bpm: 120, countInBars: 0, startBar: 10, endBar: 14 });
    until(native, 10);
    expectAudio(.3125);
  } finally { native.dispose(); }
});

test('stopped Tuning records the selected scale into note slots, locks on meaningful rightward motion and retains it across Start', () => {
  const program = [PF.COMPILED_MAGIC, PF.COMPILED_VERSION, 4, 3, 120, 3, 25, 25, 0, 0, 0, 0, 0, 1, 2, 3,
    PF.COMPILED_NOTES_MAGIC, 2, 0, 0, 1, 0, 25, 0, 1, 1, 1, 25];
  const native = engine(program);
  const sing = (midi: number, frames = 10000) => {
    const frequency = 440 * 2 ** ((midi - 69) / 12);
    for (let remaining = frames; remaining > 0;) {
      const count = Math.min(256, remaining), begin = native.processedFrames;
      const input = Float32Array.from({ length: count }, (_, index) => .2 * Math.sin(2 * Math.PI * frequency * (begin + index) / 8000));
      const output = [new Float32Array(count), new Float32Array(count)];
      native.process(input, output, count);
      assert(output.every(channel => channel.every(value => value === 0)), 'tuning capture does not audition or launch a note');
      remaining -= count;
    }
  };
  try {
    native.prepareLiveEffects([]); native.setMicrophone(true);
    native.tunerCommand({ kind: 'configure', root: 57, scale: 'major', expectedRevision: native.tunerState().revision });
    native.prepareTuningBank({ profile: 0, slots: [0, 1, 2, 3, 4, 5, 6, 7] });
    assert.throws(() => native.prepareExternalSample(0, new Float32Array(1)), 'partial bank owns its prepared memory');
    native.tunerCommand({ kind: 'listen', enabled: true, expectedRevision: native.tunerState().revision });
    assert.throws(() => native.tunerCommand({ kind: 'confirm', expectedRevision: native.tunerState().revision }), /steadily/);
    sing(58); assert.equal(native.tuningBankState().ready, false, 'wrong target pitch never prepares a lock');
    const targets = native.tunerState().targets;
    for (const [index, target] of targets.entries()) {
      sing(target.midi);
      assert.equal(native.tuningBankState().ready, true, `target ${target.midi} is stable`);
      if (index === 1) {
        native.setMicrophone(false);
        assert.equal(native.tuningBankState().filledFrames, 0, 'microphone loss discards only the unfinished window');
        assert.equal(native.tuningBankState().capturedFrames[0], 2000, 'microphone loss preserves the first locked note');
        native.setMicrophone(true);
        assert.equal(native.tunerState().listening, false, 'microphone restoration does not silently resume capture');
        native.tunerCommand({ kind: 'listen', enabled: true, expectedRevision: native.tunerState().revision });
        sing(target.midi); assert.equal(native.tuningBankState().ready, true);
      }
      if (index === 0) {
        for (let motion = 0; motion < 3; motion++) native.control({ id: 'knob', value: 1 });
        assert.equal(native.tuningBankState().step, 0, 'tiny raw deltas do not each lock another note');
        native.control({ id: 'knob', value: 1 });
      } else native.tunerCommand({ kind: 'confirm', expectedRevision: native.tunerState().revision });
      assert.equal(native.tuningBankState().step, index + 1);
    }
    assert.equal(native.tunerState().complete, true);
    assert.deepEqual(native.tuningBankState().midi, targets.map(note => note.midi));
    assert(native.tuningBankState().capturedFrames.every(frames => frames === 2000));
    native.start({ runId: 'captured-note-bank', bpm: 120, countInBars: 1, startBar: 1, endBar: 3 });
    assert.equal(native.tunerState().listening, false); assert.equal(native.tunerState().preview.kind, 'silent');
    assert.throws(() => native.tunerCommand({ kind: 'confirm', expectedRevision: native.tunerState().revision }), /Stop the performance/);
    assert.throws(() => native.prepareTuningBank({ profile: 0, slots: [0, 1, 2, 3, 4, 5, 6, 7] }));
    until(native, 1); native.control({ id: 'L1' });
    assert(render(native, 1000).some(value => Math.abs(value) > .1), 'chart-aware manual note hit plays captured singing');
    native.stop(); assert(native.tuningBankState().capturedFrames.every(frames => frames === 2000));
    native.setMicrophone(false); assert(native.tuningBankState().capturedFrames.every(frames => frames === 2000));
    native.configureCompiled(program); assert.equal(native.tuningBankState().count, 0, 'song replacement releases the old note bank');
  } finally { native.dispose(); }
});

test('a standalone Drunk Girls B3 reference plays before the count-in and stays out of venue PCM', async () => {
  const { source, mapping } = await readMusicXmlSong(await readFile(new URL('../../../songs/drunk-girls.musicxml', import.meta.url), 'utf8'));
  assert(source && mapping);
  const { importSheetMusicXml } = await import('../sheet-musicxml.js');
  const values = source.values.map(row => [...row]);
  values[24][1] = 'ref(B3)';
  const { xml } = await importSheetMusicXml({ source: { ...source, values }, mapping });
  const { song } = await readMusicXmlSong(xml);
  assert.equal(song.preflight?.referenceMidi, 59);
  assert.equal(song.preflight?.referenceSource?.a1, 'B25');
  assert.deepEqual(song.preflight?.cues, []);
  const native = engine(Array.from(encodeCompiledProgram(song)));
  const request = { bpm: song.chart.bpm, countInBars: 1, startBar: 1, endBar: 7 };
  const producer = { producer: 0, session: 1, bindingGeneration: native.inputRouting().bindingGeneration };
  let sequence = 0;
  const pressMushroom = () => {
    for (const value of [1, 0]) native.inputEvent({ ...producer, sequence: ++sequence, input: 5, value });
  };
  try {
    native.inputAttach({ ...producer, kind: 'physical', releasedMask: 63, heldMask: 0 });
    native.call('pf_set_tuner_output', native.handle, 0);
    native.start({ ...request, runId: 'standalone-reference' });
    assert.equal(native.state().preflightStage, 1);
    pressMushroom();
    assert.equal(native.state().preflightStage, 2);
    assert.equal(native.tunerState().targets[0].midi, 59);
    for (let block = 0; block < 20; block++) assert(render(native, 1024, 0).every(sample => sample === 0));
    assert.equal(native.state().preflightStage, PF.PREFLIGHT_AWAITING_START);
    assert.equal(native.state().phase, 'idle');
    pressMushroom();
    assert.equal(native.state().phase, 'count-in');
    native.stop();
    native.start({ ...request, runId: 'resume-after-reference', startBar: 3 });
    assert.equal(native.state().phase, 'count-in');
    assert.equal(native.state().preflightStage, 0);
  } finally { native.dispose(); }
});

test('I Can Change locks sung notes during each reference and keeps the reference out of venue PCM', async () => {
  const { song } = await readMusicXmlSong(await readFile(new URL('../../../songs/i-can-change.musicxml', import.meta.url), 'utf8'));
  const native = engine(Array.from(encodeCompiledProgram(song)));
  const request = { runId: 'i-can-change', bpm: song.chart.bpm, countInBars: 1, startBar: 4, endBar: 8 };
  const feedPitch = (midi: number, blocks: number, sung: boolean) => {
    const frequency = 440 * 2 ** ((midi - 69) / 12);
    for (let block = 0; block < blocks; block++) {
      const start = native.processedFrames;
      const input = Float32Array.from({ length: 256 }, (_, index) => {
        const phase = 2 * Math.PI * frequency * (start + index) / 8000;
        return .2 * Math.sin(phase) + (sung ? .07 * Math.sin(2 * phase) + .04 * Math.sin(3 * phase) : 0);
      });
      const output = [new Float32Array(256), new Float32Array(256)];
      native.process(input, output, 256);
      assert(output.every(channel => channel.every(value => value === 0)), 'muted reference and capture produce no venue PCM');
    }
  };
  const bindingGeneration = native.inputRouting().bindingGeneration;
  const source = { producer: 0, session: 1, bindingGeneration };
  let sequence = 0;
  const turn = (ticks: number) => {
    for (let tick = 0; tick < Math.abs(ticks); tick++) native.inputEvent({ ...source, sequence: ++sequence, input: 6, value: Math.sign(ticks) });
  };
  const lock = () => { turn(4); turn(-2); };
  try {
    native.prepareLiveEffects([]);
    native.setJiggleThresholds(4, 2);
    native.inputAttach({ ...source, kind: 'physical', releasedMask: 63, heldMask: 0 });
    assert.throws(() => native.start(request), /microphone/i);
    native.setMicrophone(true);
    native.call('pf_set_tuner_output', native.handle, 0);
    native.start(request);
    assert.equal(native.state().phase, 'idle');
    assert.equal(native.state().preflightStage, PF.PREFLIGHT_TUNING);
    assert.deepEqual(native.tunerState().preview, { kind: 'note', step: 0 });
    assert.throws(() => native.start(request), /Lock every note/);
    const targetNotes = native.tunerState().targets.map(note => note.midi);
    assert.deepEqual(targetNotes, [52, 54, 56, 57, 59, 61, 63, 64]);

    feedPitch(targetNotes[0], 15, false);
    lock();
    assert.equal(native.tuningBankState().step, 0, 'a captured reference tone cannot fill a voice slot');
    assert.equal(native.tuningBankState().ready, false);
    feedPitch(targetNotes[0], 18, true);
    assert.equal(native.tunerState().preview.kind, 'note', 'the first reference is still sounding');
    assert(native.tuningBankState().ready, 'the singing is already ready to lock');
    lock();
    assert.equal(native.tuningBankState().step, 1);
    native.stop();
    assert.equal(native.state().preflightStage, 0);
    assert.equal(native.tuningBankState().count, 0, 'Stop discards an unfinished required bank');

    native.start(request);
    for (const [index, midi] of targetNotes.entries()) {
      assert.deepEqual(native.tunerState().preview, { kind: 'note', step: index });
      feedPitch(midi, 18, true);
      assert(native.tuningBankState().ready, `pitch ${midi} is stable`);
      const observation = Schema.decodeUnknownSync(TunerStateSchema)(native.tunerState());
      assert.deepEqual(observation.preview, { kind: 'note', step: index });
      assert.equal(observation.pitch.kind, 'pitched');
      if (index % 2 === 0) turn(4);
      render(native, 2000, 0);
      assert.equal(native.tunerState().pitch.kind, 'unvoiced');
      assert(native.tuningBankState().ready, 'a valid sung sample survives the breath before lock');
      if (index % 2 !== 0) turn(4);
      turn(-2);
      assert.equal(native.tuningBankState().step, index + 1);
      assert.equal(native.tuningBankState().ready, false, 'the next note requires a fresh sung sample');
    }
    assert.equal(native.state().phase, 'idle', 'the last note must not start count-in');
    assert.deepEqual(native.tuningBankState().midi, targetNotes);
    assert.equal(native.tunerState().complete, true);
    assert.equal(native.state().tunerAwaitingDismissal, true);
    assert.throws(() => native.start(request), /[Mm]ushroom/);
    for (let block = 0; block < 60; block++) {
      assert(render(native, 1024, 0).every(sample => sample === 0));
    }
    assert.equal(native.state().phase, 'idle', 'waiting longer than the count-in cannot advance the transport');
    assert.equal(native.state().tunerAwaitingDismissal, true);
    const press = ++sequence;
    assert.equal(native.call('pf_input_is_panic', native.handle, source.producer, source.session, bindingGeneration, press, 5, 1), 0);
    native.inputEvent({ ...source, sequence: press, input: 5, value: 1 });
    assert.equal(native.state().tunerAwaitingDismissal, false);
    assert.equal(native.state().phase, 'count-in', 'Mushroom starts the requested count-in');
    assert.equal(native.state().preflightStage, 0);
    assert.equal(native.state().startBar, 4);
    assert.equal(native.state().endBar, 8);
    assert.equal(native.state().countInRemaining, 4);
    native.inputEvent({ ...source, sequence: ++sequence, input: 5, value: 0 });
    assert.equal(native.call('pf_input_is_panic', native.handle, source.producer, source.session, bindingGeneration, sequence + 1, 5, 1), 1);
    native.stop();
    native.start({ ...request, startBar: 1, endBar: 66 });
    assert.equal(native.state().preflightStage, 0, 'a completed bank remains available for restart');
    assert.deepEqual(native.tuningBankState().midi, targetNotes);
    const backing = ['disco-beat', 'tom-toms'].map(voiceId => {
      const index = song.takes.findIndex(take => take.voiceId === voiceId);
      assert(index >= 0, `missing take for ${voiceId}`);
      return index;
    });
    const playback = () => backing.map(index => native.state().compiledTakes?.[index]?.playback);
    for (const bar of [12, 64]) {
      if (bar === 64) {
        for (let block = 0; block < 10000 && (native.state().bar ?? 0) < 63; block++) render(native, 128);
      }
      until(native, bar);
      assert.deepEqual(playback(), ['playing', 'playing'], `both parts enter bar ${bar} playing`);
      until(native, bar, 2);
      assert(playback().every(state => state !== 'playing'), `both parts stop on bar ${bar} beat 2 without a press`);
      until(native, bar, 4);
      assert.deepEqual(playback(), ['idle', 'idle'], `both parts stay stopped through bar ${bar}`);
      until(native, bar + 1);
      assert.deepEqual(playback(), ['playing', 'playing'], `both parts resume at bar ${bar + 1} without a turn`);
      assert(render(native, 64, 0).some(sample => sample !== 0));
    }
    native.stop();
    native.tunerCommand({ kind: 'close', expectedRevision: native.tunerState().revision });
    assert.deepEqual(native.tuningBankState().midi, targetNotes, 'closing the tuner retains completed samples');
    const bank = song.noteBanks?.find(candidate => candidate.capture?.requiredBeforeStart)?.capture;
    assert(bank);
    assert.throws(() => native.prepareExternalSample(bank.slots[0], new Float32Array([.2])), 'chart-owned samples cannot be overwritten by external uploads');
    native.tunerCommand({ kind: 'configure', root: 57, scale: 'major', expectedRevision: native.tunerState().revision });
    native.start(request);
    assert.equal(native.state().preflightStage, 0, 'changing the manual reference does not clear saved audio');
    native.stop();
    native.prepareTuningBank({ profile: bank.profile, slots: bank.slots });
    assert(native.tuningBankState().capturedFrames.every(frames => frames === 0));
    native.start(request);
    assert.equal(native.state().preflightStage, PF.PREFLIGHT_TUNING, 'replacing the slots requires the chart scale again');
    assert.deepEqual(native.tunerState().targets.map(note => note.midi), targetNotes);
  } finally { native.dispose(); }
});

test('press-driven tuned pads sound off-grid and use only the preceding pad for the alternate', async () => {
  const { song } = await readMusicXmlSong(await readFile(new URL('../../../songs/i-can-change.musicxml', import.meta.url), 'utf8'));
  const native = engine(Array.from(encodeCompiledProgram(song)));
  const request = { bpm: song.chart.bpm, countInBars: 0, startBar: 12, endBar: 16 };
  const frequency = (midi: number) => 440 * 2 ** ((midi - 69) / 12);
  const capturedRms = Math.hypot(.2, .07, .04) / Math.sqrt(2);
  const assertGain = (pcm: Float32Array, gain: number) => {
    const rms = Math.sqrt(pcm.reduce((sum, sample) => sum + sample * sample, 0) / pcm.length);
    assert(Math.abs(rms / capturedRms - gain) < .015, `expected audible gain ${gain}, got ${rms / capturedRms}`);
  };
  const hear = (id: 'L1' | 'L2' | 'R1' | 'R2', midi: number, gain = .8) => {
    native.control({ id });
    const pcm = render(native, 2000, 0);
    const crossings = pcm.reduce((count, sample, frame) => count + Number(frame > 0 && pcm[frame - 1] < 0 && sample >= 0), 0);
    assert(Math.abs(crossings - frequency(midi) / 4) < 1.25, `${id} should play MIDI ${midi}, heard ${crossings} cycles`);
    assertGain(pcm, gain);
  };
  try {
    assert.deepEqual(native.state().channels.map(channel => channel.gain), [1, .8, 1, .8]);
    native.prepareLiveEffects([]);
    native.setMicrophone(true);
    native.call('pf_set_tuner_output', native.handle, 0);
    native.start({ ...request, runId: 'press-driven' });
    for (const { midi } of native.tunerState().targets) {
      const input = Float32Array.from({ length: 4608 }, (_, frame) => {
        const phase = 2 * Math.PI * frequency(midi) * frame / 8000;
        return .2 * Math.sin(phase) + .07 * Math.sin(2 * phase) + .04 * Math.sin(3 * phase);
      });
      for (let frame = 0; frame < input.length; frame += 256) native.process(input.subarray(frame, frame + 256),
        [new Float32Array(256), new Float32Array(256)], 256);
      assert(native.tuningBankState().ready, `pitch ${midi} is stable`);
      native.control({ id: 'knob', value: 4 });
      native.control({ id: 'knob', value: -4 });
    }
    const bindingGeneration = native.inputRouting().bindingGeneration;
    native.inputAttach({ producer: 0, session: 1, bindingGeneration, kind: 'physical', releasedMask: 63, heldMask: 0 });
    native.inputEvent({ producer: 0, session: 1, bindingGeneration, sequence: 1, input: 5, value: 1 });
    until(native, 12, 2);
    native.setChannel('R1', { gain: .6 });
    assert.equal(native.state().channels[2].gain, .6, 'the drum slider is independent before the tuned section');
    native.control({ id: 'L2' });
    assert(render(native, 2000, 0).every(value => value === 0), 'early sections do not trigger tuned samples');
    until(native, 13, 2);
    assert.deepEqual(native.state().channels.map(channel => channel.gain), [.8, .8, .8, .8]);
    render(native, 1234, 0);
    hear('L2', 52);
    hear('L1', 54);
    hear('L2', 56);
    hear('L2', 52);
    hear('L1', 54);
    hear('R1', 57);
    hear('L2', 52);
    hear('R2', 59);
    hear('L1', 54);
    native.control({ id: 'L2' });
    assertGain(render(native, 800, 0), .8);
    native.setChannel('L2', { gain: .25 });
    assertGain(render(native, 800, 0), .25);
    native.setChannel('L2', { muted: true });
    assertGain(render(native, 400, 0), 0);
    native.setChannel('L2', { muted: false });
    hear('L2', 52, .25);
    hear('R2', 59);
    assert.deepEqual(native.state().channels.map(channel => channel.gain), [.8, .25, .8, .8]);
    native.stop();
    assert.equal(native.state().channels[2].gain, .6, 'the tuned section leaves the drum setting intact');
    native.start({ ...request, runId: 'press-driven-restart', startBar: 13 });
    until(native, 13, 2);
    hear('L2', 52, .25);
  } finally { native.dispose(); }
});

test('native WAV preparation converts source rate and rejects malformed replacements atomically', () => {
  const program = [PF.COMPILED_MAGIC, PF.COMPILED_VERSION, 4, 3, 120, 3, 25, 25, 0, 0, 0, 0, 0, 1, 2, 3,
    PF.COMPILED_EXTERNAL_MAGIC, 1, 0, 1, 0, 3, 0];
  const wav = new Uint8Array(60), view = new DataView(wav.buffer);
  const text = (at: number, value: string) => { for (const [index, char] of [...value].entries()) wav[at + index] = char.charCodeAt(0); };
  text(0, 'RIFF'); view.setUint32(4, wav.length - 8, true); text(8, 'WAVE'); text(12, 'fmt '); view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); view.setUint16(22, 2, true); view.setUint32(24, 12000, true); view.setUint32(28, 48000, true);
  view.setUint16(32, 4, true); view.setUint16(34, 16, true); text(36, 'data'); view.setUint32(40, 16, true);
  for (let frame = 0; frame < 4; frame++) { view.setInt16(44 + frame * 4, frame * 8192, true); view.setInt16(46 + frame * 4, -frame * 8192, true); }
  const native = engine(program);
  try {
    native.prepareExternalWav(0, wav);
    const invalid = wav.slice(); invalid[40] = 255;
    assert.throws(() => native.prepareExternalWav(0, invalid));
    native.prepareLiveEffects([]);
    assert.throws(() => native.prepareTuningBank({ profile: 0, slots: [0, 1, 2, 3, 4, 5, 6, 7] }), 'song external source owns its sample slot');
    assert.throws(() => native.prepareTuningBank({ profile: 0, slots: [1, 1, 2, 3, 4, 5, 6, 7] }), 'scale notes need distinct sample slots');
    native.start({ runId: 'native-wav', bpm: 120, countInBars: 1, startBar: 1, endBar: 3 }); until(native, 1); native.triggerExternal(0);
    const left = new Float32Array(4), right = new Float32Array(4); native.process(null, [left, right], 4);
    assert.deepEqual(Array.from(left), [0, .375, .75, 0]); assert.deepEqual(Array.from(right), [0, -.375, -.75, 0]);
  } finally { native.dispose(); }
});

test('live periodic preparation trims silence and sustains native h/g; silence, DC and noise stay unavailable', async () => {
  const { terseCaptureInput } = await import('./fixtures/terse-capture.js');
  const { compileSheetsSong } = await import('../compiled-song.js');
  const input = terseCaptureInput();
  const values = input.source.values.map(row => [...row]);
  for (const control of input.mapping.controls) values[control.cueRow - 1].fill('', 2);
  values[17][2] = '1r'; values[17][3] = '1cx'; values[17][4] = '1h'; values[17][6] = '1g'; values[17][7] = '1p';
  const mapping = { ...input.mapping, sourceBindings: input.mapping.sourceBindings?.map(binding => binding.sourceName === 'words' ? { ...binding, sustain: { kind: 'periodic' as const } } : binding) };
  const song = await compileSheetsSong({ ...input.source, values }, mapping);
  assert(song.executable, JSON.stringify(song.diagnostics));
  const program = Array.from(encodeCompiledProgram(song));
  assert(program.includes(PF.COMPILED_SUSTAIN_MAGIC));
  for (const signal of ['periodic', 'silence', 'dc', 'noise'] as const) {
    const native = engine(program);
    try {
      native.prepareLiveEffects([]); native.setMicrophone(true);
      native.start({ runId: signal, bpm: 120, countInBars: 1, startBar: 1, endBar: 6 });
      until(native, 1); press(native); release(native);
      const sample = new Float32Array(16000); let seed = 1;
      for (let frame = 0; frame < sample.length; frame++) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        sample[frame] = signal === 'periodic' ? frame < 1600 ? 0 : .3 * Math.sin(2 * Math.PI * 200 * frame / 8000)
          : signal === 'noise' ? .3 * (seed / 2147483648 - 1) : signal === 'dc' ? .3 : 0;
      }
      native.process(sample, [new Float32Array(sample.length), new Float32Array(sample.length)], sample.length);
      until(native, 3);
      if (signal !== 'periodic') {
        assert.throws(() => press(native), /Capture or load a sample/);
        render(native, 1, 0);
        assert.equal(native.state().compiledTakes?.[0].playback, 'idle', `${signal} cannot prepare a pitched sustain`);
      } else {
        press(native); render(native, 1, 0);
        assert.equal(native.state().compiledTakes?.[0].playback, 'playing');
        const held = render(native, 24000, 0);
        assert(held.every(Number.isFinite));
        assert(held.some(value => Math.abs(value) > .1), 'held source sounds beyond original two-second capture');
        assert(!held.slice(0, 800).every(value => value === 0), 'trimmed region omits captured silence');
        assert.equal(native.compiledTake(0).frames, 16000, 'parent recording remains complete');
        release(native); assert(render(native, 64, 0).every(value => value === 0));
        until(native, 5); press(native); render(native, 8000, 0); release(native);
        assert.equal(native.state().compiledTakes?.[0].playback, 'idle');
        press(native); assert(render(native, 400, 0).some(value => Math.abs(value) > .1)); release(native);
        until(native, 6); press(native); release(native);
        render(native, 16001, 0); assert.equal(native.state().compiledTakes?.[0].playback, 'idle', 'ordinary word p exits gated mode and remains finite');
      }
    } finally { native.dispose(); }
  }
});

test('canonical Drunk Girls pickup loop restarts in 0.8 and crosses numbered one without resetting', async () => {
  const { song } = await readMusicXmlSong(await readFile(new URL('../../../songs/drunk-girls.musicxml', import.meta.url), 'utf8'));
  assert(song.executable); assert.equal(song.chart.bars.length, 137);
  assert.equal(song.chart.bars[8].label, '0.8'); assert.equal(song.chart.bars[9].label, '1');
  assert.equal(song.terminalStops?.[0].text, 'x');
  assert.equal(song.releaseCapturePairs?.length, 2);
  assert.equal(song.playbackPairs?.length, 41);
  assert.deepEqual(song.samplePitches?.filter(pitch => pitch.buttonId === 'R2').map(pitch => pitch.midi),
    [...Array(16).fill(52), ...Array(15).fill(64)]);
  assert.deepEqual(song.samplePitches?.filter(pitch => pitch.buttonId === 'L1').map(pitch => pitch.midi),
    [50, 50, 53, 53, 55, 55, 57]);
  const hold = song.cues.find(cue => cue.source.a1 === 'BF22' && cue.playbackMode === 'held');
  const selection = song.selections.find(entry => entry.id === hold?.selectionId);
  assert.equal(hold?.sourceName, 'b');
  assert.equal(selection?.window.kind, 'sustain');
  assert.equal(song.takes.find(take => take.id === selection?.takeIds[0])?.sourceName, 'b');
  const native = engine(dryGuitarProgram(song));
  try {
    native.prepareLiveEffects([]); native.setMicrophone(true);
    native.start({ runId: 'dg-pickup', bpm: 144, countInBars: 1, startBar: 1, endBar: 10 });
    until(native, 9, 3);
    const guitarIndex = song.takes.findIndex(take => take.voiceId === 'guitar');
    assert(!native.compiledTake(guitarIndex).ready, 'capture continues through the last pickup');
    render(native, 1668); native.setMicrophone(false);
    const guitar = native.compiledTake(guitarIndex);
    assert(guitar.ready); assert(Math.abs(guitar.frames - 106667) <= 1); assert.equal(guitar.period, 106667);
    assert(render(native, 100, 0).some(value => Math.abs(value) > .1), 'captured source begins again at 0.8 beat 3&');
    until(native, 10); assert(render(native, 100, 0).some(value => Math.abs(value) > .1), 'numbered one keeps the ongoing eight-bar loop');
  } finally { native.dispose(); }
});

test('All I Want preserves full pickup takes and follows their written playback targets', async () => {
  const { song } = await readMusicXmlSong(await readFile(new URL('../../../songs/all-i-want.musicxml', import.meta.url), 'utf8'));
  const native = engine(Array.from(encodeCompiledProgram(song)));
  const cue = (name: string, kind: string) => {
    const action = song.cues.find(item => item.sourceName === name && item.kind === kind);
    assert(action);
    return action;
  };
  const take = (name: string) => native.compiledTake(song.takes.findIndex(item => item.sourceName === name));
  const first = cue('lead', 'arm').bar;
  let elapsed = 0;
  let input = .25;
  const advance = (bar: number, beat: number) => {
    const target = ((bar - first) * 4 + beat + 1) * 4000;
    assert(elapsed <= target);
    while (elapsed < target) {
      const count = Math.min(256, target - elapsed);
      render(native, count, input);
      native.events();
      elapsed += count;
    }
  };
  try {
    native.prepareLiveEffects([]);
    native.setMicrophone(true);
    native.start({ runId: 'pickup-cuts', bpm: 120, countInBars: 0, startBar: first });
    advance(first, 2); native.control({ id: 'R1' });
    advance(cue('lead', 'commit').bar, 2); native.control({ id: 'R1' });
    advance(cue('lead', 'play').bar, 2.375); native.control({ id: 'R1' });
    advance(cue('ahoh', 'commit').bar, 2.75); native.control({ id: 'R1' });
    advance(cue('lala', 'arm').bar, 2.75); native.control({ id: 'R2' });
    advance(cue('lala', 'commit').bar, 3.25); native.control({ id: 'R2' });
    advance(cue('lala', 'commit').bar, 3.625);
    assert.equal(take('ahoh').frames, 32000);
    assert.equal(take('lala').frames, 34000);
    input = 0;
    for (const [name, target] of [['ahoh', 2.5], ['lala', 3]] as const) {
      const play = cue(name, 'play');
      assert.equal(play.cueBeat, target, name);
      advance(play.bar, target - .125);
      native.control({ id: play.buttonId });
      advance(play.bar, target - .025);
      assert.equal(take(name).selectionIndex, null, `${name} queues until its target`);
      advance(play.bar, target);
      assert(render(native, 64, 0).some(sample => sample > .1), name);
      elapsed += 64;
      assert(Math.abs(take(name).phase - 64) <= 2, `${name} starts at the first source frame`);
    }
    const later = (name: string) => song.cues.filter(item => item.sourceName === name && item.kind === 'play')[1];
    for (const [name, late] of [['ahoh', .5], ['lala', .6]] as const) {
      const play = later(name);
      assert(play.cueBeat !== null);
      advance(play.bar, play.cueBeat + late);
      native.control({ id: play.buttonId });
      assert(render(native, 64, 0).some(sample => sample > .1), name);
      elapsed += 64;
      assert(Math.abs(take(name).phase - (late * 4000 + 64)) <= 2, `${name} skips the elapsed source frames`);
    }
    advance(later('lala').bar + 3, 0);
    assert.equal(take('ahoh').selectionIndex, null);
    assert.equal(take('lala').selectionIndex, null);
  } finally { native.dispose(); }
});

test('canonical All I Want follows the written backing without vocal preflight', async () => {
  const { song } = await readMusicXmlSong(await readFile(new URL('../../../songs/all-i-want.musicxml', import.meta.url), 'utf8'));
  assert(song.executable);
  const piano = song.followTracks?.find(track => track.voiceId === 'piano');
  const guitar = song.followTracks?.find(track => track.voiceId === 'guitar');
  assert(piano && guitar);
  const bar = (label: string) => {
    const point = song.chart.bars.find(measure => measure.label === label);
    assert(point, label);
    return point.bar;
  };
  const takeIndex = (voiceId: string) => song.takes.findIndex(take => take.voiceId === voiceId);
  const selectionAt = (track: typeof guitar, label: string) =>
    song.selections.findIndex(selection => selection.id === track.events.find(event => event.at.bar === bar(label))?.selectionId);
  const native = engine(Array.from(encodeCompiledProgram(song)));
  const advance = (reached: (state: ReturnType<typeof native.state>) => boolean) => {
    const frames = 1024;
    const input = new Float32Array(frames);
    const output = [new Float32Array(frames), new Float32Array(frames)];
    for (let attempt = 0; attempt < 4000; attempt++) {
      if (reached(native.state())) return;
      native.process(input.fill(.25), output, frames);
    }
    assert.fail('Chart checkpoint was never reached');
  };
  const at = (label: string, beat: number) =>
    advance(state => state.phase === 'playing' && state.bar === bar(label) && state.beat === beat);
  try {
    native.prepareLiveEffects([]);
    native.setMicrophone(true);
    const start = (label: string, bpm = song.chart.bpm) => native.start({ runId: 'all-i-want', bpm, countInBars: 1, startBar: bar(label), endBar: bar('Tail') });
    start('0.1');
    assert.equal(native.state().preflightStage, 0);
    at('5', 1);
    assert(native.compiledTake(takeIndex('piano')).ready);
    assert.equal(native.compiledTake(takeIndex('piano')).selectionIndex, selectionAt(piano, '4'));
    at('42', 4);
    const guitarTake = takeIndex('guitar');
    const guitarCapture = native.compiledTake(guitarTake);
    assert(guitarCapture.ready);
    assert(Math.abs(guitarCapture.frames - 80 * 8000 * 60 / song.chart.bpm) <= 1);
    assert.equal(guitarCapture.selectionIndex, selectionAt(guitar, '42'));
    assert.notEqual(selectionAt(guitar, '42'), selectionAt(guitar, '52'), 'long suffix and forced restart select different source windows');
    at('52', 4);
    assert.equal(native.compiledTake(guitarTake).selectionIndex, selectionAt(guitar, '52'));
    at('90', 4);
    assert.equal(native.compiledTake(guitarTake).selectionIndex, selectionAt(guitar, '52'));
    native.stop();
    start('214');
    at('214', 1);
    assert.equal(native.compiledTake(guitarTake).revision, guitarCapture.revision);
    assert.equal(native.compiledTake(guitarTake).selectionIndex, selectionAt(guitar, '213'));
    at('216', 4);
    assert.equal(native.compiledTake(guitarTake).selectionIndex, selectionAt(guitar, '216'));
    at('217', 1);
    assert.equal(native.compiledTake(guitarTake).selectionIndex, null, 'release runs at the next downbeat');

  } finally { native.dispose(); }
});

test('You Wanted a Hit follows the straight kick and the fill from one pickup-aligned take', async () => {
  const { song } = await readMusicXmlSong(await readFile(new URL('../../../songs/you-wanted-a-hit.musicxml', import.meta.url), 'utf8'));
  const kick = song.takes.findIndex(take => take.voiceId === 'kick-beat');
  const track = song.followTracks?.find(candidate => candidate.voiceId === 'kick-beat');
  assert(track && kick >= 0);
  const selectionAt = (bar: number) => {
    const event = track.events.find(entry => entry.at.bar === bar);
    assert(event);
    return song.selections.findIndex(selection => selection.id === event.selectionId);
  };
  const straight = selectionAt(4), fill = selectionAt(7);
  assert(straight >= 0 && fill >= 0 && straight !== fill);
  assert.deepEqual(song.selections[straight].window, { kind: 'slice', beginCount: 0, endCount: 4, loopCounts: 4 });
  assert.deepEqual(song.selections[fill].window, { kind: 'slice', beginCount: 12, endCount: 16, loopCounts: 4 });
  const native = engine(Array.from(encodeCompiledProgram(song)));
  const advanceTo = (bar: number) => {
    for (let block = 0; block < 1500; block++) {
      if (native.state().phase === 'playing' && native.state().bar === bar) return;
      render(native, 1024);
    }
    assert.fail(`Did not reach bar ${bar}`);
  };
  try {
    native.prepareLiveEffects([]);
    native.setMicrophone(true);
    native.start({ runId: 'kick-follow', bpm: song.chart.bpm, countInBars: 1, startBar: 1, endBar: 47 });
    advanceTo(5);
    assert(native.compiledTake(kick).ready);
    assert.equal(native.compiledTake(kick).selectionIndex, straight);
    advanceTo(8);
    assert.equal(native.compiledTake(kick).selectionIndex, fill);
    advanceTo(9);
    assert.equal(native.compiledTake(kick).selectionIndex, straight);
    advanceTo(47);
    assert.equal(native.compiledTake(kick).selectionIndex, null);
  } finally { native.dispose(); }
});

test('All My Friends follows named Piano 1 loops captured at matching pickups', async () => {
  const { song } = await readMusicXmlSong(await readFile(new URL('../../../songs/all-my-friends.musicxml', import.meta.url), 'utf8'));
  const straight = song.takes.findIndex(take => take.sourceName === 'straight');
  const fill = song.takes.findIndex(take => take.sourceName === 'roll');
  assert(straight >= 0 && fill >= 0);
  assert.deepEqual(song.takes[straight].begin, { bar: 1, beat: 3.5 });
  assert.deepEqual(song.takes[straight].captureEnd, { bar: 3, beat: 3.5 });
  assert.deepEqual(song.takes[fill].begin, { bar: 5, beat: 3.5 });
  assert.deepEqual(song.takes[fill].captureEnd, { bar: 7, beat: 3.5 });
  const native = engine(Array.from(encodeCompiledProgram(song)));
  try {
    native.prepareLiveEffects([]);
    native.setMicrophone(true);
    native.start({ runId: 'piano-marked-follow', bpm: song.chart.bpm, countInBars: 1, startBar: 1, endBar: 45 });
    for (const [bar, active, idle] of [[8, fill, straight], [39, straight, fill], [41, fill, straight]]) {
      for (let block = 0; (native.state().bar ?? 0) < bar && block < 2000; block++) render(native, 1024);
      assert.equal(native.state().bar, bar);
      const takes = native.state().compiledTakes;
      assert.equal(takes?.[active]?.playback, 'playing');
      assert.equal(takes?.[idle]?.playback, 'idle');
    }
  } finally { native.dispose(); }
});

test('Tribulations uses the same four recorded samples for Audition and chart playback', async () => {
  assert(tribulations.compiled);
  const native = engine(Array.from(encodeCompiledProgram(tribulations.compiled)), undefined, 48000);
  try {
    const samples = await prepareDeclaredExternalAssets(tribulations.compiled.externalSamples?.filter(sample => sample.voiceId === 'tambourine'));
    assert.deepEqual(samples.map(sample => sample.slot), [0, 1, 2, 3]);
    for (const { slot, bytes } of samples) native.prepareExternalWav(slot, bytes);
    const auditions: Float32Array[] = [];
    assert.throws(() => native.auditionTambourine(127, 0));
    native.auditionTambourine(0);
    assert(render(native, 2048, 0).every(value => value === 0));
    for (const { slot } of samples) {
      native.auditionTambourine(127, slot);
      const pcm = render(native, 2048, 0);
      assert(pcm.some(value => Math.abs(value) > .001), `audible sample in slot ${slot}`);
      assert(!auditions.some(prior => prior.every((value, frame) => value === pcm[frame])), 'each slot sounds different');
      auditions.push(pcm);
      native.auditionTambourine(-1);
      assert(render(native, 2048, 0).every(value => value === 0), 'ending audition clears tails');
      native.auditionTambourine(0);
    }

    native.start({ runId: 'early-chart-motion', bpm: 120, countInBars: 0, startBar: 1, endBar: 1 });
    until(native, 1);
    native.control({ id: 'external', slot: 0 });
    assert.deepEqual(render(native, 2048, 0), auditions[0], 'chart motion sounds on the opening bar');
    native.stop();
    assert.throws(() => native.auditionTambourine(127, 0), 'Stop disarms audition');

    for (const { slot } of samples) {
      native.start({ runId: `chart-sample-${slot}`, bpm: 120, countInBars: 0, startBar: 160, endBar: 160 });
      until(native, 160);
      native.control({ id: 'external', slot });
      assert.deepEqual(render(native, 2048, 0), auditions[slot]);
      native.stop();
    }
  } finally { native.dispose(); }
});

test('phrase play switches between the second phrase and the full capture', async () => {
  const { source, mapping } = terseCaptureInput();
  const values = source.values.map(row => [...row]);
  for (const control of mapping.controls) values[control.cueRow - 1].fill('');
  values[19][2] = 'r(strum)1';
  values[19][5] = 'c(strum)b';
  values[19][6] = 'p~2';
  values[19][9] = 'pb~1..2';
  values[11].splice(2, 4, '/1/-', '/1/-', '/2/-', '/2/-');
  const song = await compileSheetsSong({ ...source, values }, mapping);
  assert(song.executable, JSON.stringify(song.diagnostics));
  const native = engine(dryGuitarProgram(song));
  try {
    native.prepareLiveEffects([]);
    native.setMicrophone(true);
    native.start({ runId: 'phrase-play', bpm: 120, countInBars: 0, startBar: 1, endBar: 10 });
    const framesPerBar = 16000;
    function advance(frames: number, input = 0) {
      for (let remaining = frames; remaining > 0; remaining -= 512) render(native, Math.min(remaining, 512), input);
    }
    advance(2 * framesPerBar, .125);
    advance(2 * framesPerBar, .375);
    until(native, 5);
    native.control({ id: 'L1' });
    assert(render(native, 64, 0).every(value => Math.abs(value - .375) < 1e-6), 'phrase 2 begins with the second capture segment');
    advance(3 * framesPerBar - 64);
    until(native, 8);
    native.control({ id: 'L1' });
    assert(render(native, 64, 0).every(value => Math.abs(value - .375) < 1e-6), 'the existing phrase continues until the next bar');
    advance(framesPerBar - 64);
    until(native, 9);
    const full = render(native, 64, 0);
    assert(full.every(value => Math.abs(value - .125) < 1e-6), `the next-bar cue starts the full capture at phrase 1: ${[...new Set(full)]}`);
  } finally { native.dispose(); }
});

test('a written bar-end tail repeats eight bars with a silent final beat', async () => {
  const { source, mapping } = terseCaptureInput();
  const values = source.values.map(row => [...row]);
  for (const control of mapping.controls) values[control.cueRow - 1].fill('');
  values[19][2] = 'r(strum)1';
  values[19][9] = 'cx(strum)4~b';
  values[19][10] = '1p(strum)';
  const { xml } = await importSheetMusicXml({
    source: { ...source, range: 'A1:T24', values: values.map((row, index) =>
      [...row, ...Array.from({ length: 8 }, (_, bar) => index === 4 ? String(bar + 11) : '')]) },
    mapping: { ...mapping, endBar: 18 },
  });
  const { song } = await readMusicXmlSong(xml);
  assert(song.executable, JSON.stringify(song.diagnostics));
  assert.deepEqual(song.takes.map(({ begin, captureEnd, loopEnd }) => ({ begin, captureEnd, loopEnd })), [{
    begin: { bar: 1, beat: 0 }, captureEnd: { bar: 8, beat: 3 }, loopEnd: { bar: 9, beat: 0 },
  }]);

  const native = engine(dryGuitarProgram(song));
  try {
    native.prepareLiveEffects([]);
    native.setMicrophone(true);
    const framesPerBeat = 4000;
    function advance(frames: number, input: number) {
      for (let remaining = frames; remaining > 0; remaining -= 512) render(native, Math.min(remaining, 512), input);
    }
    native.start({ runId: 'bar-end-tail', bpm: 120, countInBars: 0, startBar: 1, endBar: 18 });
    advance(32 * framesPerBeat, .25);
    until(native, 9);
    assert.equal(native.compiledTake(0).frames, 31 * framesPerBeat);
    native.control({ id: 'L1' });
    const isAudible = (audio: Float32Array) => audio.some(value => Math.abs(value) > .01);
    assert(isAudible(render(native, 64, 0)), 'the take plays from the written cue');
    advance(31 * framesPerBeat - 64 + 128, 0);
    assert(!isAudible(render(native, 64, 0)), 'the final beat is silent');
    advance(framesPerBeat - 192 + 128, 0);
    assert(isAudible(render(native, 64, 0)), 'the attack returns after 32 beats');
  } finally { native.dispose(); }
});

test('Tribulations hands the pad to its repeat on bar 9 while the drum keeps looping', () => {
  assert(tribulations.compiled);
  const song = tribulations.compiled;
  const native = engine(Array.from(encodeCompiledProgram(song)));
  try {
    native.prepareLiveEffects([]);
    native.setMicrophone(true);
    native.start({ runId: 'tribulations-pad-handoff', bpm: 120, countInBars: 1, startBar: 1, endBar: 15 });
    render(native, 4001, .0625);
    assert.equal(native.state().phase, 'count-in');
    native.control({ id: 'L2' });
    for (let step = 0; step < 80 && native.state().bar !== 4; step++) render(native, 1000, .0625);
    until(native, 4, 4);
    native.control({ id: 'R1' });

    const advance = (frames: number, input: number) => {
      for (let remaining = frames; remaining > 0; remaining -= 512) render(native, Math.min(remaining, 512), input);
    };
    const count = 4000;
    advance(count / 2, .0625);
    advance(count / 2, .125);
    advance(15.5 * count, .25);
    advance(count / 2, .375);
    assert.equal(native.state().bar, 9);
    const pad = song.takes.findIndex(take => take.sourceName === 'pad');
    const drum = song.takes.findIndex(take => take.sourceName === 'drum');
    assert.equal(native.compiledTake(pad).frames, 16.5 * count);
    assert.equal(native.state().compiledTakes?.[pad].playback, 'playing');
    assert.equal(native.state().compiledTakes?.[drum].playback, 'playing');
    assert.equal(render(native, 1, 0)[0], .25 + .0625, 'first frame of the repeat is already past the live eighth');
    advance(15.5 * count - 1, 0);
    assert.equal(render(native, 1, 0)[0], .125 + .375 + .0625, 'next 4& still plays both eighths over the drum');
  } finally { native.dispose(); }
});

test('Drunk Girls layers the recorded final eighth only at four-bar repeat seams', async () => {
  const { source, mapping } = await readMusicXmlSong(await readFile(new URL('../../../songs/drunk-girls.musicxml', import.meta.url), 'utf8'));
  assert(source && mapping);
  const edited = { ...source, values: source.values.map(row => [...row]) };
  // Use sections 0.1–0.4 in a local copy of the Guitar row.
  edited.values[20][3] = 'r4&';
  edited.values[20][7] = 'cb~1..4^&';
  edited.values[20][11] = '';
  edited.values[20][43] = 'p4&';
  const { xml } = await importSheetMusicXml({ source: edited, mapping });
  const { song } = await readMusicXmlSong(xml);
  assert(song.executable, JSON.stringify(song.diagnostics));
  const guitar = song.takes.find(take => take.voiceId === 'guitar');
  assert(guitar);
  assert.deepEqual([guitar.begin, guitar.captureEnd], [{ bar: 1, beat: 3.5 }, { bar: 6, beat: 0 }]);
  assert.deepEqual(song.selections.find(selection => selection.id === song.cues.find(cue => cue.source.a1 === 'H21')?.selectionId)?.window,
    { kind: 'intro-loop', repeatBeginCount: 0, endCount: 16, overlapFinalEighth: true });

  const invalid = structuredClone(edited);
  invalid.values[20][7] = 'c4&~1..4^&';
  const rejected = await compileSheetsSong(invalid, mapping);
  assert(!rejected.executable);
  assert(rejected.diagnostics.some(issue => issue.code === 'repeat-range' && issue.source.a1 === 'H21'));

  const sampleRate = 14400;
  const native = engine(dryGuitarProgram(song), undefined, sampleRate);
  let frame = 0, framesPerCount = 0;
  function renderUntil(count: number, input: (elapsedCounts: number) => number = () => 0) {
    const end = Math.ceil(count * framesPerCount);
    let last: number | undefined;
    while (frame < end) {
      const size = Math.min(end - frame, 512);
      const pcm = Float32Array.from({ length: size }, (_, index) => input((frame + index) / framesPerCount));
      const out = [new Float32Array(size), new Float32Array(size)];
      native.process(pcm, out, size, [new Float32Array(size), new Float32Array(size)]);
      last = out[0].at(-1);
      frame += size;
      for (const event of native.events()) assert.notEqual(event.type, 'fault', event.error ?? 'native fault');
    }
    return last;
  }
  function start(bpm: number, startBar: number, endBar: number) {
    frame = 0; framesPerCount = sampleRate * 60 / bpm;
    native.start({ runId: `overlap-${startBar}`, bpm, countInBars: 0, startBar, endBar, loop: false, automatic: false });
  }
  function check(count: number, expected: number) {
    const actual = renderUntil(count);
    assert(actual !== undefined && Math.abs(actual - expected) < 1e-6, `count ${count}: expected ${expected}, got ${actual}`);
  }
  try {
    native.prepareLiveEffects([]); native.setMicrophone(true);
    start(144, 1, 15);
    renderUntil(21, elapsed => elapsed < 5 ? .125 : elapsed < 20.5 ? .25 : .375);
    assert.equal(native.compiledTake(song.takes.indexOf(guitar)).frames, framesPerCount * 16.5);
    check(21 + 1 / framesPerCount, .25);
    check(24.65, .25);
    check(36.4, .25);
    check(36.65, .5);
    check(37.25, .25);
    check(52.65, .5);
    native.stop();

    start(180, 41, 51);
    renderUntil(2);
    native.control({ id: 'L2' });
    check(4.65, .125);
    check(5.25, .25);
    check(20.65, .5);
    check(21.25, .25);
    check(36.65, .5);
  } finally { native.dispose(); }
});

test('Home filters the same Arp take on the written downbeat', async () => {
  const { song } = await readMusicXmlSong(await readFile(new URL('../../../songs/home.musicxml', import.meta.url), 'utf8'));
  const arp = song.loopFollowTracks?.find(track => track.voiceId === 'arp-synth');
  const selectionAt = (bar: number) => arp?.events.find(event => event.at.bar === bar);
  assert.equal(selectionAt(19)?.selectionId, selectionAt(17)?.selectionId);
  assert.equal(selectionAt(19)?.lowPass, true);
  const invert = song.cues.find(cue => cue.kind === 'commit' && cue.voiceId === 'arp-synth' && cue.sourceName === 'invert');
  assert(invert?.selectionId);
  assert.equal(selectionAt(83)?.selectionId, invert.selectionId);
  assert.equal(selectionAt(83)?.lowPass, true);
  const native = engine(Array.from(encodeCompiledProgram(song)));
  try {
    native.prepareLiveEffects([]);
    native.setMicrophone(true);
    native.start({ runId: 'home-arp-filter', bpm: 120, countInBars: 0, startBar: 11, endBar: 42 });
    until(native, 11);
    const origin = native.processedFrames;
    function to(bar: number, sourceFrequency = 0) {
      const end = origin + (bar - 11) * 16000;
      while (native.processedFrames < end) {
        const start = native.processedFrames;
        const count = Math.min(512, end - start);
        const input = Float32Array.from({ length: count }, (_, i) => sourceFrequency ? .2 * Math.sin((start + i) * 2 * Math.PI * sourceFrequency / 8000) : 0);
        native.process(input, [new Float32Array(count), new Float32Array(count)], count);
      }
    }
    to(13);
    native.control({ id: 'L1' });
    to(14, 2500);
    native.control({ id: 'L1' });
    to(15, 2500);
    to(17);
    const dry = render(native, 1024, 0);
    to(19);
    const filtered = render(native, 1024, 0).slice(256);
    const peak = (pcm: Float32Array) => Math.max(...pcm.map(Math.abs));
    assert(peak(dry) > .15, 'the dry base recording plays');
    assert(peak(filtered) > .001 && peak(filtered) < .045, 'filter attenuates the treble of that same recording');
    to(41);
    assert(peak(render(native, 1024, 0).slice(256)) > .15, 'the written dry entrance removes the filter');
  } finally { native.dispose(); }
});

test('Home replays the captured Cowbell strike at the written subdivisions', async () => {
  const { song } = await readMusicXmlSong(await readFile(new URL('../../../songs/home.musicxml', import.meta.url), 'utf8'));
  const native = engine(Array.from(encodeCompiledProgram(song)));
  try {
    native.prepareLiveEffects([]);
    native.setMicrophone(true);
    native.start({ runId: 'home-cowbell-rhythm', bpm: 120, countInBars: 0, startBar: 16, endBar: 22 });
    until(native, 16);
    const origin = native.processedFrames;
    function to(bar: number, beat = 0, input = 0) {
      const end = origin + (bar - 16) * 16000 + beat * 4000;
      while (native.processedFrames < end) render(native, Math.min(512, end - native.processedFrames), input);
    }
    native.control({ id: 'R1' });
    to(17, .5);
    to(17, .75, .125);
    to(18);
    native.control({ id: 'R1' });
    to(19);
    assert(render(native, 64, 0).every(sample => sample === 0), 'the recording does not loop on commit');
    for (const beat of [.5, .75, 2.5]) {
      to(19, beat);
      assert(render(native, 128, 0).some(sample => Math.abs(sample) > .1), `strike on ${beat + 1}`);
    }
    to(20, .5);
    assert(render(native, 128, 0).some(sample => Math.abs(sample) > .1), '20 retains the first strike');
    to(20, .77);
    assert(render(native, 128, 0).every(sample => sample === 0), '20 omits the second strike');
    to(20, 2.5);
    assert(render(native, 128, 0).some(sample => Math.abs(sample) > .1), '20 retains the final strike');
    native.control({ id: 'R1' });
    assert(native.state().channels.find(channel => channel.id === 'R1')?.muted);
    assert(render(native, 128, 0).every(sample => sample === 0), 'toggle mutes the currently ringing strike');
    to(21, .5);
    assert(render(native, 128, 0).every(sample => sample === 0), 'the next written Cowbell strike stays muted');
    to(22);
    native.control({ id: 'R1' });
    assert.equal(native.state().channels.find(channel => channel.id === 'R1')?.muted, false);
    assert(render(native, 128, 0).every(sample => sample === 0), 'unmuting does not add an unwritten hit');
    to(22, .5);
    assert(render(native, 128, 0).some(sample => Math.abs(sample) > .1), 'Cowbell resumes at its next written strike');
  } finally { native.dispose(); }
});

test('Home can mute Wood Block mid-loop and restore it at the current phase', async () => {
  const { song } = await readMusicXmlSong(await readFile(new URL('../../../songs/home.musicxml', import.meta.url), 'utf8'));
  const native = engine(Array.from(encodeCompiledProgram(song)));
  try {
    native.prepareLiveEffects([]);
    native.setMicrophone(true);
    native.start({ runId: 'home-wood-block-toggle', bpm: 120, countInBars: 0, startBar: 4, endBar: 12 });
    until(native, 4);
    const origin = native.processedFrames;
    function to(bar: number, input = 0) {
      const end = origin + (bar - 4) * 16000;
      while (native.processedFrames < end) render(native, Math.min(512, end - native.processedFrames), input);
    }
    native.control({ id: 'L2' });
    to(5);
    to(8, .2);
    native.control({ id: 'L2' });
    to(9, .2);
    const block = song.takes.findIndex(take => take.voiceId === 'wood-block');
    assert(render(native, 128, 0).some(sample => Math.abs(sample) > .1));
    const phase = native.compiledTake(block).phase;
    native.control({ id: 'L2' });
    assert(native.state().channels.find(channel => channel.id === 'L2')?.muted);
    assert(render(native, 1024, 0).every(sample => sample === 0));
    assert.equal(native.compiledTake(block).phase, phase + 1024, 'the muted loop advances');
    native.control({ id: 'L2' });
    assert.equal(native.state().channels.find(channel => channel.id === 'L2')?.muted, false);
    assert.equal(native.compiledTake(block).phase, phase + 1024, 'unmuting keeps the loop position');
    assert(render(native, 128, 0).some(sample => Math.abs(sample) > .1));
  } finally { native.dispose(); }
});
