import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { sourceForVM } from '../../../scripts/source-for-vm.js';
import { enablePhoneMotion, TAMBOURINE_DEFAULTS, type MotionReading, type MotionSurface } from '../phone-motion.js';
import { calibratePhoneShake, readPhoneShakeCalibration, savePhoneShakeCalibration, type PhoneShakeCalibration } from '../phone-calibration.js';
import { normalizeTambourineTuning } from '../tambourine-tuning.js';
import { chartBarLabel } from '../../../lib/performance/chart-position.js';
import type { PracticeEvent } from '../../../lib/performance/model.js';
import { chartMotionInstrument } from '../chart-motion-instrument.js';
import { initialVoiceEffects, backupVocalProfiles } from '../../../lib/performance/vocal-effects.js';
import tribulations from '../../../songs/tribulations.js';
import christmas from '../../../songs/christmas.js';

const createTambourineTrace = () => ({ root: new Node(), start() {}, note() {}, record() {} });

class Node {
  children: Node[] = []; textContent = ''; value = ''; disabled = false; type = ''; className = ''; id = ''; title = ''; hidden = false;
  dataset: Record<string, string> = {}; events = new Map<string, () => void>();
  setAttribute(name: string, value: string) { this.attributes.set(name, value); }
  attributes = new Map<string, string>();
  append(...nodes: Node[]) { this.children.push(...nodes); }
  replaceChildren(...nodes: Node[]) { this.children = nodes; }
  addEventListener(type: string, listener: () => void) { this.events.set(type, listener); }
  querySelector() { return null; }
  remove() {}
}

const createWristAccent = () => ({ root: new Node(), accentThreshold: () => .8, setAuditionActive() {}, observeAccent() {} });
const still = Array.from({ length: 8 }, () => [0, 0] as const);
const accent = [[0, 0], [140, 5], [850, 1], [1250, 25], [1450, 50], [950, 35], [-65, -48]] as const;
const light = [[90, 12], [170, 14], [335, 12], [475, 8], [310, -12], [-70, -34]] as const;
const lift = [[-490, 3], [-440, 2], [-250, 2], [-80, 2], [95, 3]] as const;

function sendWrist(read: (reading: MotionReading) => void, start: number, frames: readonly (readonly [number, number])[]) {
  frames.forEach(([rate, down], index) => read({
    time: start + index * 17, x: 0, y: 0, z: -down, gravity: false,
    rotation: { x: 0, y: 0, z: rate },
    accelerationIncludingGravity: { x: 0, y: 0, z: 9.81 - down },
  }));
  return start + frames.length * 17;
}

test('actual shake UI enables input without audio startup and sends scoped typed external hits to the existing session', async () => {
  const source = await sourceForVM(new URL('../desk.ts', import.meta.url));
  let listener: ((reading: MotionReading) => void) | undefined, pending = Promise.resolve(); let group: Node | undefined, removed = 0;
  const surface: MotionSurface = { secure: true, available: true, async permission() { return 'granted'; },
    listen(receive) { listener = receive; return () => { removed++; listener = undefined; }; }, hide() { return () => {}; } };
  const commands: unknown[] = [], errors: unknown[] = [];
  const context = { chartMotionInstrument, createWristAccent, readPhoneShakeCalibration, TAMBOURINE_DEFAULTS, createTambourineTrace, readTambourineSettings: () => ({ tuning: TAMBOURINE_DEFAULTS, savedTuning: false, mode: 'all' }), song: tribulations, chartBarLabel, songGeneration: 1, switching: false, starting: false, remote: false, audio: undefined,
    phoneMotionAbort: undefined, armPhoneMotionOnStart: undefined, phoneAuditionTransition: Promise.resolve(), crypto: { randomUUID: () => 'motion-fixture' }, AbortController, DOMException,
    document: { getElementById: () => null, createElement: () => new Node() },
    elements: { 'live-voices': { insertAdjacentElement(_position: string, element: Node) { group = element; } } },
    enablePhoneMotion: (options: Parameters<typeof enablePhoneMotion>[0]) => enablePhoneMotion({ ...options, surface }),
    isRunning: () => true, showError: (error: unknown) => errors.push(error),
    act(action: () => Promise<void>) { pending = action(); return pending; },
    ensureAudio() { assert.fail('Enabling motion cannot start an engine'); },
  };
  vm.createContext(context);
  vm.runInContext(source.slice(source.indexOf('function mountPhoneMotion()'), source.indexOf('function browserModeBusy()')), context);
  vm.runInContext('mountPhoneMotion()', context);
  assert(group); const button = group.children[0]; assert(button.textContent.includes('Tambourine'));
  assert.equal(group.children[1]?.textContent, 'Audition Tambourine');
  assert.equal(group.children.at(-1)?.textContent, 'Chart shake plays throughout the song');
  const picker = group.children.find(child => child.textContent === 'Audition sound')?.children[0];
  assert.deepEqual(picker?.children.map(option => option.textContent), ['Tambourine', 'Glockenspiel', 'Sleigh bells']);
  assert.equal(group.children.length, 6, 'the three sounds share one audition and accent control');
  button.events.get('click')?.(); await pending;
  assert(button.textContent.startsWith('Disable shake')); assert.equal(context.audio, undefined);
  vm.runInContext('audio = { control: (control, options) => { captured.push({ control, options }); return Promise.resolve(); } }', Object.assign(context, { captured: commands }));
  assert(listener);
  sendWrist(listener, 100, [...still, ...accent]);
  assert.equal(commands.length, 1); assert.equal(JSON.stringify(commands[0]), JSON.stringify({ control: { id: 'external', slot: 1 }, options: { commandId: 'phone-motion/motion-fixture/1' } }));
  context.songGeneration++;
  listener?.({ x: 0, y: 0, z: 0, time: 250, gravity: false });
  listener?.({ x: 12, y: 0, z: 0, time: 400, gravity: false });
  assert.equal(commands.length, 1); assert.equal(removed, 1); assert.equal(errors.length, 0);
});

