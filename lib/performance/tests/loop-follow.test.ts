import test from 'node:test';
import assert from 'node:assert/strict';
import { compileSheetsSong, decodeCompiledSong, inspectCompiledSong } from '../compiled-song.js';
import { readMusicXmlSong, writeMusicXmlSong } from '../musicxml-song.js';
import { importSheetMusicXml } from '../sheet-musicxml.js';
import { terseCaptureInput } from './fixtures/terse-capture.js';

function loopFollowInput() {
  const { source, mapping } = terseCaptureInput();
  const values = source.values.map(row => [...row]);
  const control = mapping.controls[2];
  const barRow = values[mapping.barRow - 1];
  barRow.splice(1, 0, 'Lead-in');
  barRow[2] = 'Lead-in';
  for (const other of mapping.controls) values[other.cueRow - 1].fill('');
  values[control.cueRow - 1].splice(0, 9,
    'L1', 'follow', 'r(roll)4&', '', 'c(roll)b~1..2^&', '', 'x(roll)b+r(straight)4&', '', 'cx(straight)b~1..2^&+p(roll)b');
  values[control.arrangementRow - 1].splice(3, 10, '!', '!', "!'", "!'", '-', '-', "!'", "-'", "-'", '');
  return {
    source: { ...source, range: 'A1:M24', values },
    mapping: { ...mapping, leadInColumn: 3, controls: [control], sourceBindings: [],
      capturePolicies: [{ voiceId: control.voiceId, retention: 'variant' as const, gain: 1 }] },
  };
}

test('bare follow matches named loop bodies and only switches on written downbeat changes', async () => {
  const { source, mapping } = loopFollowInput();
  const { xml } = await importSheetMusicXml({ source, mapping });
  const { song, report } = await readMusicXmlSong(xml);
  assert(song.executable, JSON.stringify(song.diagnostics));
  const [track] = song.loopFollowTracks ?? [];
  assert.equal(track.source.a1, 'B20');
  assert.match(inspectCompiledSong(song), /LOOP FOLLOW\tB20\tfollow\tguitar\t5 events/);
  assert.equal(song.chart.leadInCues.L1, 'r(roll)4&');
  const names = new Map(song.selections.map(selection =>
    [selection.id, song.takes.find(take => take.id === selection.takeIds[0])?.sourceName]));
  assert.deepEqual(track.events.map(event => [event.at, event.selectionId && names.get(event.selectionId)]), [
    [{ bar: 3, beat: 0 }, 'roll'],
    [{ bar: 5, beat: 0 }, null],
    [{ bar: 7, beat: 0 }, 'roll'],
    [{ bar: 8, beat: 0 }, 'straight'],
    [{ bar: 10, beat: 0 }, null],
  ]);
  const restart = song.cues.find(cue => cue.kind === 'play');
  assert.equal(restart?.sourceName, 'roll');
  assert.deepEqual(restart?.execution, { kind: 'next-bar' });

  const standalone = await readMusicXmlSong(await writeMusicXmlSong({ song, report }));
  assert.equal(standalone.source, null);
  assert.deepEqual(standalone.song.loopFollowTracks, song.loopFollowTracks);
  const [first, ...others] = track.events;
  assert.throws(() => decodeCompiledSong({ ...song, loopFollowTracks: [{ ...track, events: [
    { ...first, at: { ...first.at, bar: 2 } }, ...others,
  ] }] }), /Invalid compiled loop follow event/);
});

test('bare follow reports early, unknown, and ambiguous sampled marks at their source cells', async () => {
  const { source, mapping } = loopFollowInput();
  source.values[11][5] = "-'";
  source.values[11][9] = "?'";
  source.values[11][10] = "!' -'";
  const blocked = await compileSheetsSong(source, mapping);
  assert.equal(blocked.executable, false);
  assert.deepEqual(blocked.diagnostics.filter(issue => issue.code === 'loop-follow-variant').map(issue => issue.source.a1),
    ['F12', 'J12', 'K12']);
});

test('bare follow rejects a manual switch that disagrees with a continuing voice mark', async () => {
  const { source, mapping } = loopFollowInput();
  source.values[19][11] = '1p(roll)';
  const blocked = await compileSheetsSong(source, mapping);
  assert.equal(blocked.executable, false);
  assert(blocked.diagnostics.some(issue => issue.code === 'loop-follow-cue' && issue.source.a1 === 'L20'));
});

test('an ordinary commit can hand off to bare follow on the same downbeat', async () => {
  const { source, mapping } = loopFollowInput();
  source.values[19][2] = 'r(roll)b';
  source.values[19][4] = 'c(roll)b';
  const song = await compileSheetsSong(source, mapping);
  assert(song.executable, JSON.stringify(song.diagnostics));
  assert.equal(song.selections[0].window.kind, 'full');
  const first = song.loopFollowTracks?.[0].events[0];
  assert.deepEqual(first, { at: { bar: 3, beat: 0 }, selectionId: song.selections[0].id });

  source.values[11][5] = '!';
  const blocked = await compileSheetsSong(source, mapping);
  assert.equal(blocked.executable, false);
  assert(blocked.diagnostics.some(issue => issue.code === 'loop-follow-cue' && issue.source.a1 === 'E20'));
});
