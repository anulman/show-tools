import { readArrangementRhythm } from '../../../lib/performance/arrangement-rhythm.js';
import { columnName } from '../../../lib/performance/columns.js';
import { parseArrangementHits } from '../../../lib/performance/compiled-song.js';
import { parsePreflightCue, parseSheetCues } from '../../../lib/performance/sheet-cues.js';
import { parseSheetStageCell } from '../../../lib/performance/sheet-stage-notation.js';

export type Mark = { at: number | null; label: string; kind: 'press' | 'execute' | 'hit'; barOffset: 0 | 1 };
export type Cell = { address: string; text: string; kind: string; marks: Mark[]; reason?: string };
export type Lane = { id: string; row: number; label: string; kind: 'voice' | 'band' | 'control' };
export type SourceTab = { id: number; title: string; rows: readonly (readonly (string | null)[])[] };

const pad = /^[LR][12]$/i;
const control = /^(Knob|[LR][12]|Big red button|Pedal|Phone)$/i;
const uncounted = /^(Tuner|Lead-in|Count-in|Tail)$/i;
const operations = {
  r: 'Arm', c: 'Commit', cr: 'Commit + arm', cx: 'Commit + stop', ru: 'Release',
  x: 'Stop', p: 'Play', pp: 'Play pair', po: 'One-shot', g: 'Gate', h: 'Hold',
};

