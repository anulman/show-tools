import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { compileSheetsSong, type SongMapping } from '../compiled-song.js';
import { encodeCompiledProgram } from '../compiled-native.js';
import { readMusicXmlSong } from '../musicxml-song.js';
import { importSheetMusicXml } from '../sheet-musicxml.js';
import { NativePerformance } from '../wasm-performance.js';
import { PF } from '../wasm-abi.js';
import { CONTROL_IDS } from '../model.js';

const wasm = await WebAssembly.compile(await readFile(new URL('../../../ui/practice/wasm/manual-clock.wasm', import.meta.url)));
const source = {
  sourceVersion: 1,
  spreadsheetId: 'abcdefghijklmnopqrstuv',
  sheetId: 102,
  sheetName: 'Word capture',
  range: 'A1:H6',
  values: [
    ['', 'Drunk Girls release capture'],
    ['', '120'],
    ['Section', '', 'Verse'],
    ['Bar', 'Lead-in', '1', '2', '3', '4', '5', '6'],
    ['AF - Girls'],
    ['R2', '', '', '4ru(drunk)', '1cx(drunk)+1ru(girls) 2cx(girls)', '4pp(drunk+girls)', '2pp(drunk+girls) 4pp(drunk+girls)', '3p(drunk)'],
  ],
  notes: {},
};
const mapping: SongMapping = {
  mappingVersion: 6, notationVersion: 'terse-v2', songId: 'word-capture',
  spreadsheetId: source.spreadsheetId, sheetId: 102, sheetName: source.sheetName,
  titleCell: 'B1', bpmCell: 'B2', sectionRow: 3, barRow: 4, leadInColumn: 2, startBar: 1, endBar: 6,
  meter: { numerator: 4, denominator: 4 },
  controls: [{ buttonId: 'R2', voiceId: 'girls', cueRow: 6, arrangementRow: 5, nameNoteCell: 'A6', playbackMode: 'one-shot' }],
  inputBindings: [{ controlId: 'blue', target: { kind: 'cue-rows', rows: ['R2'] } }],
  sourceBindings: [
    { buttonId: 'R2', sourceName: 'drunk', playbackMode: 'one-shot' },
    { buttonId: 'R2', sourceName: 'girls', playbackMode: 'one-shot', default: true },
  ],
  liveParts: [], cueWindow: { earlyMs: 25, lateMs: 25, ties: 'reject' },
  capturePolicies: [{ voiceId: 'girls', retention: 'variant', gain: 1 }],
  layerGroups: [], variantRules: [], variantReuses: [], overrides: [], deferredRows: [],
};

function engine(program: Float64Array, sampleRate: number) {
  let memory: WebAssembly.Memory;
  const instance = new WebAssembly.Instance(wasm, {
    env: { abort() { throw new Error('WASM aborted'); }, emscripten_notify_memory_growth() {} },
    wasi_snapshot_preview1: {
      fd_write(_fd: number, _vectors: number, _count: number, written: number) { new DataView(memory.buffer).setUint32(written, 0, true); return 0; },
      fd_close: () => 0, fd_seek: () => 0, proc_exit(code: number) { throw new Error(`WASM exited ${code}`); },
    },
  });
  assert(instance.exports.memory instanceof WebAssembly.Memory);
  memory = instance.exports.memory;
  if (typeof instance.exports._initialize === 'function') instance.exports._initialize();
  return new NativePerformance({
    api: instance.exports, sampleRate, mode: PF.PRACTICE, compiledProgram: Array.from(program), clickGain: 0,
    initialVoiceEffects: Array.from({ length: 6 }, (_, profile) => ({ profile, effects: [] })),
  });
}

function runAudio(native: NativePerformance, rate: number) {
  const beatFrames = rate / 2;
  let frame = 0;
  const faults: string[] = [];
  const render = (frames: number, input: number | ((frame: number) => number) = 0) => {
    const output = [new Float32Array(frames), new Float32Array(frames)];
    const pcm = typeof input === 'number'
      ? new Float32Array(frames).fill(input)
      : Float32Array.from({ length: frames }, (_, offset) => input(frame + offset));
    native.process(pcm, output, frames);
    frame += frames;
    for (const event of native.events()) if (event.type === 'fault') faults.push(event.error ?? 'Native audio fault');
    return output[0];
  };
  const until = (bar: number, beat: number, input = 0) => {
    const limit = frame + beatFrames * 32;
    while (frame < limit) {
      const state = native.state();
      if (state.phase === 'playing' && state.bar === bar && state.beat === beat) return;
      render(64, input);
    }
    assert.fail(`Transport did not reach ${bar}:${beat}. Faults: ${faults.join(', ')}`);
  };
  return { beatFrames, faults, render, until, frame: () => frame };
}

