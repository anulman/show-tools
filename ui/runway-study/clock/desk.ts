import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const MESSAGE_LIMIT = 8 * 1024 * 1024;
const TOKEN_LIMIT = 4096;
const IDLE_MS = 5000;
// The operator named the copied workbook; production packages reference the canonical workbook.
const WORKBOOKS = new Set([
  '1Nrqmoirz7jMAtfdLD5oTrLeB272Qpik4ZlkyTarBTdo',
  '1HZ6FipBtjaqPWAisDmjFY-Vvn_UtUfaH2gsNsY41USg',
]);

export interface RunwayUpdate {
  sheetId: number;
  column?: number;
  beat?: number;
  bpm?: number;
  playing: boolean;
}

type RecordValue = Record<string, unknown>;
function record(value: unknown): RecordValue {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid Desk event payload');
  return value as RecordValue;
}
function id(value: unknown) {
  if (typeof value !== 'string' || !value.length || value.length > 256) throw new Error('Invalid Desk identity');
  return value;
}
function revision(value: unknown) {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]{0,19})$/.test(value)) throw new Error('Invalid Desk revision');
  return BigInt(value);
}
function integer(value: unknown, minimum = 0, maximum = Number.MAX_SAFE_INTEGER) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum || value > maximum)
    throw new Error('Invalid Desk coordinate');
  return value;
}
function run(value: unknown) {
  const parts = /^(.+):((?:0|[1-9][0-9]{0,19}))$/.exec(id(value));
  if (!parts) throw new Error('Invalid native run identity');
  return { epoch: parts[1], number: BigInt(parts[2]) };
}

function chartFrom(value: unknown, publication: 'song' | 'event') {
  const chart = record(value);
  const spreadsheetId = id(chart.spreadsheetId);
  const sheetId = integer(chart.sheetId);
  const entries = publication === 'song' ? chart.bars : chart.columns;
  if (!Array.isArray(entries) || !entries.length || entries.length > 4096) throw new Error('Invalid Desk sheet columns');
  const columns = entries.map(value => integer(publication === 'song' ? record(value).column : value, 1, 18278));
  return { spreadsheetId, sheetId, columns, leadInColumn: integer(chart.leadInColumn, 1, 18278) };
}

function viewFrom(value: unknown) {
  const view = record(value);
  const audio = record(view.audio);
  const kind = audio.kind;
  if (kind !== 'ready' && kind !== 'off' && kind !== 'starting' && kind !== 'stopping' && kind !== 'fault')
    throw new Error('Invalid Desk audio lifecycle');
  return {
    epoch: id(view.serverEpoch),
    revision: revision(view.revision),
    chart: chartFrom(record(view.song).chart, 'song'),
    ready: kind === 'ready' ? { attempt: id(audio.attempt), performance: record(audio.performance) } : undefined,
  };
}

