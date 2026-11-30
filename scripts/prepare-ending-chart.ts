import { readFile, writeFile } from 'node:fs/promises';
import { decodeCompiledSong, type SongMapping } from '../lib/performance/compiled-song.js';
import { verifyExternalSampleAsset } from '../lib/performance/external-assets.js';
import { MOTION_INSTRUMENTS } from '../lib/performance/motion-instruments.js';
import { readMusicXmlSong, writeMusicXmlSong } from '../lib/performance/musicxml-song.js';
import { importSheetMusicXml } from '../lib/performance/sheet-musicxml.js';
import { decodeSongSource } from '../lib/performance/song-source.js';

const [input, output, ...extra] = process.argv.slice(2);
if (!input || !output || extra.length) throw new Error('Usage: prepare-ending-chart SOURCE.json NEW.musicxml');
const source = decodeSongSource(JSON.parse(await readFile(input, 'utf8')));
const christmas = source.sheetId === 111 && source.sheetName === '11 Christmas';
const newYork = source.sheetId === 112 && source.sheetName === '12 New York';
if (!christmas && !newYork) throw new Error('Supply the frozen Christmas or New York worksheet.');
const songId = christmas ? 'christmas' : 'new-york';
const barRow = source.values[6];
const tempoColumn = barRow.findIndex((label, index) => {
  const tempo = Number(source.values[8]?.[index]);
  return /^(?:[1-9][0-9]*|0\.[1-9][0-9]*)\*?$/.test(label) && Number.isFinite(tempo) && tempo > 0;
});
if (tempoColumn < 0) throw new Error('The worksheet needs an initial numeric Local BPM in a bar.');
function columnName(index: number): string {
  return index < 26 ? String.fromCharCode(65 + index) : columnName(Math.floor(index / 26) - 1) + columnName(index % 26);
}
const mapping: SongMapping = {
  mappingVersion: 6, notationVersion: 'terse-v2', songId, spreadsheetId: source.spreadsheetId,
  sheetId: source.sheetId, sheetName: source.sheetName, titleCell: 'B1', bpmCell: `${columnName(tempoColumn)}9`, bpmUnit: 'quarter',
  sectionRow: 6, barRow: 7, leadInColumn: 2, startBar: 1, endBar: christmas ? 104 : 156,
  meter: { numerator: 6, denominator: 8 }, controls: [], capturePolicies: [], cueWindow: { earlyMs: 25, lateMs: 25, ties: 'reject' },
  layerGroups: [], variantRules: [], variantReuses: [], overrides: [], liveParts: [{ id: 'vocals', labelCell: 'A10', role: 'default-live' }],
  deferredRows: christmas ? [{ row: 25, reason: 'Phone figures describe the manual Sleigh bells part and mark its eligible bars.' }] : [],
  ...(christmas ? {
    prelude: ['0.1', '0.2', '0.3', '0.4'].map(label => ({ label, counts: 6 })),
    tail: { barCell: 'DG7' },
  } : {}),
};
const { xml } = await importSheetMusicXml({ source, mapping });
const document = await readMusicXmlSong(xml);
const { song, report, voices } = document;
if (!song.executable) throw new Error(song.diagnostics.map(issue => `${issue.source.a1} ${issue.message}`).join('\n'));
if (!christmas) await writeFile(output, xml, { flag: 'wx' });
else {
  if (source.values[24]?.[0] !== 'Phone' || source.notes.A25?.trim() !== 'AF - Sleigh Bells')
    throw new Error('Christmas Phone row needs the approved AF - Sleigh Bells instrument mapping.');
  const instrument = MOTION_INSTRUMENTS.find(entry => entry.id === 'sleigh-bells');
  if (!instrument) throw new Error('The Sleigh bells instrument is unavailable.');
  const mappedColumns = new Set(song.chart.bars.map(bar => bar.column));
  const unbound = source.values[24].findIndex((text, index) => index > 0 && text.trim() && !mappedColumns.has(index + 1));
  if (unbound >= 0) throw new Error(`Phone cue ${columnName(unbound)}25 has no playable bar.`);
  const spans: { begin: { bar: number; beat: number }; end: { bar: number; beat: number } }[] = [];
  for (const bar of song.chart.bars) {
    if (!source.values[24][bar.column - 1]?.trim()) continue;
    const previous = spans.at(-1);
    const end = { bar: bar.bar + 1, beat: 0 };
    if (previous?.end.bar === bar.bar) previous.end = end;
    else spans.push({ begin: { bar: bar.bar, beat: 0 }, end });
  }
  const [first, ...additionalWindows] = spans;
  if (!first) throw new Error('Christmas Phone row needs a playable bar.');
  const externalSamples = await Promise.all(instrument.samples.map(async ({ file, ...metadata }, slot) => {
    const bytes = await readFile(new URL(`../assets/instruments/motion/${file}`, import.meta.url));
    const asset = { ...metadata, uri: `data:audio/wav;base64,${bytes.toString('base64')}` };
    await verifyExternalSampleAsset(asset);
    return { voiceId: instrument.id, slot, asset, ...first, additionalWindows };
  }));
  const compiled = decodeCompiledSong({ ...song, externalSamples });
  const result = await writeMusicXmlSong({ song: compiled, report, source, mapping, voices: voices ?? undefined });
  await writeFile(output, result, { flag: 'wx' });
}
