import { readFile, writeFile } from 'node:fs/promises';
import { decodeCompiledSong } from '../lib/performance/compiled-song.js';
import { MOTION_INSTRUMENTS } from '../lib/performance/motion-instruments.js';
import { readMusicXmlSong, writeMusicXmlSong } from '../lib/performance/musicxml-song.js';
import { verifyExternalSampleAsset } from '../lib/performance/external-assets.js';

const args = process.argv.slice(2);
if (args.length !== 6) {
  throw new Error('Usage: node --import tsx scripts/bind-motion-instrument.ts INPUT.musicxml NEW.musicxml INSTRUMENT FIRST_SLOT FIRST_BAR END_BAR_EXCLUSIVE');
}
const [input, output, id, rawSlot, rawBegin, rawEnd] = args;
const instrument = MOTION_INSTRUMENTS.find(entry => entry.id === id);
if (!instrument) throw new Error(`Unknown instrument ${id}. Choose ${MOTION_INSTRUMENTS.map(entry => entry.id).join(', ')}.`);
const [firstSlot, firstBar, endBar] = [rawSlot, rawBegin, rawEnd].map(Number);
if (![rawSlot, rawBegin, rawEnd].every(value => /^\d+$/.test(value))
  || ![firstSlot, firstBar, endBar].every(Number.isSafeInteger)
  || firstSlot + instrument.samples.length > 64 || firstBar < 1 || endBar <= firstBar) {
  throw new Error('Use contiguous sample slots in 0–63 and a nonempty positive bar range.');
}

const document = await readMusicXmlSong(await readFile(input, 'utf8'));
const { song, source, mapping, voices, report } = document;
if (!song.executable) throw new Error('Bind motion instruments to an executable chart.');
if (song.externalSamples?.some(sample => sample.voiceId === id)) {
  throw new Error(`The chart already has external sample bindings for ${instrument.name}.`);
}
const newBindings = await Promise.all(instrument.samples.map(async ({ file, ...metadata }, index) => {
  const bytes = await readFile(new URL(`../assets/instruments/motion/${file}`, import.meta.url));
  const asset = { ...metadata, uri: `data:audio/wav;base64,${bytes.toString('base64')}` };
  await verifyExternalSampleAsset(asset);
  return {
    voiceId: id, slot: firstSlot + index, asset,
    begin: { bar: firstBar, beat: 0 }, end: { bar: endBar, beat: 0 },
  };
}));
const next = decodeCompiledSong({ ...song, externalSamples: [...song.externalSamples ?? [], ...newBindings] });
const xml = await writeMusicXmlSong({ song: next, report, ...(source ? { source } : {}),
  ...(mapping === null ? {} : { mapping }), ...(voices ? { voices } : {}) });
await writeFile(output, xml, { flag: 'wx' });
process.stdout.write(`Bound ${instrument.name} in slots ${newBindings.map(binding => binding.slot).join(', ')}.\n`);
