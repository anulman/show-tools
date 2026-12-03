import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import song from '../../../songs/drunk-girls.js';
import { encodeCompiledProgram } from '../compiled-native.js';
import { PF } from '../wasm-abi.js';
import { NativePerformance } from '../wasm-performance.js';

const wasm = await WebAssembly.compile(await readFile(new URL('../../../ui/practice/wasm/manual-clock.wasm', import.meta.url)));
const rate = 48000;
const fundamental = 240;
const lowerHarmonic = .035;
const upperHarmonic = .025;
const compiled = song.compiled ?? assert.fail('the Drunk Girls chart is executable');
const guitarTake = compiled.takes.findIndex(take => take.sourceName === 'guitar');
const captureEnd = compiled.takes[guitarTake]?.captureEnd ?? assert.fail('the guitar capture has an authored end');
const gate = compiled.cues.find(cue => cue.playbackMode === 'gated' && cue.voiceId === 'guitar')
  ?? assert.fail('the chart includes a guitar gate');

function guitarEngine(expression: boolean) {
  let memory: WebAssembly.Memory;
  const instance = new WebAssembly.Instance(wasm, {
    env: { abort() { throw new Error('WASM aborted'); }, emscripten_notify_memory_growth() {} },
    wasi_snapshot_preview1: {
      fd_write(_fd: number, _vectors: number, _count: number, written: number) {
        new DataView(memory.buffer).setUint32(written, 0, true);
        return 0;
      },
      fd_close: () => 0,
      fd_seek: () => 0,
      proc_exit(code: number) { throw new Error(`WASM exited ${code}`); },
    },
  });
  assert(instance.exports.memory instanceof WebAssembly.Memory);
  memory = instance.exports.memory;
  if (typeof instance.exports._initialize === 'function') instance.exports._initialize();
  const program = encodeCompiledProgram({
    ...compiled,
    inputBindings: [{ controlId: 'blue', target: { kind: 'cue-rows', rows: [gate.buttonId] } }],
    selections: compiled.selections.map(selection => !expression && selection.id === gate.selectionId
      ? { ...selection, window: { kind: 'sustain' } }
      : selection),
  });
  return new NativePerformance({ api: instance.exports, sampleRate: rate, mode: PF.PRACTICE,
    compiledProgram: Array.from(program), clickGain: 0,
    initialVoiceEffects: Array.from({ length: PF.VOICE_PROFILES }, (_, profile) => ({ profile, effects: [] })) });
}

function amplitude(pcm: Float32Array, hz: number) {
  let cosine = 0, sine = 0;
  for (let i = 0; i < pcm.length; i++) {
    const phase = 2 * Math.PI * i * hz / rate;
    const windowed = pcm[i] * (.5 - .5 * Math.cos(2 * Math.PI * i / pcm.length));
    cosine += windowed * Math.cos(phase);
    sine += windowed * Math.sin(phase);
  }
  return 4 * Math.hypot(cosine, sine) / pcm.length;
}

function readPitch(pcm: Float32Array) {
  let best = { hz: 0, amplitude: 0 };
  for (let hz = 190; hz <= 300; hz++) {
    const strength = amplitude(pcm, hz);
    if (strength > best.amplitude) best = { hz, amplitude: strength };
  }
  assert(best.amplitude > .05, 'the guitar remains audible');
  return best.hz;
}

function expectPitch(pcm: Float32Array, semitones: number, label: string) {
  const expected = fundamental * 2 ** (semitones / 12);
  const actual = readPitch(pcm);
  assert(Math.abs(actual - expected) < 1.1, `${label}: expected ${expected.toFixed(1)} Hz, heard ${actual} Hz`);
}

