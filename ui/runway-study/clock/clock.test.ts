import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { deskObserver, followDesk, type RunwayUpdate } from './desk.ts';
import { deliveryExpression, latestOnly, main, selectTarget } from './follow-desk.ts';

const chart = { spreadsheetId: '1HZ6FipBtjaqPWAisDmjFY-Vvn_UtUfaH2gsNsY41USg', sheetId: 103, leadInColumn: 2,
  bars: [{ column: 3 }, { column: 7 }] };
type FixtureState = {
  runId: string; seq: number; phase: string; bar: number | null; beat: number | null; bpm: number;
  chart?: typeof chart & { columns: number[] };
};
const state = (extra: Partial<FixtureState> = {}): FixtureState => ({ runId: 'instrument-root:1', seq: 1, phase: 'idle', bar: null, beat: null, bpm: 102, ...extra });
const ready = (current = state(), options = {}) => ({ serverEpoch: 'gateway', revision: '4', song: { chart },
  audio: { kind: 'ready', attempt: 'audio-1', performance: { hostEpoch: 'host', state: current } }, ...options });
const beat = (current = state(), options = {}, attempt = 'audio-1') =>
  ({ type: 'event', attempt, event: {
    v: 1, type: 'beat', runId: current.runId, seq: current.seq, state: current,
    frame: 123456, sampleRate: 48000, timing: { clockEpoch: 3, clockRevision: 4 }, ...options,
  } });
const snapshot = (current = state(), options = {}) => ({ type: 'native', serverEpoch: 'gateway', revision: '5', attempt: 'audio-1',
  performance: { hostEpoch: 'host', state: current }, ...options });

test('actual chart columns, literal count-in, one-based written counts and silence on stop', () => {
  const updates: RunwayUpdate[] = [];
  const receiver = deskObserver(value => updates.push(value));
  receiver.receive({ type: 'desk', view: ready() });
  receiver.receive(beat(state({ seq: 2, phase: 'count-in', beat: 1 })));
  receiver.receive(beat(state({ seq: 3, phase: 'playing', bar: 1, beat: 1 })));
  receiver.receive(beat(state({ seq: 4, phase: 'playing', bar: 2, beat: 6 })));
  receiver.receive(snapshot(state({ seq: 5, phase: 'ended', bar: 2, beat: 6 })));
  assert.deepEqual(updates, [
    { sheetId: 103, column: 2, beat: 0, bpm: 102, playing: true },
    { sheetId: 103, column: 3, beat: 0, bpm: 102, playing: true },
    { sheetId: 103, column: 7, beat: 5, bpm: 102, playing: true },
    { sheetId: 103, playing: false },
  ]);
});

test('duplicate, stale run, stale epoch, wrong attempt and stopped-run packets cannot pull the tape backward', () => {
  const updates: RunwayUpdate[] = [];
  const receiver = deskObserver(value => updates.push(value));
  const current = state({ seq: 4, phase: 'playing', bar: 1, beat: 2 });
  const next = state({ runId: 'instrument-root:2', seq: 2, phase: 'playing', bar: 1, beat: 1 });
  receiver.receive({ type: 'desk', view: ready() });
  receiver.receive(beat(current));
  receiver.receive(beat(current));
  receiver.receive(beat({ ...current, seq: 5 }, { timing: { clockEpoch: 2, clockRevision: 99 } }));
  receiver.receive(beat({ ...current, seq: 5 }, {}, 'retired-attempt'));
  receiver.receive(snapshot({ ...current, seq: 5 }, { serverEpoch: 'retired-gateway' }));
  receiver.receive(beat({ ...current, runId: 'other-native-host:9', seq: 8 }));
  receiver.receive(beat(next));
  receiver.receive(beat({ ...current, seq: 90 }));
  receiver.receive(snapshot({ ...next, seq: 3, phase: 'idle' }));
  receiver.receive(beat(next));
  assert.deepEqual(updates.map(({ beat, playing }) => [beat, playing]), [
    [1, true], [undefined, false], [0, true], [undefined, false],
  ]);
});