function physical(native: NativePerformance, session: number) {
  const bindingGeneration = native.inputRouting().bindingGeneration;
  native.inputAttach({ producer: 0, session, bindingGeneration, kind: 'physical', releasedMask: 63, heldMask: 0 });
  let sequence = 0;
  const edge = (value: 0 | 1, input = 0) => native.inputEvent({ producer: 0, session, bindingGeneration, sequence: ++sequence, input, value });
  return { edge, revoke: () => native.inputRevoke({ producer: 0, session }) };
}

async function compiledFixture(cueSource = source, cueMapping = mapping) {
  const { xml } = await importSheetMusicXml({ source: cueSource, mapping: cueMapping });
  const { song } = await readMusicXmlSong(xml);
  assert.equal(song.executable, true, JSON.stringify(song.diagnostics));
  return song;
}

for (const rate of [44100, 48000]) test(`release captures actual word lengths and ordered paired taps overlap at ${rate} Hz`, async () => {
  const song = await compiledFixture(), native = engine(encodeCompiledProgram(song), rate);
  const { beatFrames, faults, render, until, frame } = runAudio(native, rate);
  const { edge } = physical(native, 1);
  const bindingGeneration = native.inputRouting().bindingGeneration;
  native.inputAttach({ producer: 1, session: 2, bindingGeneration, kind: 'pointer', releasedMask: 223, heldMask: 0 });
  const foreignEdge = (sequence: number, value: 0 | 1) =>
    native.inputEvent({ producer: 1, session: 2, bindingGeneration, sequence, input: CONTROL_IDS.indexOf('R2'), value });
  const advance = (beats: number, amplitude = 0) => render(Math.round(beatFrames * beats), amplitude);
  try {
    native.setMicrophone(true);
    native.start({ runId: 'words', bpm: 120, countInBars: 0, startBar: 1, endBar: 6 });
    until(2, 1);
    edge(1);
    assert.deepEqual(native.state().recording, { id: 'R2', status: 'armed' });
    until(2, 4);
    advance(.14);
    assert.equal(native.compiledTake(0).frames, 0, 'holding from the start of the bar through the guide leaves capture armed');
    const firstStart = frame();
    edge(0);
    assert.deepEqual(native.state().recording, { id: 'R2', status: 'recording' });
    advance(1.02, .15);
    foreignEdge(1, 1); foreignEdge(2, 0);
    assert.equal(native.compiledTake(0).ready, false, 'another binding cannot cut this source');
    edge(1);
    assert.equal(native.compiledTake(0).ready, false, 'the middle press keeps recording the first word');
    assert.deepEqual(native.state().recording, { id: 'R2', status: 'recording' });
    advance(.18, .15);
    const firstFrames = frame() - firstStart;
    const secondStart = frame();
    edge(0);
    assert.equal(native.compiledTake(0).frames, firstFrames, 'the second release stores the full first word');
    assert.deepEqual(native.state().recording, { id: 'R2', status: 'recording' });
    advance(1.08, .27);
    assert.equal(native.compiledTake(1).ready, false, 'passing the beat-2 guide does not commit');
    const secondFrames = frame() - secondStart;
    edge(1); edge(0);
    assert.equal(native.state().recording, null);
    assert.equal(native.compiledTake(1).frames, secondFrames);
    assert.notEqual(firstFrames, secondFrames);

    const tap = () => { edge(1); edge(0); };
    const hears = (level: number) => render(64).some(sample => Math.abs(sample - level) < .001);
    until(4, 3); advance(.45);
    tap();
    assert(hears(0), 'a press before the pair window is ignored');
    advance(.15);
    tap();
    assert(hears(.15), 'the first press plays the first word at 0.4 beat early');
    until(4, 4); advance(.5);
    tap();
    assert(hears(.42), 'a second press between the guides plays the second word over the first');
    tap();
    assert(hears(.42), 'extra presses after both words have no effect');

    until(5, 2); advance(.45);
    tap();
    assert(hears(.15), 'the next pair starts with the first word even on a late first press');
    until(5, 3); advance(.39);
    tap();
    assert(hears(.42), 'the second word can be triggered late too');
    until(6, 2); advance(.66);
    tap();
    assert(hears(.15), 'an unpaired word accepts its own wider window');
    assert.deepEqual(faults, []);
  } finally { native.dispose(); }
});

