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

type CountIn = {
  runId: string;
  barsRemaining: number;
  beatsPerBar: number;
  startColumn: number;
};

type Position = { sheetId: number; column: number; beat: number; countIn?: CountIn };
export type RunwayUpdate =
  | { sheetId: number; playing: false; select: true; column: number; beat?: never; countIn?: never; beatDurationMs?: never; bpm?: never }
  | { sheetId: number; playing: false; select?: never; column?: never; beat?: never; countIn?: never; beatDurationMs?: never; bpm?: never }
  | Position & { playing: true; select?: never; bpm?: number; beatDurationMs?: number };

type BeatAnchor = { frame: number; timing?: { epoch: number; revision: number }; durationMs?: number };
type RunCursor = {
  run: bigint;
  state: { seq: number; position: Position | undefined };
  beat?: BeatAnchor & { seq: number };
};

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
function runNumber(value: unknown, host: string) {
  const runId = id(value);
  if (!runId.startsWith(`${host}:`)) return undefined;
  return revision(runId.slice(host.length + 1));
}

function songFrom(value: unknown) {
  const song = record(value);
  const chart = record(song.chart);
  const spreadsheetId = id(chart.spreadsheetId);
  const sheetId = integer(chart.sheetId);
  if (!Array.isArray(chart.bars) || !chart.bars.length || chart.bars.length > 4096) throw new Error('Invalid Desk sheet columns');
  const columns = chart.bars.map(value => integer(record(value).column, 1, 18278));
  const initialBar = integer(record(song.practice).startBar, 1, columns.length);
  return { id: id(song.id), spreadsheetId, sheetId, columns, initialColumn: columns[initialBar - 1],
    leadInColumn: integer(chart.leadInColumn, 1, 18278), beatsPerBar: integer(chart.beatsPerBar, 1) };
}

type Song = ReturnType<typeof songFrom>;

function viewFrom(value: unknown) {
  const view = record(value);
  const audio = record(view.audio);
  const kind = audio.kind;
  if (kind !== 'ready' && kind !== 'off' && kind !== 'starting' && kind !== 'stopping' && kind !== 'fault')
    throw new Error('Invalid Desk audio lifecycle');
  const performance = kind === 'ready' ? record(audio.performance) : undefined;
  return {
    epoch: id(view.serverEpoch),
    revision: revision(view.revision),
    song: songFrom(view.song),
    ready: performance ? { attempt: id(audio.attempt), host: id(performance.hostEpoch), state: record(performance.state) } : undefined,
  };
}

function sameSheet(left: { sheetId: unknown; spreadsheetId: unknown }, right: Song) {
  return left.sheetId === right.sheetId && left.spreadsheetId === right.spreadsheetId;
}

function positionFrom(state: RecordValue, song: Song): Position | undefined {
  if (state.phase === 'idle' || state.phase === 'ended') return undefined;
  if (state.phase !== 'count-in' && state.phase !== 'playing') throw new Error('Invalid Desk transport phase');
  if (state.beat === null) return undefined;
  const beat = integer(state.beat, 1, song.beatsPerBar) - 1;
  const sheetId = song.sheetId;
  if (state.phase === 'count-in') {
    const startColumn = song.columns[integer(state.startBar, 1) - 1];
    if (startColumn === undefined) throw new Error('The Desk start bar has no source column');
    const barsRemaining = Math.ceil(integer(state.countInRemaining, 1) / song.beatsPerBar);
    const countIn = { runId: id(state.runId), beatsPerBar: song.beatsPerBar, barsRemaining, startColumn };
    return { sheetId, column: song.leadInColumn, beat, countIn };
  }
  const column = song.columns[integer(state.bar, 1) - 1];
  if (column === undefined) throw new Error('The Desk bar has no source column');
  return { sheetId, column, beat };
}

function samePosition(left: Position | undefined, right: Position | undefined) {
  return left === right || (left !== undefined && right !== undefined && left.sheetId === right.sheetId
    && left.column === right.column && left.beat === right.beat
    && left.countIn?.barsRemaining === right.countIn?.barsRemaining && left.countIn?.runId === right.countIn?.runId
    && left.countIn?.startColumn === right.countIn?.startColumn && left.countIn?.beatsPerBar === right.countIn?.beatsPerBar);
}