for (const song of [christmas, tribulations]) {
  test(`phone Start requests ${song.id} motion before count-in and routes the first shake`, async () => {
    const source = await sourceForVM(new URL('../desk.ts', import.meta.url));
    const events: string[] = [];
    let grant: (result: string) => void = () => assert.fail('Start did not request motion');
    let listener: ((reading: MotionReading) => void) | undefined;
    let readingTuning: (() => unknown) | undefined;
    let readAccent: (() => number) | undefined;
    let hide: (() => void) | undefined;
    let resume = Promise.resolve();
    const recovery = new Node();
    const stored = new Map<string, string>();
    const storage = { getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => { stored.set(key, value); } };
    const readListener = () => listener;
    const bells = song.id === 'christmas';
    const playingStrokes = bells ? [...still, [600, 24] as const, ...still, [530, 28] as const]
      : [...still, ...accent, ...lift, ...light, ...lift];
    const expectedHits = bells ? ['external/2', 'external/2'] : ['external/1', 'external/2', 'external/0', 'external/2'];
    const savedTuning = { ...TAMBOURINE_DEFAULTS, shake: 11, hitsEnabled: true };
    const surface: MotionSurface = { secure: true, available: true,
      permission() { events.push('permission'); return new Promise(resolve => { grant = resolve; }); },
      listen(receive) { listener = receive; return () => { listener = undefined; }; },
      hide(receive) { hide = receive; return () => { hide = undefined; }; } };
    let currentRun = 'before-permission';
    const audio = {
      snapshot: () => ({ runId: currentRun }),
      async start(_options: unknown, expectedRunId: string) { assert(listener); assert.equal(expectedRunId, 'before-permission'); events.push('count-in'); context.running = true; },
      async control({ id, slot }: { id: string; slot: number }) { events.push(`${id}/${slot}`); },
    };
    const context = {
      song, chart: song.chart, remote: true, audio, remoteDesk: { performance: () => audio },
      songChanging: () => false, voiceCatalog: { busy: false }, effectsApplying: false,
      auditionTimer: undefined, outputCapture: 'idle', transportGeneration: 0, songGeneration: 1,
      switching: false, starting: false, running: false, state: {}, render() {},
      isRunning: () => context.running, acceptsRouteInput: () => true,
      chartBarOrdinal: () => 10, playableBars: () => 200,
      phoneMotionAbort: undefined, phoneMotionStartAbort: undefined, armPhoneMotionOnStart: undefined,
      chartMotionInstrument, chartBarLabel, createWristAccent, createTambourineTrace, calibratePhoneShake, TAMBOURINE_DEFAULTS,
      readPhoneShakeCalibration: (instrument: string) => readPhoneShakeCalibration(instrument, savedTuning, storage),
      savePhoneShakeCalibration: (instrument: string, calibration: PhoneShakeCalibration) => savePhoneShakeCalibration(instrument, calibration, storage),
      readTambourineSettings: () => ({ tuning: savedTuning, savedTuning: true, mode: 'all' }),
      transport: { before() {} },
      window: { matchMedia: () => ({ matches: true }) },
      document: { getElementById: (id: string) => id === 'phone-motion-recovery' ? recovery : null, createElement: () => new Node() },
      crypto: { randomUUID: () => 'motion-fixture' }, AbortController, DOMException,
      act(action: () => Promise<void>) { resume = action(); return resume; },
      elements: { bpm: { value: '120' }, 'start-section': { value: '1' }, 'end-bar': { value: '10' },
        'count-in': { value: '1' }, loop: { checked: false }, 'live-voices': { insertAdjacentElement() {} } },
      enablePhoneMotion: (options: Parameters<typeof enablePhoneMotion>[0]) => {
        readingTuning = options.tambourineTuning;
        readAccent = options.wristAccentThreshold;
        return enablePhoneMotion({ ...options, surface });
      },
    };
    vm.createContext(context);
    vm.runInContext(source.slice(source.indexOf('async function startPractice()'), source.indexOf('async function stopPerformance(')), context);
    vm.runInContext(source.slice(source.indexOf('function mountPhoneMotion()'), source.indexOf('function browserModeBusy()')), context);
    vm.runInContext('mountPhoneMotion()', context);
    const denied = vm.runInContext('startPractice()', context);
    assert.deepEqual(events, ['permission']);
    grant('denied');
    await assert.rejects(denied, /permission was not granted/);
    assert.equal(listener, undefined);
    const started = vm.runInContext('startPractice()', context);
    assert.deepEqual(events, ['permission', 'permission']);
    currentRun = 'changed-while-calibrating';
    grant('granted');
    await new Promise(resolve => setImmediate(resolve));
    const shake = readListener();
    assert(shake);
    let next = sendWrist(shake, 0, bells ? [...still, ...still, [620, 20] as const] : [...still, ...light, ...lift, ...accent]);
    assert.deepEqual(events, ['permission', 'permission'], 'the calibration stroke never sounds or starts the count-in');
    next = sendWrist(shake, next, bells ? [...still, ...still] : [...lift, ...still, ...still]);
    await started;
    assert.deepEqual(events, ['permission', 'permission', 'count-in']);
    assert.equal(readingTuning?.(), savedTuning, 'the fallback keeps the saved audition settings after calibration');
    next = sendWrist(shake, next, playingStrokes);
    assert.deepEqual(events.slice(3), expectedHits);
    const fittedAccent = readAccent?.();
    if (bells) assert.equal(fittedAccent, undefined);
    else {
      assert.notEqual(fittedAccent, undefined);
      assert.notEqual(fittedAccent, .8, 'the performed calibration differs from the audition fallback');
    }
    const [resumeButton] = recovery.children;
    assert.equal(resumeButton.textContent, 'Resume shake');

    const interrupt = hide;
    assert(interrupt);
    interrupt();
    assert.equal(readListener(), undefined);
    for (const scenario of ['after backgrounding', 'with a stale listener']) {
      const retired = readListener() ?? shake;
      resumeButton.events.get('click')?.();
      assert.equal(resumeButton.disabled, true);
      assert.equal(readListener(), undefined, scenario);
      assert.equal(events.at(-1), 'permission', 'motion permission is requested in the click');
      grant('granted');
      await resume;
      assert.equal(resumeButton.disabled, false);
      assert.equal(events.at(-1), 'permission', 'resuming requires no calibration stroke or count-in');
      assert.equal(readAccent?.(), fittedAccent);
      assert.equal(readingTuning?.(), savedTuning);
      const fresh = readListener();
      assert(fresh);
      assert.notEqual(fresh, retired);
      const from = events.length;
      next = sendWrist(retired, next, [...still, ...accent]);
      assert.equal(events.length, from);
      next = sendWrist(fresh, next, playingStrokes);
      assert.deepEqual(events.slice(from), expectedHits);
    }
    vm.runInContext('mountPhoneMotion()', context);
    assert.equal(readListener(), undefined, 'remount discards the previous listener and its in-memory calibration');
    const [freshButton] = recovery.children;
    assert.notEqual(freshButton, resumeButton);
    freshButton.events.get('click')?.();
    grant('granted');
    await resume;
    assert.equal(readAccent?.(), fittedAccent, 'a fresh mount restores the fitted accent from browser storage');
    assert.deepEqual(readingTuning?.(), savedTuning);
    const restored = readListener();
    assert(restored);
    const from = events.length;
    sendWrist(restored, next, playingStrokes);
    assert.deepEqual(events.slice(from), expectedHits);
    assert.equal(events.filter(event => event === 'count-in').length, 1);
    vm.runInContext('phoneMotionAbort.abort()', context);
    assert.equal(listener, undefined);
  });
}