export function deskObserver(emit: (update: RunwayUpdate) => void) {
  let view: ReturnType<typeof viewFrom> | undefined;
  let last: RunwayUpdate | undefined;
  let host: string | undefined;
  let cursor: { run: ReturnType<typeof run>; seq: number; anchored: boolean; timing?: ClockTiming } | undefined;
  function reset() {
    if (last?.playing) emit({ sheetId: last.sheetId, playing: false });
    last = undefined;
  }
  type ClockTiming = { epoch: number; revision: number };
  function observe(state: RecordValue, anchor: boolean, timing?: ClockTiming) {
    if (!view?.ready) return;
    const currentRun = run(state.runId);
    const seq = integer(state.seq);
    if (cursor) {
      if (cursor.run.epoch !== currentRun.epoch || cursor.run.number > currentRun.number) return;
      if (cursor.run.number === currentRun.number &&
          (cursor.seq > seq || (cursor.seq === seq && (cursor.anchored || !anchor)))) return;
      if (cursor.run.number !== currentRun.number) reset();
      else if (cursor.timing && timing) {
        if (timing.epoch < cursor.timing.epoch ||
            (timing.epoch === cursor.timing.epoch && timing.revision < cursor.timing.revision)) return;
      }
      if (cursor.run.number === currentRun.number) timing ??= cursor.timing;
    }
    cursor = { run: currentRun, seq, anchored: anchor, timing };
    if (state.phase === 'idle' || state.phase === 'ended') { reset(); return; }
    if (state.phase !== 'count-in' && state.phase !== 'playing') throw new Error('Invalid Desk transport phase');
    const chart = state.chart === undefined ? view.chart : chartFrom(state.chart, 'event');
    if (!WORKBOOKS.has(chart.spreadsheetId)) throw new Error('The Desk song does not reference the Show Desk workbook or its requested copy');
    const column = state.phase === 'count-in' ? chart.leadInColumn : state.bar === null ? undefined : chart.columns[integer(state.bar, 1) - 1];
    if (column === undefined) {
      if (state.bar !== null) throw new Error('The Desk bar has no source column');
      return;
    }
    if (!anchor && last?.sheetId === chart.sheetId && last.column === column) return;
    const beat = state.beat === null ? undefined : integer(state.beat, 1) - 1;
    const bpm = anchor && beat !== undefined && typeof state.bpm === 'number' && Number.isFinite(state.bpm) && state.bpm > 0
      ? state.bpm : undefined;
    last = { sheetId: chart.sheetId, column, beat, bpm, playing: true };
    emit(last);
  }
  return {
    reset,
    receive(input: unknown) {
      const publication = record(input);
      if (publication.type === 'gap') throw new Error('The Desk reported a gap in the event stream');
      if (publication.type === 'desk') {
        const next = viewFrom(publication.view);
        if (view && next.epoch !== view.epoch) throw new Error('The Desk server epoch changed');
        if (view && next.revision < view.revision) return;
        const nextHost = next.ready ? id(next.ready.performance.hostEpoch) : undefined;
        if (!view || view.ready?.attempt !== next.ready?.attempt || nextHost !== host) { reset(); cursor = undefined; }
        view = next;
        host = nextHost;
        if (next.ready) observe(record(next.ready.performance.state), false);
        return;
      }
      if (publication.type === 'native') {
        if (!view?.ready || publication.serverEpoch !== view.epoch || publication.attempt !== view.ready.attempt) return;
        const performance = record(publication.performance);
        if (performance.hostEpoch !== host || revision(publication.revision) < view.revision) return;
        observe(record(performance.state), false);
        return;
      }
      if (publication.type === 'event') {
        if (!view?.ready || publication.attempt !== view.ready.attempt) return;
        const event = record(publication.event);
        const state = record(event.state);
        if (event.v !== 1 || event.runId !== state.runId || event.seq !== state.seq)
          throw new Error('The native event and its state disagree');
        const beatAnchor = event.type === 'beat' && typeof event.frame === 'number' && Number.isFinite(event.frame)
          && event.frame >= 0 && typeof event.sampleRate === 'number' && Number.isFinite(event.sampleRate) && event.sampleRate > 0;
        const forecast = beatAnchor && event.timing !== undefined ? record(event.timing) : undefined;
        const timing = forecast ? { epoch: integer(forecast.clockEpoch), revision: integer(forecast.clockRevision) } : undefined;
        if (event.type === 'beat' || event.type === 'state' || state.phase === 'idle' || state.phase === 'ended')
          observe(state, beatAnchor, timing);
        return;
      }
      throw new Error('Unknown Desk publication');
    },
  };
}

export async function readToken(env: NodeJS.ProcessEnv) {
  const path = env.SHOW_TOOLS_DESK_TOKEN_FILE ?? join(homedir(), '.config', 'show-tools', 'desk-token');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => {
    throw new Error('Cannot open the Desk token file. Set SHOW_TOOLS_DESK_TOKEN_FILE to its path.');
  });
  try {
    const stat = await file.stat();
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.() || stat.size > TOKEN_LIMIT)
      throw new Error('The Desk token file must be a private regular file owned by you (chmod 600)');
    const bytes = Buffer.alloc(TOKEN_LIMIT + 1);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    const token = bytes.toString('utf8', 0, bytesRead).trim();
    if (bytesRead !== stat.size || !/^[\x21-\x7e]{32,4096}$/.test(token)) throw new Error('Invalid Desk token file');
    return token;
  } finally { await file.close(); }
}

