import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const [input, output, repeat] = process.argv.slice(2);
const raw = JSON.parse(readFileSync(input, 'utf8'));
const rendered = JSON.parse(readFileSync(output, 'utf8'));
assert.deepEqual(readFileSync(output), readFileSync(repeat));
assert.equal(rendered.songs.length, raw.songs.length);
const tally = { songs: 0, bars: 0, voiceCells: 0, controlCells: 0, marks: 0, explicitWindows: 0 };
const order = ['L2', 'L1', 'R1', 'R2', 'Knob', 'Big red button', 'Pedal', 'Phone'];
for (const [songIndex, song] of rendered.songs.entries()) {
  const original = raw.songs[songIndex];
  tally.songs++;
  assert.equal(song.id, original.id);
  assert.equal(song.bars.length, original.bars.length);
  assert.equal(song.meter, original.meter);
  const voices = song.lanes.filter(lane => lane.kind !== 'control');
  const oldVoices = original.lanes.filter(lane => lane.kind !== 'control');
  const expected = [...oldVoices.filter(lane => lane.kind === 'voice'), ...oldVoices.filter(lane => lane.kind === 'band')];
  assert.deepEqual(voices.map(({ controlIds, ...lane }) => lane), expected);
  for (const lane of song.lanes) {
    assert.deepEqual(lane.controlIds, [...new Set(lane.controlIds)].sort((a, b) => order.indexOf(a) - order.indexOf(b)));
  }
  for (const [barIndex, bar] of song.bars.entries()) {
    tally.bars++;
    const originalBar = original.bars[barIndex];
    const {cells, controls, ...barMeta} = bar;
    const {cells: originalCells, ...originalMeta} = originalBar;
    assert.deepEqual(barMeta, originalMeta);
    assert.equal(cells.length, song.lanes.length);
    for (const [index, lane] of voices.entries()) {
      const before = originalCells[original.lanes.findIndex(candidate => candidate.id === lane.id)];
      assert.deepEqual(cells[index], before);
      if (before) tally.voiceCells++;
    }
    const matches = Object.entries(controls).flatMap(([laneId, entries]) => {
      const lane = song.lanes.find(candidate => candidate.id === laneId);
      assert.ok(lane);
      return entries.map(entry => {
        assert.ok(lane.controlIds.includes(entry.id));
        if (entry.window) {
          assert.ok(entry.window.from >= 0 && entry.window.from < entry.window.to && entry.window.to <= bar.counts);
          tally.explicitWindows++;
        }
        return entry;
      });
    });
    const expectedCells = originalCells.filter((cell, index) => cell && original.lanes[index].kind === 'control');
    assert.deepEqual([...new Set(matches.map(entry => entry.address))].sort(), expectedCells.map(cell => cell.address).sort());
    for (const cell of expectedCells) {
      const entries = matches.filter(entry => entry.address === cell.address);
      tally.controlCells++;
      const compareMark = (a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b));
      assert.deepEqual(entries.flatMap(entry => entry.marks).sort(compareMark), [...cell.marks].sort(compareMark));
      tally.marks += cell.marks.length;
      for (const { id, marks, window, ...entry } of entries) {
        const { marks: originalMarks, ...old } = cell;
        assert.deepEqual(entry, old);
      }
    }
  }
}
const song = id => rendered.songs.find(song => song.id === id);
const lane = (id, label) => song(id).lanes.find(lane => lane.label === label);
assert.ok(lane(102, 'Guitar').controlIds.includes('L2'));
assert.ok(lane(102, 'Vocals').controlIds.includes('R1'));
assert.ok(lane(102, 'When Day Becomes').controlIds.includes('R1'));
assert.deepEqual(lane(103, 'Pad Synth').controlIds, ['L2', 'L1', 'R1', 'R2']);
assert.equal(song(103).bars.find(bar => bar.column === 'Q').controls[lane(103, 'Pad Synth').id][0].marks.length, 8);
assert.match(song(101).bars.find(bar => bar.label === '13').cells[0].text, /^Walking up to me expecting/);
assert.equal(song(106).bars.find(bar => bar.label === '10').section, 'Lead-in');
assert.equal(song(106).bars.find(bar => bar.label === '11').section, 'Intro 2');
for (const id of [111, 112]) {
  assert.equal(song(id).meter, '6/8');
  assert.ok(song(id).bars.every(bar => bar.counts === 0 || bar.counts === 6));
}
process.stdout.write(JSON.stringify(tally) + '\n');