for (const { remote, running } of [{ remote: false, running: false }, { remote: false, running: true }, { remote: true, running: true }]) {
  test(`Tambourine audition routes to ${remote ? 'Hardware' : 'Browser'} audio when ${running ? 'playing' : 'stopped'}`, async () => {
    const source = await sourceForVM(new URL('../desk.ts', import.meta.url));
    const commands: (number | [number, number])[] = [], errors: unknown[] = [];
    let listener: ((reading: MotionReading) => void) | undefined;
    let hide: (() => void) | undefined;
    let group: Node | undefined;
    let grant: (permission: string) => void = () => assert.fail('permission request not started');
    let pending = Promise.resolve();
    const surface: MotionSurface = {
      secure: true, available: true,
      permission: () => new Promise(resolve => { grant = resolve; }),
      listen(receive) { listener = receive; return () => { listener = undefined; }; },
      hide(receive) { hide = receive; return () => { hide = undefined; }; },
    };
    let holdArm: Promise<void> | undefined;
    let holdStroke: Promise<void> | undefined;
    const clicks: { event: PracticeEvent; outputTime?: number }[] = [];
    let eventListener: ((event: PracticeEvent, outputTime?: number) => void) | undefined;
    const audio = {
      onEvent(receive: typeof eventListener) { eventListener = receive; return () => { eventListener = undefined; }; },
      async auditionTambourine(velocity: number, slot?: number) {
        commands.push(slot === undefined ? velocity : [velocity, slot]);
        if (velocity === 0) await holdArm;
        if (slot !== undefined) await holdStroke;
      },
      control() { assert.fail('Audition cannot issue a chart hit'); },
    };
    const context = {
      chartMotionInstrument, createWristAccent, TAMBOURINE_DEFAULTS,
      createTambourineTrace: () => ({ ...createTambourineTrace(),
        recordClick(event: PracticeEvent, outputTime?: number) { clicks.push({ event, outputTime }); } }),
      readTambourineSettings: () => ({ tuning: TAMBOURINE_DEFAULTS, savedTuning: false, mode: 'all' }),
      song: tribulations, chartBarLabel, songGeneration: 1, switching: false, starting: false, remote, audio: remote || running ? audio : undefined,
      phoneMotionAbort: undefined, armPhoneMotionOnStart: undefined, phoneAuditionTransition: Promise.resolve(), crypto: { randomUUID: () => 'motion-fixture' }, AbortController, DOMException,
      document: { getElementById: () => null, createElement: () => new Node() },
      elements: { 'live-voices': { insertAdjacentElement(_position: string, element: Node) { group = element; } } },
      enablePhoneMotion: (options: Parameters<typeof enablePhoneMotion>[0]) => {
        assert.equal(options.sensor, 'tambourine');
        return enablePhoneMotion({ ...options, surface });
      },
      isRunning: () => running, showError: (error: unknown) => errors.push(error),
      act(action: () => Promise<void>) { pending = action(); return pending; },
      ensureAudio(_effects: undefined, unlock: boolean) {
        assert.equal(unlock, !remote);
        context.audio = audio;
        return Promise.resolve(audio);
      },
    };
    vm.createContext(context);
    vm.runInContext(source.slice(source.indexOf('function mountPhoneMotion()'), source.indexOf('function browserModeBusy()')), context);
    vm.runInContext('mountPhoneMotion()', context);
    assert(group);
    const button = group.children[1];
    button.events.get('click')?.();
    assert.equal(context.audio, audio, 'browser playback unlock starts in the click');
    assert.deepEqual(commands, []);
    assert.equal(button.textContent, 'Opening Tambourine audition…');
    grant('granted');
    await pending;
    assert.deepEqual(commands, [0]);
    assert.equal(button.textContent, 'End Tambourine audition');
    const beat = { type: 'beat' } as PracticeEvent;
    const outputTime = remote ? undefined : 1234;
    assert(eventListener);
    eventListener(beat, outputTime);
    assert.deepEqual(clicks, [{ event: beat, outputTime }]);
    let releaseStroke: () => void = () => assert.fail('stroke delay not installed');
    holdStroke = new Promise(resolve => { releaseStroke = resolve; });
    assert(listener);
    const next = sendWrist(listener, 100, [...still, ...accent]);
    await new Promise(resolve => setImmediate(resolve));
    sendWrist(listener, next, [...lift, ...light]);
    assert.deepEqual(commands, [0, [127, 1]], 'the next shake waits for the command in flight');
    holdStroke = undefined;
    releaseStroke();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(commands, [0, [127, 1], [127, 2], [127, 0]], 'the paired return and following hit queue in sensor order');
    hide?.();
    await context.phoneAuditionTransition;
    assert.deepEqual(commands, [0, [127, 1], [127, 2], [127, 0], -1]);
    assert.equal(listener, undefined);
    assert.equal(eventListener, undefined);
    assert.equal(button.textContent, 'Audition Tambourine');

    let acknowledge: () => void = () => assert.fail('arm delay not installed');
    holdArm = new Promise(resolve => { acknowledge = resolve; });
    button.events.get('click')?.();
    grant('granted');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(commands, [0, [127, 1], [127, 2], [127, 0], -1, 0]);
    hide?.();
    button.events.get('click')?.();
    grant('granted');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(commands, [0, [127, 1], [127, 2], [127, 0], -1, 0], 'new arm waits for old cleanup');
    holdArm = undefined;
    acknowledge();
    await pending;
    assert.deepEqual(commands, [0, [127, 1], [127, 2], [127, 0], -1, 0, -1, 0]);
    button.events.get('click')?.();
    await context.phoneAuditionTransition;
    assert.deepEqual(commands, [0, [127, 1], [127, 2], [127, 0], -1, 0, -1, 0, -1]);
    assert.deepEqual(errors, []);

    if (remote) {
      const picker = group.children.find(child => child.textContent === 'Audition sound')?.children[0];
      assert(picker);
      const select = (id: string) => { picker.value = id; picker.events.get('change')?.(); };
      select('glockenspiel');
      assert.equal(button.textContent, 'Audition Glockenspiel');
      button.events.get('click')?.();
      grant('granted');
      await pending;
      assert(listener);
      let time = sendWrist(listener, 1000, [...still, ...accent, ...lift]);
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(commands.slice(-2), [0, [127, 32]], 'Glockenspiel plays the hit and leaves the lift silent');
      select('sleigh-bells');
      assert.equal(button.textContent, 'End Sleigh bells audition');
      time = sendWrist(listener, time, [...light, ...lift]);
      sendWrist(listener, time, [...accent, ...lift]);
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(commands.slice(-4), [[127, 33], [127, 35], [127, 34], [127, 35]]);
      hide?.();
      await context.phoneAuditionTransition;
    }
  });
}