function projectCell(text: string, lane: Lane, beats: number): Omit<Cell, 'address'> {
  const value = text.trim();
  const marks: Mark[] = [];
  const add = (at: number | null, label: string, kind: Mark['kind'], barOffset: 0 | 1 = 0) =>
    marks.push({ at, label, kind, barOffset });
  const result = (kind: string, reason?: string) => ({ text, kind, marks, ...(reason ? { reason } : {}) });

  if (lane.kind === 'control' && pad.test(lane.label)) {
    if (parsePreflightCue(value, beats)) {
      add(null, 'Preflight take', 'press');
      return result('cue');
    }
    if (/^follow(?:\([1-9][e&a]?\))?$/i.test(value)) return result('note');

    const parsed = parseSheetCues(value.replace(/^follow\s+/i, ''), beats);
    if (parsed.kind === 'parsed') {
      for (const cue of parsed.actions) {
        const operation = operations[cue.operation];
        const action = cue.sourceName ? `${operation} · ${cue.sourceName}` : operation;
        add(cue.pressBeat, action, 'press');
        if (cue.execution.kind === 'beat') add(cue.execution.beat, action, 'execute', cue.execution.barOffset);
        if (cue.execution.kind === 'next-bar') add(0, action, 'execute', 1);
      }
      return result('cue');
    }
    const taps = parseArrangementHits(value, beats);
    if (taps?.length) {
      for (const at of taps) add(at, 'Written tap', 'press');
      return result('cue', 'The chart writes tap positions. The installed song supplies the tuned-note binding.');
    }
    return result('unresolved', parsed.message);
  }

  if (/^[-'!\s]+$/.test(value) || /^\/\d+\/[-'!\s]+$/.test(value)) return result('activity');
  if (/\b(vox|vocals?)\b/i.test(lane.label)) {
    const pickup = /^((?:\([1-9]\)[e&a]|[1-9][e&a]?))\s+/i.exec(value);
    const words = pickup ? value.slice(pickup[0].length) : value;
    if (/^[a-z][a-z0-9\s'’"“”.,!?…:;()/-]+$/i.test(words) && !/^follow/i.test(words)) {
      if (pickup) {
        const written = pickup[1].toLowerCase();
        const offset = readArrangementRhythm(written.replace(/^([1-9])([e&a])$/, '($1)$2'), beats);
        if (offset.kind === 'hits') add(offset.offsets[0], 'Lyric pickup', 'hit');
      }
      return result('lyric');
    }
  }
  if (lane.kind === 'voice' && lane.label === 'Glockenspiel') {
    const pitch = /\(([A-G]#?[0-8])\)/g;
    const written = [...value.matchAll(pitch)].map(match => match[1]);
    const rhythm = readArrangementRhythm(value.replace(pitch, ''), beats);
    if (rhythm.kind === 'hits' && rhythm.offsets.length === written.length) {
      for (const [index, at] of rhythm.offsets.entries()) add(at, written[index], 'hit');
      return result('hits');
    }
  }
  const exact = readArrangementRhythm(value, beats);
  if (exact.kind === 'hits') {
    for (const at of exact.offsets) add(at, 'Hit', 'hit');
    return result('hits');
  }
  if (/^[1-9()e&a\-\s'!\[\]]+$/.test(value) && !/\w-\w/.test(value)) {
    try {
      const stage = parseSheetStageCell(value, beats);
      if (stage.accents.length) {
        for (const at of stage.accents) add(at, 'Written accent', 'hit');
        return result('hits');
      }
    } catch {
      return result('unresolved', 'Written notation stays visible without inferred timing.');
    }
  }
  return result('note');
}

export function scoreSource({ id, title, rows }: SourceTab) {
  const row = (label: string) => rows.findIndex(cells => cells[0] === label);
  const barRow = row('Bar');
  const sectionRow = row('Section');
  const rateRow = row('Local BPM');
  const timeRow = row('Start time');
  const meterRow = row('Meter');
  const phoneRow = row('Phone');
  if ([barRow, sectionRow, rateRow, timeRow, meterRow].some(index => index < 0) || phoneRow <= rateRow) {
    throw new Error(`Cannot locate chart boundaries for ${title}`);
  }
  const writtenMeter = /\b([1-9]\d*)\s*\/\s*([1-9]\d*)\b/.exec(rows[meterRow].join(' '));
  const meter = writtenMeter ? `${writtenMeter[1]}/${writtenMeter[2]}` : '4/4';
  if (meter !== '4/4' && meter !== '6/8') throw new Error(`Unsupported Runway meter ${meter} for ${title}`);
  const beats = meter === '6/8' ? 6 : 4;
  const lanes: Lane[] = rows.slice(rateRow + 1, phoneRow + 1).flatMap((cells, offset) => {
    const label = cells[0]?.trim();
    if (!label) return [];
    const index = rateRow + 1 + offset;
    return [{
      id: `r${index + 1}`,
      row: index,
      label: label.replace(/^AF\s*-\s*/i, ''),
      kind: control.test(label) ? 'control' : /^AF\s*-/i.test(label) ? 'voice' : 'band',
    }];
  });
  const key = rows[row('Key')];
  const dominant = key?.findIndex(value => value === 'Dominant BPM') ?? -1;
  const bpm = dominant < 0 ? null : key.slice(dominant + 1).find(Boolean);
  let section = 'Lead-in';
  const bars = rows[barRow].slice(1).flatMap((label, offset) => {
    const index = offset + 1;
    const column = columnName(index + 1);
    section = rows[sectionRow][index] || section;
    const cells = lanes.map(lane => {
      const value = rows[lane.row][index];
      if (!value?.trim()) return null;
      const cell = projectCell(value, lane, beats);
      if (uncounted.test(label || section)) cell.marks = cell.marks.filter(mark => mark.at === null);
      return { ...cell, address: `${column}${lane.row + 1}` };
    });
    if (!label && !cells.some(Boolean)) return [];
    return [{
      label: label || 'Lead-in', section, bpm: rows[rateRow][index], counts: label && !uncounted.test(label) ? beats : 0,
      column, startTime: rows[timeRow][index], cells,
    }];
  });
  if (!bars.length || !lanes.length) throw new Error(`Empty chart for ${title}`);
  return { id, title: rows[0].slice(1).find(Boolean) || title, meter, beats, bpm, lanes, bars };
}