function playGuitar(expression: boolean, check: (render: (frames: number) => Float32Array, edge: (value: 0 | 1) => void, rotate: (delta: number) => void) => void) {
  const native = guitarEngine(expression);
  const { bpm } = song.chart;
  const framesPerBeat = rate * 60 / bpm;
  const at = (bar: number, beat = 0) => Math.ceil((1 + (bar - 1) * compiled.meter.numerator + beat) * framesPerBeat) + 64;
  const bindingGeneration = native.inputRouting().bindingGeneration;
  let sequence = 0;
  const input = (input: number, value: number) =>
    native.inputEvent({ producer: 0, session: 1, bindingGeneration, sequence: ++sequence, input, value });
  const edge = (value: 0 | 1) => input(0, value);
  const rotate = (delta: number) => input(6, delta);
  let frame = 0;
  const render = (frames: number, capture = false) => {
    const left = new Float32Array(frames);
    const pcm = Float32Array.from({ length: frames }, (_, offset) => {
      if (!capture) return 0;
      const phase = 2 * Math.PI * fundamental * (frame + offset) / rate;
      return .24 * Math.sin(phase) + lowerHarmonic * Math.sin(4 * phase) + upperHarmonic * Math.sin(7 * phase);
    });
    native.process(pcm, [left, new Float32Array(frames)], frames);
    frame += frames;
    for (const event of native.events()) assert.notEqual(event.type, 'fault', event.error ?? 'native playback fault');
    return left;
  };

  try {
    native.inputAttach({ producer: 0, session: 1, bindingGeneration, kind: 'physical', releasedMask: 63, heldMask: 0 });
    native.setMicrophone(true);
    native.start({ runId: 'gated-guitar', bpm, countInBars: 0, startBar: 1, endBar: gate.bar + 4, automatic: false });
    render(at(1)); edge(1); edge(0);
    const endOfCapture = at(captureEnd.bar, captureEnd.beat);
    while (frame < endOfCapture) render(Math.min(2048, endOfCapture - frame), true);
    assert(native.compiledTake(guitarTake).ready, 'the authored guitar capture is ready before the hold');
    const gateFrame = at(gate.bar, gate.cueBeat ?? 0);
    while (frame < gateFrame) render(Math.min(2048, gateFrame - frame));
    rotate(-24); render(6000);
    edge(1); render(12000);
    check(render, edge, rotate);
  } finally {
    native.dispose();
  }
}

function harmonicRatio(pcm: Float32Array, hz: number) {
  return amplitude(pcm, 4 * hz) / amplitude(pcm, 7 * hz) / (lowerHarmonic / upperHarmonic);
}

test('an opted-in physical guitar gate accumulates signed bend and sweeps wah until release', () => {
  playGuitar(true, (render, edge, rotate) => {
    const root = render(12000);
    expectPitch(root, 0, 'knob movement before the press leaves the attack at root');
    const centered = harmonicRatio(root, fundamental);
    // This probe puts its fourth harmonic near the center of the approved 30%-wet filter.
    assert(centered > 1.48 && centered < 1.59, `center wah harmonic ratio was ${centered}`);

    rotate(4); expectPitch(render(12000), 1, 'first positive movement');
    rotate(4); expectPitch(render(12000), 2, 'second positive movement adds another semitone');
    rotate(100);
    const high = render(12000);
    expectPitch(high, 3, 'clockwise travel is bounded');
    const swept = harmonicRatio(high, fundamental * 2 ** (3 / 12));
    assert(swept > .65 && swept < .76, `clockwise wah shifts emphasis toward the seventh harmonic, measured ${swept}`);

    rotate(-12); expectPitch(render(12000), 0, 'reverse travel starts from the clamped position');
    rotate(-100); expectPitch(render(12000), -3, 'counterclockwise travel is bounded');
    render(rate); expectPitch(render(12000), -3, 'the position persists while the knob is still');

    edge(0); render(12000);
    assert(render(128).every(sample => sample === 0), 'physical release silences the bent gate');
    rotate(100); render(6000);
    edge(1); render(12000);
    const replay = render(12000);
    expectPitch(replay, 0, 'the next physical hold starts at root');
    assert(Math.abs(harmonicRatio(replay, fundamental) / centered - 1) < .02,
      'the next hold also resets the wah to center');
    edge(0);
  });
});

test('a guitar gate without the opt-in keeps its existing velocity bend', () => {
  playGuitar(false, (render, edge, rotate) => {
    const root = render(12000);
    expectPitch(root, 0, 'unconfigured guitar attack');
    assert(Math.abs(harmonicRatio(root, fundamental) - 1) < .03, 'the unconfigured gate keeps the dry harmonic balance');
    rotate(4); render(12000);
    rotate(4);
    const first = readPitch(render(12000));
    assert(first > fundamental + 4, 'the unconfigured gate still bends with a clockwise turn');
    rotate(4);
    const second = readPitch(render(12000));
    assert.equal(second, first, 'equal velocity remains the same bend on an unconfigured gate');
    edge(0);
  });
});
