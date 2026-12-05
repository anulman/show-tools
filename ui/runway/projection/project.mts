import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Cell, Lane, Mark, SourceTab, scoreSource } from './score-source.js';

type Song = ReturnType<typeof scoreSource>;
type Score = { source: string; modified: string; songs: Song[] };
type Snapshot = { source: string; modified: string; tabs: SourceTab[] };
type Destination = { cueRow: number; arrangementRow: number; evidence: string };
type RotationCell = { targetRow: number; text: string; from: number; to: number };
export type Binding = { tuned: Record<string, Record<string, { row: number; beat: number }[]>>; rotationCells: Record<string, RotationCell>; rows: string[]; defaults: Record<string, Destination>; named: Record<string, Record<string, number>>; sections: Record<string, [string, string]> };
type Bindings = { revision: string; songs: Record<string, Binding> };
type Control = Cell & { id: string; window?: { from: number; to: number } };
type ProjectedLane = Lane & { controlIds: string[] };
type SongEvidence = {
  id: number; title: string; meter: string; bars: number; bindingSource: boolean;
  chartSectionDifferences: string[][];
  controls: Record<string, number>; sources: Record<string, string>;
};

const controlsInOrder = ['L2', 'L1', 'R1', 'R2', 'Knob', 'Big red button', 'Pedal', 'Phone'];
const otherControls: Lane = { id: 'other-controls', label: 'Other Controls', kind: 'control', row: -1 };
function columnIndex(column: string) {
  return [...column].reduce((number, letter) => number * 26 + letter.charCodeAt(0) - 64, 0) - 1;
}

