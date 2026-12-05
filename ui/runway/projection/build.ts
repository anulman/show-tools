import { createHash, randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { columnName } from '../../../lib/performance/columns.js';
import { decodeSongMapping } from '../../../lib/performance/compiled-song.js';
import { PITCHED_MOTION_SLOT } from '../../../lib/performance/motion-instruments.js';
import { readMusicXmlSong } from '../../../lib/performance/musicxml-song.js';
import type { SongSource } from '../../../lib/performance/song-source.js';
import { SET_SONGS } from '../../../songs/routes.js';
import { projectScore, type Binding } from './project.mjs';
import { scoreSource, type SourceTab } from './score-source.js';

type CanonicalSong = Awaited<ReturnType<typeof readMusicXmlSong>>['song'];

function sourceRow(address: string | undefined) {
  const match = address && /^A([1-9]\d*)$/.exec(address);
  return match ? Number(match[1]) : undefined;
}

function bindingsFor(source: SongSource, mapping: ReturnType<typeof decodeSongMapping>, song: CanonicalSong): Binding {
  const rows = source.values.map(row => row[0]?.trim() ?? '');
  const defaults: Binding['defaults'] = Object.fromEntries(mapping.controls.map(control => [control.buttonId, {
    cueRow: control.cueRow, arrangementRow: control.arrangementRow, evidence: `MusicXML mapping ${control.voiceId}`,
  }]));
  const named: Binding['named'] = {};
  for (const binding of mapping.sourceBindings ?? []) {
    const row = sourceRow(binding.sourceCell);
    if (row === undefined) continue;
    const base = defaults[binding.buttonId];
    const mirrored = base && `AF - ${rows[row - 1]}` === rows[base.arrangementRow - 1];
    (named[binding.buttonId] ??= {})[binding.sourceName] = mirrored ? base.arrangementRow : row;
  }

  const rotation = mapping.rotationRule;
  const knobTarget = sourceRow(song.parts.find(part => part.id === rotation?.voiceId)?.source.a1);
  if (rotation && knobTarget !== undefined) {
    defaults.Knob = { cueRow: rotation.row, arrangementRow: knobTarget, evidence: `MusicXML rotation rule ${rotation.voiceId}` };
  }
  const phoneRow = rows.indexOf('Phone') + 1;
  const phoneNote = source.notes[`A${phoneRow}`]?.trim();
  if (phoneRow && phoneNote?.startsWith('AF - ')) {
    const targets = rows.flatMap((label, index) => label === phoneNote ? [index + 1] : []);
    if (targets.length === 1) {
      defaults.Phone = { cueRow: phoneRow, arrangementRow: targets[0], evidence: `canonical source note A${phoneRow}` };
    }
  }

  const tuned: Binding['tuned'] = {};
  for (const { capture } of song.noteBanks ?? []) {
    if (!capture) continue;
    const row = sourceRow(song.parts.find(part => part.profile === capture.profile)?.source.a1);
    if (row === undefined) continue;
    for (const bank of song.noteBanks ?? []) {
      for (const note of bank.notes) {
        if (!capture.slots.includes(note.slot)) continue;
        const column = song.chart.bars[note.at.bar - 1]?.column;
        if (column === undefined) throw new Error(`Tuned note outside chart in ${song.id}`);
        const byColumn = tuned[bank.buttonId] ??= {};
        (byColumn[column] ??= []).push({ row, beat: note.at.beat });
      }
    }
  }

  const rotationCells: Binding['rotationCells'] = {};
  const knobRow = rows.indexOf('Knob') + 1;
  const targetRow = sourceRow(song.parts.find(part => part.id === song.rotation?.voiceId)?.source.a1);
  if (targetRow !== undefined && knobRow) {
    for (const window of song.rotation?.windows ?? []) {
      for (const [index, cell] of window.sources.entries()) {
        const column = /^[A-Z]+/.exec(cell.a1)?.[0];
        if (!column) throw new Error(`Invalid rotation cell ${cell.a1} in ${song.id}`);
        const numericColumn = [...column].reduce((value, letter) => value * 26 + letter.charCodeAt(0) - 64, 0);
        const text = source.values[knobRow - 1][numericColumn - 1]?.trim() ?? '';
        const raw = cell.text.trim();
        if (text !== raw && text.replaceAll('d', '') !== raw && !(text === 'd' && raw === '-')) continue;
        rotationCells[`${column}${knobRow}`] = {
          targetRow, text, from: index === 0 ? window.begin.beat : 0,
          to: index === window.sources.length - 1 ? window.end.beat : song.meter.numerator,
        };
      }
    }
  }
  return { rows, defaults, named, tuned, rotationCells, sections: {} };
}

async function canonicalChart(id: string, xml: string) {
  const { source, song, mapping: inputMapping } = await readMusicXmlSong(xml);
  const mapping = decodeSongMapping(inputMapping);
  if (!source || !source.range.startsWith('A1:') || song.id !== id || mapping.songId !== id
      || source.sheetId !== song.chart.sheetId || mapping.sheetId !== source.sheetId
      || source.spreadsheetId !== song.chart.spreadsheetId || mapping.spreadsheetId !== source.spreadsheetId) {
    throw new Error(`Worksheet archive and chart identity disagree for ${id}`);
  }
  const rows = [...source.values];
  const barRow = rows[mapping.barRow - 1];
  if (barRow?.[0] === 'Lead-in') rows[mapping.barRow - 1] = ['Bar', ...barRow.slice(1)];
  for (const { buttonId, cueRow } of mapping.controls) {
    const cells = rows[cueRow - 1];
    if (cells?.[0] === 'follow') rows[cueRow - 1] = [buttonId, ...cells.slice(1)];
  }
  const binding = bindingsFor({ ...source, values: rows }, mapping, song);
  const phone = binding.defaults.Phone;
  const pitchedGlockenspiel = phone && source.values[phone.arrangementRow - 1]?.[0]?.trim() === 'AF - Glockenspiel'
    && song.externalSamples?.some(sample => sample.voiceId === 'glockenspiel' && sample.slot === PITCHED_MOTION_SLOT && !sample.asset);
  if (pitchedGlockenspiel) {
    const authored = rows[phone.cueRow - 1];
    const glockenspiel = rows[phone.arrangementRow - 1];
    rows[phone.cueRow - 1] = Array.from({ length: Math.max(authored.length, glockenspiel.length) }, (_, column) =>
      authored[column]?.trim() ? authored[column] : glockenspiel[column]?.replace(/\([A-G]#?[0-8]\)/g, '').trim() ?? '');
  }
  const tab: SourceTab = { id: source.sheetId, title: source.sheetName, rows };
  const view = scoreSource(tab);
  const bars = new Map(view.bars.map(bar => [bar.column, bar]));
  const { chart } = song;
  if (view.beats !== chart.beatsPerBar || view.meter !== `${song.meter.numerator}/${song.meter.denominator}`) {
    throw new Error(`Worksheet meter disagrees with the chart for ${id}`);
  }
  const columns = chart.bars.map((bar, index) => {
    const projected = bars.get(columnName(bar.column));
    if (bar.column <= (chart.bars[index - 1]?.column ?? chart.leadInColumn) || !projected
        || (bar.label !== undefined && projected.label !== bar.label)) {
      throw new Error(`Worksheet column ${bar.column} at bar ${bar.bar} disagrees with the chart for ${id} (${JSON.stringify([bar.label, projected?.label])})`);
    }
    return bar.column;
  });
  const laneByRow = new Map(view.lanes.filter(lane => lane.kind === 'voice').map(lane => [lane.row + 1, lane.id]));
  const laneFor = (part: { source: { a1: string } } | undefined) => laneByRow.get(sourceRow(part?.source.a1) ?? 0) ?? null;
  const sources = [...song.parts, ...song.sourceProfiles ?? []];
  const profiles = sources.flatMap(part => {
    const lane = laneFor(part);
    return lane ? [{ profile: part.profile, lane }] : [];
  });
  const takes = song.takes.map(take => ({
    lane: laneFor(sources.find(part => part.id === (take.sourceVoiceId ?? take.voiceId))),
    button: song.voices.find(voice => voice.id === take.voiceId)?.buttonId ?? null,
  }));
  const live = {
    songId: song.id, spreadsheetId: source.spreadsheetId, leadInColumn: chart.leadInColumn, columns,
    chartVersion: createHash('sha256').update(xml).digest('hex'), profiles, takes,
  };
  return { tab, view: { ...view, live }, binding };
}

function repositorySong(id: string) {
  return readFile(new URL(`../../../songs/${id}.musicxml`, import.meta.url), 'utf8');
}

export async function buildRunwaySong(id: string, xml: string) {
  const { tab, view, binding } = await canonicalChart(id, xml);
  const [song] = projectScore({ songs: [view] }, { tabs: [tab] }, { songs: { [tab.id]: binding } }).songs;
  if (!song) throw new Error(`Runway projection did not produce a song for ${id}`);
  return song;
}

export async function buildRunwayScore(readSong: (id: string) => Promise<string> = repositorySong) {
  const songs = await Promise.all(SET_SONGS.map(async entry => buildRunwaySong(entry.id, await readSong(entry.id))));
  if (new Set(songs.map(song => song.id)).size !== songs.length) throw new Error('Duplicate Runway chart worksheet ID');
  return { songs: songs.sort((first, second) => first.id - second.id) };
}

if (import.meta.url.endsWith('/projection/build.ts') && process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [output, extra] = process.argv.slice(2);
  if (!output || extra) throw new Error('Usage: node --import tsx ui/runway/projection/build.ts OUTPUT.json');
  const contents = JSON.stringify(await buildRunwayScore()) + '\n';
  const temporary = `${output}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, contents, { flag: 'wx' });
    await rename(temporary, output);
  } finally {
    await rm(temporary, { force: true });
  }
}