test('a late first release always records the first word and both words play afterward', async () => {
  const song = await compiledFixture(), native = engine(encodeCompiledProgram(song), 48000);
  const { beatFrames, until, render, faults } = runAudio(native, 48000);
  const { edge } = physical(native, 1);
  try {
    native.setMicrophone(true);
    native.start({ runId: 'late-first-release', bpm: 120, countInBars: 0, startBar: 1, endBar: 6 });
    until(2, 1); edge(1);
    until(2, 4); render(beatFrames * .75);
    edge(0);
    render(2400, .15);
    edge(1);
    render(2400, .15);
    edge(0);
    render(2400, .27);
    edge(1); edge(0);
    assert.equal(native.compiledTake(0).frames, 4800);
    assert.equal(native.compiledTake(1).frames, 2400);
    until(4, 4);
    render(beatFrames * .4);
    edge(1); edge(0);
    assert(render(64).some(sample => Math.abs(sample - .15) < .001));
    render(beatFrames * .5);
    edge(1); edge(0);
    assert(render(64).some(sample => Math.abs(sample - .27) < .001));
    assert.deepEqual(faults, []);
  } finally { native.dispose(); }
});

test('a held release-captured word accepts the paired tap window and ends on release', async () => {
  const heldSource = structuredClone(source);
  heldSource.values[5][7] = '3h(girls)';
  const heldMapping: SongMapping = {
    ...mapping,
    sourceBindings: mapping.sourceBindings?.map(binding => binding.sourceName === 'girls'
      ? { ...binding, sustain: { kind: 'periodic' } }
      : binding),
  };
  const song = await compiledFixture(heldSource, heldMapping), native = engine(encodeCompiledProgram(song), 48000);
  const { beatFrames, until, render } = runAudio(native, 48000);
  const { edge } = physical(native, 1);
  try {
    native.setMicrophone(true);
    native.start({ runId: 'hold-word', bpm: 120, countInBars: 0, startBar: 1, endBar: 6 });
    until(2, 4);
    edge(1); edge(0);
    until(3, 1, .15);
    edge(1); edge(0);
    render(beatFrames / 2, sample => .27 * Math.sin(2 * Math.PI * sample / 200));
    edge(1); edge(0);

    until(6, 2);
    render(beatFrames * .68);
    edge(1); edge(0);
    assert.equal(native.state().compiledTakes?.[1].playback, 'idle', 'outside a quarter beat is too early');
    render(beatFrames * .1);
    edge(1);
    assert.equal(native.state().compiledTakes?.[1].playback, 'playing', 'a press over 25 ms early starts the held word');
    assert(render(beatFrames).some(sample => Math.abs(sample) > .1));
    edge(0);
    assert.equal(native.state().compiledTakes?.[1].playback, 'idle', 'release stops the held word');
  } finally { native.dispose(); }
});

test('retiring the input cancels an armed or in-flight word without publishing it', async () => {
  const song = await compiledFixture(), native = engine(encodeCompiledProgram(song), 48000);
  const { until, render } = runAudio(native, 48000);
  const first = physical(native, 1);
  try {
    native.setMicrophone(true);
    native.start({ runId: 'words', bpm: 120, countInBars: 0, startBar: 1, endBar: 6 });
    until(2, 4);
    first.edge(1);
    assert.equal(native.state().recording?.status, 'armed');
    first.revoke();
    assert.equal(native.state().recording, null, 'retiring a held input does not release it musically');
    assert.equal(native.compiledTake(0).ready, false);
    const second = physical(native, 2);
    second.edge(1); second.edge(0);
    render(1200, .3);
    second.revoke();
    assert.equal(native.state().recording, null);
    assert.equal(native.compiledTake(0).ready, false);
  } finally { native.dispose(); }
});