export function projectScore<T extends Song>(score: { songs: T[] }, snapshot: { tabs: readonly SourceTab[] }, bindings: { songs: Record<string, Binding> }) {
  const evidence: SongEvidence[] = [];
  const songs = score.songs.map(song => {
    const tab = snapshot.tabs.find(tab => tab.id === song.id);
    assert(tab, `Missing source for ${song.title}`);
    const { rows } = tab;
    const { lanes: originalLanes, bars: originalBars, ...metadata } = song;
    const source = bindings.songs[song.id];
    const voices = originalLanes.filter(lane => lane.kind === 'voice');
    const band = originalLanes.filter(lane => lane.kind === 'band');
    const knownLanes = [...voices, ...band];
    const lanes: ProjectedLane[] = [...knownLanes, otherControls].map(lane => ({ ...lane, controlIds: [] }));
    const originalLaneIndexes = new Map(originalLanes.map((lane, index) => [lane.id, index]));
    const controlLanes = originalLanes.filter(lane => lane.kind === 'control');
    const activity = new Map<string, number>();
    const bound = new Map<string, string>();

    function matchedLane(lane: Lane, targetRow: number) {
      if (!source || source.rows[lane.row] !== rows[lane.row]?.[0]?.trim()) return null;
      return knownLanes.find(target => target.row + 1 === targetRow
        && source.rows[target.row] === rows[target.row]?.[0]?.trim()) ?? null;
    }

    function destinationFor(lane: Lane, mark?: Mark) {
      const binding = source?.defaults[lane.label];
      if (!binding || binding.cueRow !== lane.row + 1) return otherControls;
      const named = source.named[lane.label];
      const qualifier = mark?.label.split(' · ')[1];
      if (qualifier && named) {
        const rows = new Set(qualifier.split('+').filter(name => Object.hasOwn(named, name)).map(name => named[name]));
        if (rows.size > 1) return otherControls;
        const [row] = rows;
        if (row !== undefined) return matchedLane(lane, row) ?? otherControls;
      }
      return matchedLane(lane, binding.arrangementRow) ?? otherControls;
    }

    const bars = originalBars.map(bar => {
      const column = columnIndex(bar.column);
      const cells = knownLanes.map(lane => bar.cells[originalLaneIndexes.get(lane.id)!]);
      const controls: Record<string, Control[]> = {};
      for (const lane of controlLanes) {
        const cell = bar.cells[originalLaneIndexes.get(lane.id)!];
        if (!cell) continue;
        assert.equal(cell.address, bar.column + (lane.row + 1));
        assert.equal(cell.text, rows[lane.row][column]);
        const candidate = source?.rotationCells[cell.address];
        const rotation = lane.label === 'Knob' && candidate?.text === cell.text.trim() ? candidate : undefined;
        const rotationTarget = rotation && matchedLane(lane, rotation.targetRow);
        const groups = new Map<Lane, Mark[]>();
        if (!cell.marks.length) groups.set(rotationTarget || destinationFor(lane), []);
        for (const mark of cell.marks) {
          const tunedNote = mark.label === 'Written tap' && mark.kind === 'press' && mark.barOffset === 0
            ? source?.tuned[lane.label]?.[column + 1]?.find(note => note.beat === mark.at)
            : undefined;
          const tunedLane = tunedNote && matchedLane(lane, tunedNote.row);
          const target = tunedLane || destinationFor(lane, mark);
          if (tunedLane) bound.set(`${lane.label} → ${target.label}`, 'MusicXML tuned note-bank capture profile');
          const group = groups.get(target) ?? [];
          group.push(mark);
          groups.set(target, group);
        }
        for (const [target, marks] of groups) {
          const row = lanes.find(projected => projected.id === target.id)!;
          if (!row.controlIds.includes(lane.label)) row.controlIds.push(lane.label);
          const window = rotation && rotationTarget && rotation.from < rotation.to
            ? { from: rotation.from, to: rotation.to }
            : undefined;
          (controls[row.id] ??= []).push({ ...cell, id: lane.label, marks, ...(window ? { window } : {}) });
          const key = `${lane.label} → ${row.label}`;
          activity.set(key, (activity.get(key) ?? 0) + 1);
          if (source && row.id !== otherControls.id) {
            const binding = source.defaults[lane.label];
            const proof = rotationTarget ? 'MusicXML compiled rotation window'
              : binding?.arrangementRow === row.row + 1 ? binding.evidence : 'MusicXML named source binding';
            if (!bound.has(key)) bound.set(key, proof);
          }
        }
      }
      return { ...bar, cells: [...cells.map(cell => cell ?? null), null], controls };
    });
    for (const lane of lanes) {
      lane.controlIds.sort((a, b) => controlsInOrder.indexOf(a) - controlsInOrder.indexOf(b));
    }
    for (const bar of bars) {
      for (const [lane, controls] of Object.entries(bar.controls)) {
        const order = lanes.find(row => row.id === lane)!.controlIds;
        controls.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
      }
    }
    if (lanes.at(-1)!.controlIds.length === 0) {
      lanes.pop();
      bars.forEach(bar => bar.cells.pop());
    }
    evidence.push({
      id: song.id, title: song.title, meter: song.meter, bars: bars.length, bindingSource: Boolean(source),
      chartSectionDifferences: bars.flatMap(bar => {
        const original = source?.sections[columnIndex(bar.column) + 1];
        return original && original[0] === bar.label && original[1] !== bar.section
          ? [[bar.column, bar.label, bar.section, original[1]]] : [];
      }),
      controls: Object.fromEntries(activity),
      sources: Object.fromEntries(bound),
    });
    return { ...metadata, lanes, bars };
  });
  return { songs, evidence };
}

if (import.meta.url.endsWith('/projection/project.mts') && process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [scoreFile, snapshotFile, bindingsFile, outputFile, evidenceFile] = process.argv.slice(2);
  assert(scoreFile && snapshotFile && bindingsFile && outputFile && evidenceFile,
    'Pass score.json, snapshot.json, bindings.json, output score path and evidence path.');
  const read = <T,>(file: string): T => JSON.parse(readFileSync(file, 'utf8'));
  const score = read<Score>(scoreFile);
  const snapshot = read<Snapshot>(snapshotFile);
  const bindings = read<Bindings>(bindingsFile);


  assert.equal(score.source, snapshot.source);
  assert.equal(score.modified, snapshot.modified);
  const result = projectScore(score, snapshot, bindings);
  writeFileSync(outputFile, JSON.stringify({ ...score, songs: result.songs }) + '\n');
  writeFileSync(evidenceFile, JSON.stringify({ revision: bindings.revision, songs: result.evidence }, null, 2) + '\n');
}
