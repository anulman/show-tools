import assert from 'node:assert/strict';
import test from 'node:test';
import { encodeCompiledProgram } from '../compiled-native.js';
import { compileSheetsSong, decodeCompiledSong, type SongMapping } from '../compiled-song.js';
import { prepareDeclaredExternalAssets } from '../external-assets.js';
import { readMusicXmlSong, writeMusicXmlSong } from '../musicxml-song.js';
import { importSheetMusicXml } from '../sheet-musicxml.js';
import { PF } from '../wasm-abi.js';
import { externalWavFixture } from './fixtures/external-asset.js';
import { terseCaptureInput } from './fixtures/terse-capture.js';

function sixEightInput() {
  const { source, mapping } = terseCaptureInput();
  const values = source.values.map(row => row.slice(0, 8));
  values[3][2] = 'Intro';
  values[4] = ['Bar', 'Lead-in', '1', '2', '3', '4', 'Tail', 'Tail'];
  values[9][0] = 'AF - Vocals';
  for (const control of mapping.controls) values[control.cueRow - 1] = [control.buttonId];
  return {
    source: { ...source, range: 'A1:H24', values },
    mapping: {
      ...mapping, endBar: 4, meter: { numerator: 6, denominator: 8 },
      controls: [], sourceBindings: [], capturePolicies: [],
      liveParts: [{ id: 'vocals', labelCell: 'A10', role: 'default-live' }],
    } satisfies SongMapping,
  };
}

test('a six-count live chart imports and encodes with zero pad mappings', async () => {
  const { xml } = await importSheetMusicXml(sixEightInput());
  const { song } = await readMusicXmlSong(xml);
  assert.equal(song.executable, true, JSON.stringify(song.diagnostics));
  assert.deepEqual(song.parts.map(part => part.id), ['vocals']);
  assert.deepEqual(song.voices, []);
  assert.deepEqual(song.cues, []);
  const packet = encodeCompiledProgram(song);
  assert.equal(packet.length, PF.COMPILED_HEADER_FIELDS);
  assert.equal(packet[2], 6);
  assert.equal(packet[4], 120);
});

test('a quarter-note reference preserves pace when a six-eight chart counts eighth notes', async () => {
  const { source, mapping } = sixEightInput();
  source.values[1][5] = '69.8';
  const { xml } = await importSheetMusicXml({ source, mapping: { ...mapping, bpmUnit: 'quarter' } });
  const { song, source: archived } = await readMusicXmlSong(xml);
  assert.equal(archived?.values[1][5], '69.8');
  assert.equal(song.chart.bpm, 139.6);
  assert.equal(encodeCompiledProgram(song)[4], 139.6);
});

test('an unbound pad with a written cue fails even outside the mapped range', async () => {
  const { source, mapping } = sixEightInput();
  source.values[17] = ['R1', '', '1p', '', '', '', '', '4p'];
  const song = await compileSheetsSong(source, {
    ...mapping, deferredRows: [{ row: 18, reason: 'Spurious deferral' }],
  });
  assert.equal(song.executable, false);
  assert.deepEqual(song.diagnostics.map(diagnostic => [diagnostic.code, diagnostic.source.a1]),
    [['unbound-control', 'C18'], ['unbound-control', 'H18']]);
});

test('zero-pad motion playback preserves one WAV and multiple disjoint windows through MusicXML', async () => {
  const { source, mapping } = sixEightInput();
  source.values[23] = ['Phone', '', '1!', '', '1 2 3 4 5 6', '', '1'];
  const { xml } = await importSheetMusicXml({ source, mapping: {
    ...mapping, tail: { barCell: 'G5' },
    deferredRows: [{ row: 24, reason: 'The phone performs manual motion cues from a prepared asset.' }],
  } });
  const { song, report } = await readMusicXmlSong(xml);
  assert.equal(song.executable, true, JSON.stringify(song.diagnostics));
  assert.deepEqual(song.chart.bars.map(({ column, label }) => [column, label]),
    [[3, '1'], [4, '2'], [5, '3'], [6, '4'], [7, 'Tail']]);
  const { asset, bytes } = externalWavFixture();
  const externalSamples = [{
    slot: 5, voiceId: 'sleigh-bells', asset, begin: { bar: 1, beat: 0 }, end: { bar: 2, beat: 0 },
    additionalWindows: [
      { begin: { bar: 3, beat: 0 }, end: { bar: 4, beat: 0 } },
      { begin: { bar: 5, beat: 0 }, end: { bar: 6, beat: 0 } },
    ],
  }];
  const restored = (await readMusicXmlSong(await writeMusicXmlSong({ song: { ...song, externalSamples }, report }))).song;
  assert.deepEqual(restored.externalSamples, externalSamples);
  const prepared = await prepareDeclaredExternalAssets(restored.externalSamples);
  assert.equal(prepared.length, 1);
  assert.deepEqual(Buffer.from(prepared[0].bytes), bytes);
  assert.deepEqual(Array.from(encodeCompiledProgram(restored).subarray(PF.COMPILED_HEADER_FIELDS)),
    [PF.COMPILED_EXTERNAL_MAGIC, 3, 5, 1, 0, 2, 0, 5, 3, 0, 4, 0, 5, 5, 0, 6, 0, PF.COMPILED_TAIL_MAGIC, 0, 5]);
  assert.throws(() => decodeCompiledSong({ ...song, externalSamples: [{
    ...externalSamples[0], additionalWindows: [{ begin: { bar: 1, beat: 1 }, end: { bar: 2, beat: 0 } }],
  }] }), /Invalid external sample chart window/);
});
