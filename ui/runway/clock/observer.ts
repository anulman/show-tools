type CountIn = {
  runId: string;
  barsRemaining: number;
  beatsPerBar: number;
  startColumn: number;
};

type Position = { sheetId: number; column: number; beat: number; countIn?: CountIn };
type VoiceActivity = {
  profiles: { profile: number; activity: 'live' | 'capture' }[];
  takes: number[];
  recording: string | null;
};
export type RunwayUpdate =
  | { sheetId: number; activity: VoiceActivity | null }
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
export function record(value: unknown): RecordValue {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid Desk event payload');
  return value as RecordValue;
}
export function id(value: unknown) {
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

export type DeskSong = ReturnType<typeof songFrom>;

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

function activityFrom(state: RecordValue): VoiceActivity | null {
  const profiles = (Array.isArray(state.voiceEffects) ? state.voiceEffects : []).flatMap(value => {
    const { profile, activity } = record(value);
    return activity === 'live' || activity === 'capture' ? [{ profile: integer(profile), activity }] : [];
  });
  const takes = (Array.isArray(state.compiledTakes) ? state.compiledTakes : []).flatMap(value => {
    const { index, playback } = record(value);
    return playback === 'playing' || playback === 'releasing' ? [integer(index)] : [];
  });
  const recording = state.recording == null ? undefined : record(state.recording);
  const button = recording?.status === 'recording' || recording?.status === 'stopping' ? id(recording.id) : null;
  return profiles.length || takes.length || button ? { profiles, takes, recording: button } : null;
}

function sameSheet(left: { sheetId: unknown; spreadsheetId: unknown }, right: DeskSong) {
  return left.sheetId === right.sheetId && left.spreadsheetId === right.spreadsheetId;
}

function positionFrom(state: RecordValue, song: DeskSong): Position | undefined {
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

export function deskObserver(emit: (update: RunwayUpdate) => void, chartMatches: (song: DeskSong, chartVersion: unknown) => boolean) {
  let view: ReturnType<typeof viewFrom> | undefined;
  let last: Position | undefined;
  let chartVersion: unknown;
  let cursor: RunCursor | undefined;
  let canFollow = false;
  let activityKey = 'null';
  function emitActivity(sheetId: number, activity: VoiceActivity | null) {
    const key = JSON.stringify(activity);
    if (key === activityKey) return;
    activityKey = key;
    emit({ sheetId, activity });
  }
  function observeActivity(sheetId: number, state: RecordValue) {
    // Beat events carry transport and pad state. Only full snapshots publish live routes and take playback.
    if (Array.isArray(state.voiceEffects) || Array.isArray(state.compiledTakes))
      emitActivity(sheetId, activityFrom(state));
  }
  function freeze() {
    if (last) emit({ sheetId: last.sheetId, playing: false });
    last = undefined;
  }
  function reset() {
    if (view) emitActivity(view.song.sheetId, null);
    freeze();
  }
  function observe(state: RecordValue, anchor?: BeatAnchor) {
    if (!view?.ready || !canFollow) return;
    const run = runNumber(state.runId, view.ready.host);
    if (run === undefined || (cursor && run < cursor.run)) return;
    const seq = integer(state.seq);
    const previous = cursor?.run === run ? cursor : undefined;
    if (anchor && !timelyBeat(seq, anchor, previous?.beat)) return;
    const position = positionFrom(state, view.song);
    // Native can publish a snapshot before the beat and its later cue events. A late beat may anchor only the snapshot's position.
    if (previous && seq <= previous.state.seq && (!anchor || !samePosition(position, previous.state.position))) {
      // A fresh native snapshot can observe a playback release with no new sequencer event.
      if (!anchor && seq === previous.state.seq && samePosition(position, previous.state.position))
        observeActivity(view.song.sheetId, state);
      return;
    }
    if (!previous) reset();
    cursor = {
      run,
      state: previous && seq <= previous.state.seq ? previous.state : { seq, position },
      beat: anchor ? { ...anchor, timing: anchor.timing ?? previous?.beat?.timing, seq } : previous?.beat,
    };
    if (!previous || seq > previous.state.seq) observeActivity(view.song.sheetId, state);
    if (!position) { freeze(); return; }
    if (!anchor && samePosition(last, position)) return;
    const bpm = anchor && typeof state.bpm === 'number' && Number.isFinite(state.bpm) && state.bpm > 0 ? state.bpm : undefined;
    last = position;
    emit({ ...position, playing: true, ...(bpm === undefined ? {} : { bpm }),
      ...(anchor?.durationMs === undefined ? {} : { beatDurationMs: anchor.durationMs }) });
  }
  function refreshChart(switched = false) {
    if (!view) return;
    const followsChart = chartMatches(view.song, chartVersion);
    if (!followsChart && canFollow) {
      reset();
      cursor = undefined;
    }
    if (followsChart && (switched || !canFollow)) {
      emit({ sheetId: view.song.sheetId, column: view.song.initialColumn, select: true, playing: false });
    }
    canFollow = followsChart;
    if (view.ready) observe(view.ready.state);
  }
  return {
    reset,
    refreshChart,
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
        chartVersion = publication.chartVersion;
        refreshChart(switched);
        return;
      }
      if (publication.type === 'native') {
        if (!view?.ready || publication.serverEpoch !== view.epoch || publication.attempt !== view.ready.attempt) return;
        const performance = record(publication.performance);
        const nextRevision = revision(publication.revision);
        if (performance.hostEpoch !== view.ready.host || nextRevision < view.revision) return;
        view.revision = nextRevision;
        view.ready.state = record(performance.state);
        observe(view.ready.state);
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