test('actual source rows display Spit as its independent prepared voice rather than Backup Vocals', async () => {
  const source = await sourceForVM(new URL('../desk.ts', import.meta.url));
  const live = new Node(), mounted: { id: string; profile: number; name: string }[] = [];
  const pads = new Map(['L1', 'L2', 'R1', 'R2'].map(id => [id, { button: new Node(), shell: new Node() }]));
  const context = { initialVoiceEffects, backupVocalProfiles, song: tribulations, pads, remote: false,
    HTMLElement: Node, HTMLDetailsElement: Node, HTMLDivElement: Node,
    voiceEffects: { reset() {}, mount(part: { id: string; profile: number; name: string }) { mounted.push(part); } },
    liveVoiceStates: new Map(), voiceAvatars: new Map(), rotationControls: [], auditionButtons: [],
    voiceCatalog: { openProfile() {} }, requiredElement: () => new Node(), document: { createElement: () => new Node() },
    elements: { 'live-voices': live }, mountPhoneMotion() {} };
  vm.createContext(context);
  vm.runInContext(source.slice(source.indexOf('function mountVoiceRows()'), source.indexOf('function mountPhoneMotion()')), context);
  vm.runInContext('mountVoiceRows()', context);
  const spit = mounted.find(part => part.profile === 5); assert.equal(spit?.id, 'spit'); assert.equal(spit?.name, 'Spit Synth');
  const row = live.children.find(node => node.dataset.voice === 'spit'); assert(row);
  assert.equal(row.children[0].title, 'Prepared sampled voice'); assert.equal(context.rotationControls.length, 0);
});