test('a snapshot positions the tape without scheduling it and the equal-sequence beat can supply its anchor', () => {
  const updates: RunwayUpdate[] = [];
  const receiver = deskObserver(value => updates.push(value));
  const current = state({ seq: 20, phase: 'playing', bar: 2, beat: 3 });
  receiver.receive({ type: 'desk', view: ready(current) });
  receiver.receive(beat(current));
  receiver.receive(snapshot({ ...current, seq: 21, beat: 4 }));
  assert.deepEqual(updates.map(({ column, beat, bpm }) => [column, beat, bpm]), [[7, 2, undefined], [7, 2, 102]]);
  assert.throws(() => receiver.receive({ type: 'gap' }), /gap/);
  assert.throws(() => receiver.receive({ type: 'desk', view: ready(current, { serverEpoch: 'new-gateway' }) }), /epoch changed/);
});

test('a different workbook and untrusted chart coordinates fail closed', () => {
  const receiver = deskObserver(() => assert.fail('unexpected clock output'));
  receiver.receive({ type: 'desk', view: ready() });
  const current = state({ seq: 2, bar: 1, beat: 1, phase: 'playing' });
  assert.throws(() => receiver.receive(beat({ ...current,
    chart: { ...chart, spreadsheetId: 'wrong-workbook', columns: [3, 7] },
  })), /does not reference/);
  assert.throws(() => receiver.receive(beat({ ...current, seq: 3, bar: 9 })), /no source column/);
});

test('authenticated real-shape SSE feed sends expected positions and freezes when disconnected', async () => {
  const controller = new AbortController();
  const updates: RunwayUpdate[] = [];
  const called: string[] = [];
  const token = 'fixture-token-only-for-desk';
  const origin = 'https://local-fixture.invalid';
  const latest = state({ phase: 'playing', bar: 2, beat: 1, seq: 5 });
  const sse = ': show-tools-heartbeat\n\n' + 'data: ' + JSON.stringify(beat(latest)) + '\n\n';
  const wire = new TextEncoder().encode(sse);
  const request = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    assert.equal(url.origin, origin);
    assert.equal(init?.method, 'GET');
    assert.equal(init?.redirect, 'error');
    assert.equal(headers.get('authorization'), `Bearer ${token}`);
    assert.equal(headers.get('origin'), origin);
    called.push(url.pathname);
    if (url.pathname === '/api/session')
      return Response.json({ sessionId: 'fixture-session', inputOwnerToken: 'unused-fixture-secret', view: ready() });
    assert.equal(url.pathname, '/api/events');
    assert.equal(headers.get('x-session-id'), 'fixture-session');
    return new Response(new ReadableStream({
      start(stream) { stream.enqueue(wire.subarray(0, 71)); stream.enqueue(wire.subarray(71)); stream.close(); },
    }), { headers: { 'content-type': 'text/event-stream' } });
  };
  await followDesk({ origins: [origin], token, request, signal: controller.signal, log() {}, emit(update) {
    updates.push(update);
    if (!update.playing) controller.abort();
  } });
  assert.deepEqual(called, ['/api/session', '/api/events']);
  assert.deepEqual(updates, [{ sheetId: 103, column: 7, beat: 0, bpm: 102, playing: true }, { sheetId: 103, playing: false }]);
  assert.doesNotMatch(deliveryExpression('file:///tmp/runway.html', updates[0]), /fixture-token|unused-fixture-secret/);
});