export function deskOrigin(value: string | undefined) {
  const url = value && URL.canParse(value) ? new URL(value) : undefined;
  if (!url || url.protocol !== 'https:' || url.origin !== value)
    throw new Error('Set SHOW_TOOLS_DESK_ORIGIN to the existing exact Desk HTTPS origin');
  return url.origin;
}

async function readBootstrap(response: Response) {
  if (!response.body) throw new Error('The Desk returned no session');
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for await (const chunk of response.body.values()) {
    bytes += chunk.length;
    if (bytes > MESSAGE_LIMIT) throw new Error('The Desk session exceeds the size limit');
    chunks.push(chunk);
  }
  return record(JSON.parse(Buffer.concat(chunks).toString('utf8')));
}

class DeskRequestError extends Error {
  readonly status: number;
  constructor(status: number) { super(`Desk returned HTTP ${status}`); this.status = status; }
}

type Follow = {
  origins: readonly string[];
  token: string;
  signal: AbortSignal;
  emit: (update: RunwayUpdate) => void;
  log: (status: string) => void;
  request?: typeof fetch;
};

export async function followDesk({ origins, token, signal, emit, log, request = fetch }: Follow) {
  const endpoints = [...new Set(origins.map(deskOrigin))];
  if (!endpoints.length) throw new Error('A Desk origin is required');
  let index = 0;
  while (!signal.aborted) {
    const origin = endpoints[index];
    const connection = new AbortController();
    const connected = AbortSignal.any([signal, connection.signal]);
    const observer = deskObserver(emit);
    let streamReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expectData = () => {
      clearTimeout(timer);
      timer = setTimeout(() => connection.abort(new Error('The Desk event stream stopped sending data')), IDLE_MS);
    };
    const cancelRead = () => { void streamReader?.cancel().catch(() => {}); };
    connected.addEventListener('abort', cancelRead, { once: true });
    async function get(path: '/api/session' | '/api/events', sessionId?: string) {
      const response = await request(new URL(path, origin), {
        method: 'GET', redirect: 'error', cache: 'no-store', signal: connected,
        headers: { Authorization: `Bearer ${token}`, Origin: origin, ...(sessionId ? { 'X-Session-Id': sessionId } : {}) },
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new DeskRequestError(response.status);
      }
      return response;
    }
    try {
      expectData();
      const bootstrap = await readBootstrap(await get('/api/session'));
      const sessionId = id(bootstrap.sessionId);
      expectData();
      const stream = await get('/api/events', sessionId);
      if (!stream.body || !stream.headers.get('content-type')?.startsWith('text/event-stream')) {
        await stream.body?.cancel();
        throw new Error('The Desk did not provide its SSE event feed');
      }
      streamReader = stream.body.getReader();
      observer.receive({ type: 'desk', view: bootstrap.view });
      log(`Following Desk events at ${origin}`);
      const decoder = new TextDecoder('utf-8', { fatal: true });
      expectData();
      let buffered = '';
      while (!connected.aborted) {
        const { done, value } = await streamReader.read();
        if (done || connected.aborted) break;
        expectData();
        buffered += decoder.decode(value, { stream: true });
        let end: number;
        while (!connected.aborted && (end = buffered.indexOf('\n\n')) >= 0) {
          if (end > MESSAGE_LIMIT) throw new Error('A Desk event exceeds the size limit');
          const message = buffered.slice(0, end);
          buffered = buffered.slice(end + 2);
          if (message.startsWith('data: ')) observer.receive(JSON.parse(message.slice(6)));
        }
        if (buffered.length > MESSAGE_LIMIT) throw new Error('A Desk event exceeds the size limit');
      }
      if (!signal.aborted) throw connection.signal.reason ?? new Error('The Desk event stream closed');
    } catch (error) {
      if (!signal.aborted) {
        if (error instanceof DeskRequestError && error.status < 500 && error.status !== 409) throw error;
        index = (index + 1) % endpoints.length;
        log(`Desk feed paused: ${error instanceof Error ? error.message : 'connection interrupted'}. Reconnecting…`);
      }
    } finally {
      clearTimeout(timer);
      connected.removeEventListener('abort', cancelRead);
      connection.abort();
      await streamReader?.cancel().catch(() => {});
      streamReader?.releaseLock();
      observer.reset();
    }
    await delay(1000, undefined, { signal }).catch(() => {});
  }
}