test('saved phone calibration preserves fractional thresholds and stays scoped to the instrument', () => {
  const entries = new Map<string, string>();
  const storage = { getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => { entries.set(key, value); } };
  const fitted: PhoneShakeCalibration = { tuning: { ...TAMBOURINE_DEFAULTS, shake: 5.862, hardShake: 13.126 },
    direction: [0, 0, 1], wristAccent: 1.41 };
  savePhoneShakeCalibration('tambourine', fitted, storage);
  assert.deepEqual(readPhoneShakeCalibration('tambourine', TAMBOURINE_DEFAULTS, storage), fitted);
  assert.equal(readPhoneShakeCalibration('sleigh-bells', TAMBOURINE_DEFAULTS, storage), undefined);
  const [key] = entries.keys();
  entries.set(key, '{"shake":5,"hardShake":9,"direction":[0,0,0]}');
  assert.equal(readPhoneShakeCalibration('tambourine', TAMBOURINE_DEFAULTS, storage), undefined);
  assert.equal(readPhoneShakeCalibration('tambourine', TAMBOURINE_DEFAULTS, {
    getItem() { throw new Error('Storage denied'); },
  }), undefined);
});

test('saved tambourine settings recover from damaged data and keep the shake layers ordered', () => {
  assert.equal(normalizeTambourineTuning({ shake: 14.2, hardShake: 8 }).hardShake, 15);
  assert.equal(normalizeTambourineTuning({ angularBrake: Infinity }).angularBrake, 1000);
  assert.equal(normalizeTambourineTuning({ hitsEnabled: false, minimumIntervalMs: '20' }).minimumIntervalMs, 0);
  assert.equal(normalizeTambourineTuning({ hardHitSpeed: 6 }).hardHitSpeed, 1.5);
  const older = normalizeTambourineTuning({ hardShake: 17, minimumIntervalMs: 85 });
  assert.equal(older.hardShake, 17);
  assert.equal(older.minimumIntervalMs, 0);
  assert.equal(older.hitsEnabled, false);
  const optedIn = normalizeTambourineTuning({ hitsEnabled: true, minimumIntervalMs: 85 });
  assert.equal(optedIn.minimumIntervalMs, 85);
  assert.equal(optedIn.hitsEnabled, true);
});