for (const cancellation of ['stop', 'microphone loss', 'mushroom'] as const) {
  test(`a ${cancellation} cancels the unfinished second word and retains the first`, async () => {
    const song = await compiledFixture(), native = engine(encodeCompiledProgram(song), 48000);
    const { until, render } = runAudio(native, 48000);
    const { edge } = physical(native, 1);
    try {
      native.setMicrophone(true);
      native.start({ runId: 'words', bpm: 120, countInBars: 0, startBar: 1, endBar: 6 });
      until(2, 4);
      edge(1); edge(0);
      render(1200, .3);
      edge(1); edge(0);
      render(1200, .4);
      assert.equal(native.compiledTake(0).ready, true);
      if (cancellation === 'stop') native.stop();
      else if (cancellation === 'microphone loss') native.setMicrophone(false);
      else edge(1, 5);
      assert.equal(native.state().recording, null);
      assert.equal(native.compiledTake(0).frames, 1200);
      assert.equal(native.compiledTake(1).ready, false);
    } finally { native.dispose(); }
  });
}

for (const { endBar, loop } of [{ endBar: 3, loop: false }, { endBar: 3, loop: true }, { endBar: 6, loop: false }]) test(`a missed final press stores the second word at the deadline (end bar ${endBar}, loop ${loop})`, async () => {
  const extendedSource = structuredClone(source);
  extendedSource.values[5][4] = '1cx(drunk)+1ru(girls) 3cx(girls)';
  const song = await compiledFixture(extendedSource), native = engine(encodeCompiledProgram(song), 48000);
  const { beatFrames, until, render, frame, faults } = runAudio(native, 48000);
  const { edge } = physical(native, 1);
  try {
    native.setMicrophone(true);
    native.start({ runId: 'words', bpm: 120, countInBars: 0, startBar: 1, endBar, loop });
    until(2, 4);
    edge(1); edge(0);
    until(3, 1, .15);
    edge(1); edge(0);
    const secondStart = frame();
    until(3, 4, .27);
    const deadline = frame() + beatFrames;
    render(beatFrames / 2, .27);
    assert.equal(native.compiledTake(1).ready, false);
    render(beatFrames, .27);
    assert.equal(native.state().recording, null);
    assert.equal(native.compiledTake(1).ready, true);
    const cut = native.compiledTake(1).frames + secondStart;
    assert(cut >= deadline - 64 && cut <= deadline, 'the take ends on the next bar line');
    assert(render(64).every(sample => sample === 0), 'the automatic save stays silent');
    assert.deepEqual(faults, []);
  } finally { native.dispose(); }
});

test('a release arm with a missing second store cannot compile into a runnable chart', async () => {
  const invalidSource = structuredClone(source);
  invalidSource.values[5][4] = '1cx(drunk)+1ru(girls)';
  const compiled = await compileSheetsSong(invalidSource, mapping);
  assert.equal(compiled.executable, false);
  assert(compiled.diagnostics.some(problem => problem.severity === 'error' && problem.source.a1 === 'E6'));
});

test('two separate pads store one clip each from their own release and press', async () => {
  const singleSource = structuredClone(source);
  singleSource.range = 'A1:H8';
  singleSource.values[5] = ['R2', '', '', 'ru(drunk)', 'cx(drunk)', 'p(drunk)', '', ''];
  singleSource.values.push(['AF - Second'], ['R1', '', '', '', 'ru(other)', 'cx(other)', 'p(other)', '']);
  const singleMapping: SongMapping = {
    ...mapping,
    controls: [...mapping.controls, { buttonId: 'R1', voiceId: 'other', cueRow: 8, arrangementRow: 7, nameNoteCell: 'A7', playbackMode: 'one-shot' }],
    capturePolicies: [...mapping.capturePolicies, { voiceId: 'other', retention: 'variant', gain: 1 }],
  };
  const song = await compiledFixture(singleSource, singleMapping);
  assert.equal(song.releaseCapturePairs?.length, 2);
  assert(song.releaseCapturePairs.every(capture => capture.secondTakeId === undefined));
  const native = engine(encodeCompiledProgram(song), 8000);
  try {
    native.prepareLiveEffects([]);
    native.setMicrophone(true);
    native.start({ runId: 'standalone-ru', bpm: 120, countInBars: 0, startBar: 1, endBar: 6 });
    const input = { producer: 0, session: 1, bindingGeneration: native.inputRouting().bindingGeneration };
    native.inputAttach({ ...input, kind: 'pointer', releasedMask: 15, heldMask: 0 });
    let sequence = 0;
    const edge = (pad: number, value: 0 | 1) => native.inputEvent({ ...input, input: pad, value, sequence: ++sequence });
    const { until, render, faults } = runAudio(native, 8000);
    until(2, 3);
    edge(3, 1);
    render(256);
    assert.equal(native.compiledTake(0).frames, 0);
    edge(3, 0);
    until(3, 2, .1);
    edge(3, 1);
    edge(3, 0);
    assert(native.compiledTake(0).ready);
    assert.equal(native.compiledTake(1).ready, false);
    edge(2, 1);
    render(256);
    edge(2, 0);
    until(4, 2, .2);
    edge(2, 1);
    edge(2, 0);
    assert(native.compiledTake(1).ready);
    assert(native.compiledTake(0).frames > 1000 && native.compiledTake(1).frames > 1000);
    assert.equal(native.state().recording, null);
    assert.deepEqual(faults, []);
  } finally { native.dispose(); }
});