function beatAnchorFrom(event: RecordValue): BeatAnchor | undefined {
  const { frame, sampleRate } = event;
  if (event.type !== 'beat' || typeof frame !== 'number' || !Number.isFinite(frame) || frame < 0
      || typeof sampleRate !== 'number' || !Number.isFinite(sampleRate) || sampleRate <= 0) return undefined;
  if (event.timing === undefined) return { frame };
  const forecast = record(event.timing);
  const timing = { epoch: integer(forecast.clockEpoch), revision: integer(forecast.clockRevision) };
  const target = forecast.nextBeat == null ? undefined : record(forecast.nextBeat).frame;
  const durationMs = typeof target === 'number' && target > frame ? (target - frame) * 1000 / sampleRate : undefined;
  return { frame, timing, durationMs: Number.isFinite(durationMs) ? durationMs : undefined };
}

function timelyBeat(seq: number, anchor: BeatAnchor, previous: RunCursor['beat']) {
  if (!previous) return true;
  if (seq <= previous.seq) return false;
  if (!anchor.timing || !previous.timing) return anchor.frame >= previous.frame;
  return anchor.timing.epoch > previous.timing.epoch || (anchor.timing.epoch === previous.timing.epoch
    && anchor.timing.revision >= previous.timing.revision && anchor.frame >= previous.frame);
}

export function deskObserver(emit: (update: RunwayUpdate) => void) {
  let view: ReturnType<typeof viewFrom> | undefined;
  let last: Position | undefined;
  let cursor: RunCursor | undefined;
  function reset() {
    if (last) emit({ sheetId: last.sheetId, playing: false });
    last = undefined;
  }
  function observe(state: RecordValue, anchor?: BeatAnchor) {
    if (!view?.ready || !WORKBOOKS.has(view.song.spreadsheetId)) return;
    const run = runNumber(state.runId, view.ready.host);
    if (run === undefined || (cursor && run < cursor.run)) return;
    const seq = integer(state.seq);
    const previous = cursor?.run === run ? cursor : undefined;
    if (anchor && !timelyBeat(seq, anchor, previous?.beat)) return;
    const position = positionFrom(state, view.song);
    // Native can publish a snapshot before the beat and its later cue events. A late beat may anchor only the snapshot's position.
    if (previous && seq <= previous.state.seq && (!anchor || !samePosition(position, previous.state.position))) return;
    if (!previous) reset();
    cursor = {
      run,
      state: previous && seq <= previous.state.seq ? previous.state : { seq, position },
      beat: anchor ? { ...anchor, timing: anchor.timing ?? previous?.beat?.timing, seq } : previous?.beat,
    };
    if (!position) { reset(); return; }
    if (!anchor && samePosition(last, position)) return;
    const bpm = anchor && typeof state.bpm === 'number' && Number.isFinite(state.bpm) && state.bpm > 0 ? state.bpm : undefined;
    last = position;
    emit({ ...position, playing: true, ...(bpm === undefined ? {} : { bpm }),
      ...(anchor?.durationMs === undefined ? {} : { beatDurationMs: anchor.durationMs }) });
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
        const switched = !view || view.song.id !== next.song.id || !sameSheet(next.song, view.song);
        if (switched || view?.ready?.attempt !== next.ready?.attempt || view?.ready?.host !== next.ready?.host) {
          reset();
          cursor = undefined;
        }
        view = next;
        if (switched && WORKBOOKS.has(next.song.spreadsheetId)) {
          emit({ sheetId: next.song.sheetId, column: next.song.initialColumn, select: true, playing: false });
        }
        if (next.ready) observe(next.ready.state);
        return;
      }
      if (publication.type === 'native') {
        if (!view?.ready || publication.serverEpoch !== view.epoch || publication.attempt !== view.ready.attempt) return;
        const performance = record(publication.performance);
        const nextRevision = revision(publication.revision);
        if (performance.hostEpoch !== view.ready.host || nextRevision < view.revision) return;
        view.revision = nextRevision;
        observe(record(performance.state));
        return;
      }
      if (publication.type === 'event') {
        if (!view?.ready || publication.attempt !== view.ready.attempt) return;
        const event = record(publication.event);
        const state = record(event.state);
        if (event.v !== 1 || event.runId !== state.runId || event.seq !== state.seq)
          throw new Error('The native event and its state disagree');
        if (state.chart !== undefined) {
          const chart = record(state.chart);
          if (chart.spreadsheetId !== view.song.spreadsheetId || chart.sheetId !== view.song.sheetId) return;
        }
        if (event.type === 'beat' || event.type === 'state' || state.phase === 'idle' || state.phase === 'ended')
          observe(state, beatAnchorFrom(event));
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
