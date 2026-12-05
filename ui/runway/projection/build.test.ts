import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { columnName } from '../../../lib/performance/columns.js';
import { SET_SONGS } from '../../../songs/routes.js';
import { buildRunwayScore } from './build.js';
import { scoreSource } from './score-source.js';

test('hosted score preserves the browsing set and maps all registered Desk charts', async () => {
  const alteredId = 'drunk-girls';
  const altered = await readFile(new URL(`../../../songs/${alteredId}.musicxml`, import.meta.url), 'utf8') + '\n';
  const score = await buildRunwayScore(id => id === alteredId ? Promise.resolve(altered)
    : readFile(new URL(`../../../songs/${id}.musicxml`, import.meta.url), 'utf8'));
  assert.equal(score.songs.find(song => song.live?.songId === alteredId)?.live?.chartVersion,
    createHash('sha256').update(altered).digest('hex'));
  assert.deepEqual(score.songs.map(song => song.id), [101, 102, 103, 104, 105, 106, 107, 108, 109, 110, 111, 112]);
  const live = score.songs.flatMap(song => song.live ? [song.live.songId] : []);
  assert.deepEqual(live, SET_SONGS.map(song => song.id));
  for (const song of score.songs) {
    if (!song.live) continue;
    assert.ok(song.live.columns[0] > song.live.leadInColumn);
    const columns = new Set(song.bars.map(bar => bar.column));
    assert.ok(song.live.columns.every(column => columns.has(columnName(column))), song.title);
  }
  const dyc = score.songs.find(song => song.id === 101);
  const drums = dyc?.lanes.find(lane => lane.label === 'Drums & Claps');
  assert.ok(drums);
  assert.deepEqual(dyc?.live?.takes[2], { lane: drums.id, button: 'R1' });
  assert.equal(dyc?.lanes.find(lane => lane.id === dyc.live?.profiles.find(voice => voice.profile === 4)?.lane)?.label, 'Vocals');
  const someoneGreat = score.songs.find(song => song.id === 108);
  assert.ok(someoneGreat);
  assert.equal(someoneGreat?.title, 'Someone Great');
  assert.equal(someoneGreat?.live?.columns.length, 179);
  assert.equal(someoneGreat?.live?.songId, 'someone-great');
  const sweepIndex = someoneGreat.lanes.findIndex(lane => lane.label === 'Sweep Synth');
  assert.ok(sweepIndex >= 0);
  assert.deepEqual(someoneGreat.lanes[sweepIndex].controlIds, ['R2']);
  assert.deepEqual(someoneGreat.bars.filter(bar => ['BO', 'BP', 'BQ', 'BR', 'BS', 'BT', 'BU', 'BV'].includes(bar.column))
    .map(bar => bar.cells[sweepIndex]?.text), Array(8).fill("-'"));
  const glockenspiel = someoneGreat?.lanes.find(lane => lane.label === 'Glockenspiel');
  assert.ok(glockenspiel);
  assert.deepEqual(glockenspiel.controlIds, ['Phone']);
  const phoneHits = someoneGreat?.bars.flatMap(bar => bar.controls[glockenspiel.id] ?? [])
    .flatMap(control => control.marks.filter(mark => mark.kind === 'hit'));
  assert.equal(phoneHits?.length, 437);
  assert.equal(phoneHits?.[0].at, 3.5);
  const glockenspielIndex = someoneGreat.lanes.indexOf(glockenspiel);
  const voiceHits = someoneGreat.bars.flatMap(bar => bar.cells[glockenspielIndex]?.marks ?? []);
  assert.deepEqual(voiceHits.map(mark => mark.at), phoneHits.map(mark => mark.at));
  assert.deepEqual(voiceHits[0], { at: 3.5, label: 'C4', kind: 'hit', barOffset: 0 });
  for (const id of [111, 112]) {
    assert.equal(score.songs.find(song => song.id === id)?.meter, '6/8');
  }

  const iCanChange = score.songs.find(song => song.id === 103);
  const pad = iCanChange?.lanes.find(lane => lane.label === 'Pad Synth');
  assert.ok(pad);
  assert.deepEqual(pad.controlIds, ['L2', 'L1', 'R1', 'R2']);
  assert.equal(iCanChange?.bars.find(bar => bar.column === 'Q')?.controls[pad.id][0].marks.length, 8);
});

test('vocal timing retains lyrics and places dots only for authored beat prefixes', () => {
  const song = scoreSource({ id: 101, title: 'Fixture', rows: [
    ['Title', 'Fixture'], ['Meter', '4/4'], ['Start time'], ['Bar', '1', '2', '3', '4', '5'],
    ['Section', 'Verse'], ['Local BPM', '100'],
    ['AF - Vocals', '4 Walking up to me', '(4)& walking up', '4a hey!', 'Walking up to me', 'so I got 15 cases'],
    ['Phone'],
  ] });
  assert.deepEqual(song.bars.map(bar => [bar.cells[0]?.kind, bar.cells[0]?.marks.map(mark => mark.at)]),
    [['lyric', [3]], ['lyric', [3.5]], ['lyric', [3.75]], ['lyric', []], ['lyric', []]]);
});
