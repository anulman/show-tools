import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { columnName } from '../../../lib/performance/columns.js';
import { SET_SONGS } from '../../../songs/routes.js';
import { buildRunwayScore } from './build.js';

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
  const someoneGreat = score.songs.find(song => song.id === 108);
  assert.equal(someoneGreat?.title, 'Someone Great');
  assert.equal(someoneGreat?.bars.length, 178);
  assert.equal(someoneGreat?.live, undefined);
  for (const id of [111, 112]) {
    assert.equal(score.songs.find(song => song.id === id)?.meter, '6/8');
  }

  const iCanChange = score.songs.find(song => song.id === 103);
  const pad = iCanChange?.lanes.find(lane => lane.label === 'Pad Synth');
  assert.ok(pad);
  assert.deepEqual(pad.controlIds, ['L2', 'L1', 'R1', 'R2']);
  assert.equal(iCanChange?.bars.find(bar => bar.column === 'Q')?.controls[pad.id][0].marks.length, 8);
});