test('CDP selects only one exact local file page and the callback rechecks it before delivery', () => {
  const address = new URL('http://127.0.0.1:9222');
  const page = 'file:///tmp/runway.html';
  const target = { type: 'page', url: page, webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/AB123' };
  assert.equal(selectTarget(address, page, [{ ...target, url: 'https://example.com' }, target]).pathname, '/devtools/page/AB123');
  assert.throws(() => selectTarget(address, page, [target, target]), /exactly once/);
  assert.throws(() => selectTarget(address, page, [{ ...target, webSocketDebuggerUrl: target.webSocketDebuggerUrl.replace('9222', '9223') }]), /outside/);
  assert.throws(() => selectTarget(address, page, [{ ...target, webSocketDebuggerUrl: 'ws://example.com/devtools/page/AB123' }]), /outside/);
  const window = { runwayUpdate: (value: RunwayUpdate) => value.sheetId === 103 && value.beat === 4 };
  const expression = deliveryExpression(page, { sheetId: 103, column: 7, playing: true, beat: 4 });
  assert.equal(runInNewContext(expression, { location: { href: page }, window }), 'accepted');
  assert.equal(runInNewContext(expression, { location: { href: 'https://example.com' },
    window: { runwayUpdate() { assert.fail('called a different page'); } } }), 'unavailable');
});

test('a slow renderer keeps the newest pending position and propagates delivery failures', async () => {
  const columns: number[] = [];
  const errors: unknown[] = [];
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const queue = latestOnly(async update => {
    columns.push(update.column!);
    if (columns.length === 1) await held;
    if (update.column === 6) throw new Error('tab closed');
  }, error => errors.push(error));
  const send = (column: number) => queue.update({ sheetId: 103, playing: true, column });
  send(3);
  await Promise.resolve();
  send(4);
  send(5);
  release();
  await queue.drain();
  send(6);
  await queue.drain();
  assert.deepEqual(columns, [3, 5, 6]);
  assert.deepEqual(errors.map(String), ['Error: tab closed']);
});

test('standalone launcher connects a fake Desk SSE to the exact tab through CDP', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'runway-clock-test-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const pagePath = join(temp, 'show runway.html');
  const tokenPath = join(temp, 'test-token');
  const token = 'only-to-fake-desk-this-is-an-offline-token';
  const origin = 'https://runway-flow-fixture.invalid';
  await writeFile(pagePath, '<html>Runway</html>');
  await writeFile(tokenPath, token, { mode: 0o600 });
  const actualPage = pathToFileURL(await realpath(pagePath)).href;
  const exactSocket = 'ws://127.0.0.1:9222/devtools/page/F0';
  const seen: RunwayUpdate[] = [];
  const session = { sessionId: 'fixture-session', view: ready() };
  let eventStream!: ReadableStreamDefaultController;
  const stream = new ReadableStream({ start(controller) { eventStream = controller; } });
  const line = (entry: unknown) => new TextEncoder().encode(`data: ${JSON.stringify(entry)}\n\n`);
  eventStream.enqueue(line(beat(state({ phase: 'playing', bar: 2, beat: 2, seq: 3 }))));
  class LocalCDP extends EventTarget {
    static OPEN = 1;
    readyState = 0;
    constructor(url: URL) {
      super();
      assert.equal(url.href, exactSocket);
      queueMicrotask(() => { this.readyState = 1; this.dispatchEvent(new Event('open')); });
    }
    send(data: string) {
      const request = JSON.parse(data);
      assert.equal(request.method, 'Runtime.evaluate');
      assert.doesNotMatch(data, new RegExp(token));
      const value = runInNewContext(request.params.expression, {
        location: { href: actualPage },
        window: { runwayUpdate(update: RunwayUpdate) {
          seen.push(JSON.parse(JSON.stringify(update)));
          if (update.playing) eventStream.enqueue(line(snapshot(state({ seq: 4, phase: 'ended' }))));
          else queueMicrotask(() => process.emit('SIGINT'));
          return true;
        } },
      });
      const reply = { id: request.id, result: { result: { value } } };
      queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(reply) })));
    }
    close() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
  }
  const original = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket')!;
  Object.defineProperty(globalThis, 'WebSocket', { configurable: true, value: LocalCDP });
  t.after(() => Object.defineProperty(globalThis, 'WebSocket', original));
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.origin === 'http://127.0.0.1:9222') {
      assert.equal(url.pathname, '/json/list');
      assert.equal(new Headers(init?.headers).get('authorization'), null);
      return Response.json([{ type: 'page', url: actualPage, webSocketDebuggerUrl: exactSocket }]);
    }
    assert.equal(url.origin, origin);
    assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${token}`);
    if (url.pathname === '/api/session') return Response.json(session);
    assert.equal(url.pathname, '/api/events');
    return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
  });
  const exit = await main([pagePath], { SHOW_TOOLS_DESK_ORIGIN: origin, SHOW_TOOLS_DESK_TOKEN_FILE: tokenPath });
  assert.equal(exit, 0);
  assert.deepEqual(seen, [{ sheetId: 103, column: 7, beat: 1, bpm: 102, playing: true }, { sheetId: 103, playing: false }]);
});