test('marked pitches transpose each clip on its press and preserve its captured duration', async () => {
  const pitchedSource = structuredClone(source);
  pitchedSource.values[4] = ['AF - Girls', '', '', '', '', "4(E3)'", "1(E4)'", "3(C4)'"];
  const song = await compiledFixture(pitchedSource);
  assert.deepEqual(song.samplePitches?.map(pitch => [pitch.source.a1, pitch.midi]), [['F5', 52], ['G5', 64], ['H5', 60]]);
  const rate = 8000, native = engine(encodeCompiledProgram(song), rate);
  const { edge } = physical(native, 1);
  const { faults, render, until } = runAudio(native, rate);
  const tone = (hz: number) => (frame: number) => .3 * Math.sin(2 * Math.PI * frame * hz / rate);
  const tap = () => { edge(1); edge(0); };
  const hear = (hz: number, take: number, capturedFrames: number) => {
    assert.equal(native.compiledTake(take).phase, 0, 'the accepted press launches the full word');
    const pcm = render(capturedFrames);
    let cycles = 0;
    for (let i = 200; i < pcm.length - 200; ++i) if (pcm[i - 1] <= 0 && pcm[i] > 0) cycles++;
    const actual = cycles * rate / (pcm.length - 400);
    assert(Math.abs(actual - hz) <= 8, `expected ${hz} Hz, heard ${actual} Hz`);
    assert.equal(native.compiledTake(take).phase, capturedFrames, 'pitch shifting preserves the take duration');
    assert(render(64).every(sample => sample === 0), 'the clip ends without looping');
  };
  try {
    native.setMicrophone(true);
    native.start({ runId: 'pitched-words', bpm: 120, countInBars: 0, startBar: 1, endBar: 6 });
    until(2, 4);
    tap();
    render(3600, tone(130.8128));
    tap();
    render(3600, tone(195.9977));
    tap();
    const first = native.compiledTake(0).frames, second = native.compiledTake(1).frames;
    assert.equal(first, 3600);
    assert.equal(second, 3600);
    native.setMicrophone(false);

    until(4, 4);
    tap();
    hear(164.8138, 0, first);
    tap();
    hear(329.6276, 1, second);
    until(5, 2);
    tap();
    hear(130.8128, 0, first);
    until(6, 3);
    tap();
    hear(261.6256, 0, first);
    native.stop();
    native.start({ runId: 'overlapping-pitched-words', bpm: 120, countInBars: 0, startBar: 4, endBar: 6 });
    until(4, 4);
    tap();
    render(400);
    assert.equal(native.state().compiledTakes?.[0].playback, 'playing');
    tap();
    render(1);
    assert.equal(native.state().compiledTakes?.[0].playback, 'playing', 'the outgoing word starts a short fade');
    render(Math.ceil(rate * .024) - 1);
    assert.equal(native.state().compiledTakes?.[0].playback, 'idle', 'the other pitched word has cleared the outgoing note');
    assert.equal(native.state().compiledTakes?.[1].playback, 'playing', 'the incoming note continues');
    assert.deepEqual(faults, []);
  } finally { native.dispose(); }
});