test('the approved wrist accent is restored on a fresh mount', async () => {
  const source = await sourceForVM(new URL('../wrist-accent.ts', import.meta.url));
  const stored = new Map<string, string>();
  const context = vm.createContext({
    document: { createElement: () => new Node() },
    localStorage: { getItem: (key: string) => stored.get(key), setItem: (key: string, value: string) => stored.set(key, value) },
    setTimeout, clearTimeout,
  });
  vm.runInContext(source.replaceAll('export function ', 'function ').replaceAll('export const ', 'const '), context);
  const calibration = vm.runInContext('createWristAccent()', context);
  assert.equal(calibration.accentThreshold(), .8);
  calibration.setAuditionActive(true);
  calibration.root.children[0].events.get('click')();
  calibration.observeAccent({ decision: 'hit', downstrokeStrength: 1.25 });
  const remounted = vm.runInContext('createWristAccent()', context);
  assert(Math.abs(calibration.accentThreshold() - .9) < 1e-9);
  assert.equal(remounted.accentThreshold(), calibration.accentThreshold());
  let opens = 0;
  const direct = vm.runInContext('createWristAccent(open)', Object.assign(context, { open: async () => { opens++; return true; } }));
  assert.equal(direct.root.hidden, false);
  await direct.root.children[0].events.get('click')();
  assert.equal(opens, 1);
  direct.observeAccent({ decision: 'hit', downstrokeStrength: 1.5 });
  assert.equal(direct.accentThreshold(), 1.08);
});
