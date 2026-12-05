import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readArrangementRhythm } from '../lib/performance/arrangement-rhythm.js';
import { decodeCompiledSong, type CompiledSong } from '../lib/performance/compiled-song.js';
import { verifyExternalSampleAsset } from '../lib/performance/external-assets.js';
import { PITCHED_MOTION_SLOT } from '../lib/performance/motion-instruments.js';
import { readMusicXmlSong, writeMusicXmlSong } from '../lib/performance/musicxml-song.js';
import { importSheetMusicXml } from '../lib/performance/sheet-musicxml.js';
import { decodeSongSource } from '../lib/performance/song-source.js';

const [input, bindings, sampleDirectory, output, ...extra] = process.argv.slice(2);
if (!input || !bindings || !sampleDirectory || !output || extra.length)
  throw new Error('Usage: prepare-someone-great SOURCE.json MAPPING.json SAMPLE_DIR NEW.musicxml');

const source = decodeSongSource(JSON.parse(await readFile(input, 'utf8')));
if (source.sheetId !== 108 || source.sheetName !== '08 Someone Great' || source.values[16]?.[0] !== 'AF - Glockenspiel')
  throw new Error('Supply the Someone Great worksheet with AF - Glockenspiel in row 17.');
const mapping: unknown = JSON.parse(await readFile(bindings, 'utf8'));
const { xml } = await importSheetMusicXml({ source, mapping });
const { song, report, source: archive, mapping: archiveMapping, voices } = await readMusicXmlSong(xml);
if (song.id !== 'someone-great' || !song.executable || !archive || !archiveMapping)
  throw new Error(song.diagnostics.map(issue => `${issue.source.a1}: ${issue.message}`).join('\n'));

const pitchNames = 'C C# D D# E F F# G G# A A# B'.split(' ');
const hits = song.chart.bars.flatMap(({ bar, column }) => {
  const text = source.values[16]?.[column - 1]?.trim();
  if (!text) return [];
  const pitches: number[] = [];
  const rhythm = text.replace(/\(([A-G]#?)([0-8])\)/g, (_, name: string, octave: string) => {
    pitches.push(12 * (Number(octave) + 4) + pitchNames.indexOf(name));
    return '';
  });
  const reading = readArrangementRhythm(rhythm, 4);
  if (reading.kind !== 'hits' || reading.offsets.length !== pitches.length)
    throw new Error(`Glockenspiel measure ${bar} has unmatched pitches or invalid counts: ${text}`);
  return reading.offsets.map((beat, index) => ({ count: (bar - 1) * 4 + beat, midi: pitches[index] }));
});
if (!hits.length) throw new Error('The Glockenspiel row needs at least one pitched strike.');
const point = (count: number) => ({ bar: Math.floor(count / 4) + 1, beat: count % 4 });
const maxDistance = 3 / 8;
const windows = new Map<number, { begin: ReturnType<typeof point>; end: ReturnType<typeof point> }[]>();
for (const [index, { count, midi }] of hits.entries()) {
  const previous = hits[index - 1]?.count ?? -Infinity;
  const next = hits[index + 1]?.count ?? Infinity;
  const begin = Math.max(0, count - maxDistance, (previous + count) / 2);
  const end = Math.min(song.chart.bars.length * 4, count + maxDistance, (count + next) / 2);
  const list = windows.get(midi) ?? [];
  list.push({ begin: point(begin), end: point(end) });
  windows.set(midi, list);
}
if (windows.size > PITCHED_MOTION_SLOT) throw new Error('The chart exceeds the 63 external sample slots.');

type Sample = { midi: number; sha256: string; rootFile: string; shiftCents: number };
function isSample(value: unknown): value is Sample {
  return typeof value === 'object' && value !== null
    && 'midi' in value && typeof value.midi === 'number' && Number.isSafeInteger(value.midi)
    && 'sha256' in value && typeof value.sha256 === 'string' && /^[a-f0-9]{64}$/.test(value.sha256)
    && 'rootFile' in value && typeof value.rootFile === 'string' && /^[\w#]+\.wav$/.test(value.rootFile)
    && 'shiftCents' in value && typeof value.shiftCents === 'number' && Number.isFinite(value.shiftCents);
}
const manifest: unknown = JSON.parse(await readFile(join(sampleDirectory, 'glockenspiel-manifest.json'), 'utf8'));
if (typeof manifest !== 'object' || !manifest || !('samples' in manifest) || !Array.isArray(manifest.samples)
  || !manifest.samples.every(isSample)) throw new Error('Invalid glockenspiel sample manifest.');
const roots = new Map(manifest.samples.map(sample => [sample.midi, sample]));
const prepared = await Promise.all([...windows.entries()].sort(([a], [b]) => a - b).map(async ([midi, ranges], slot) => {
  const root = roots.get(midi);
  if (!root) throw new Error(`No prepared glockenspiel sample for MIDI ${midi}`);
  const bytes = await readFile(join(sampleDirectory, `glockenspiel-note-${String(midi).padStart(3, '0')}.wav`));
  const asset = {
    uri: `data:audio/wav;base64,${bytes.toString('base64')}`, sha256: root.sha256,
    license: {
      id: 'CC0-1.0', url: 'https://creativecommons.org/publicdomain/zero/1.0/',
      source: `https://github.com/sgossner/VCSL/blob/v1.2.2-RC/Idiophones/Struck%20Idiophones/Glockenspiel/${encodeURIComponent(root.rootFile)}`,
      author: 'Versilian Studios', title: root.rootFile,
      preparation: `MIDI ${midi}; pitch shifted ${root.shiftCents} cents from measured root, mono PCM with tapered release.`,
    },
  };
  await verifyExternalSampleAsset(asset);
  const [first, ...additionalWindows] = ranges;
  return { slot, voiceId: 'glockenspiel', ...first, additionalWindows, asset };
}));
const externalSamples: CompiledSong['externalSamples'] = [
  ...prepared,
  { slot: PITCHED_MOTION_SLOT, voiceId: 'glockenspiel', begin: point(Math.max(0, hits[0].count - maxDistance)),
    end: point(Math.min(song.chart.bars.length * 4, hits.at(-1)!.count + maxDistance)) },
];
const compiled = decodeCompiledSong({ ...song, externalSamples });
const result = await writeMusicXmlSong({ song: compiled, report, source: archive, mapping: archiveMapping, voices: voices ?? undefined });
const verified = await readMusicXmlSong(result);
if (verified.song.externalSamples?.length !== externalSamples.length)
  throw new Error('The MusicXML roundtrip lost Glockenspiel bindings.');
await writeFile(output, result, { flag: 'wx' });
console.log(JSON.stringify({ hits: hits.length, pitches: windows.size, bytes: Buffer.byteLength(result),
  sha256: createHash('sha256').update(result).digest('hex') }));
