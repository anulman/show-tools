import type { CellReading } from './musicxml-model.js';

export function readArrangementRhythm(text: string, counts: number): CellReading {
  if (!text.trim()) return { kind: 'blank' };
  const value = text.trim().replace(/'$/, '');
  let cursor = 0, anchor: number | null = null;
  const offsets: number[] = [];
  while (cursor < value.length) {
    const remaining = value.slice(cursor);
    const anchored = /^\(([1-9])\)/.exec(remaining);
    if (anchored) { anchor = Number(anchored[1]) - 1; cursor += anchored[0].length; continue; }
    const symbol = value[cursor++];
    if (/\s/.test(symbol)) continue;
    let offset: number;
    if (/^[1-9]$/.test(symbol)) {
      anchor = Number(symbol) - 1;
      offset = anchor;
    } else if (symbol === 'e' || symbol === '&' || symbol === 'a') {
      const fraction = symbol === 'e' ? .25 : symbol === '&' ? .5 : .75;
      if (anchor === null) anchor = 0;
      offset = anchor + fraction;
      while (offset <= (offsets.at(-1) ?? -1)) { anchor++; offset = anchor + fraction; }
    } else return { kind: 'text', text, reason: 'Preserved literally: lyric, activity, visual emphasis or span; no note attacks inferred.' };
    if (offset >= counts || offset <= (offsets.at(-1) ?? -1)) {
      return { kind: 'text', text, reason: 'Rhythm is outside the measure or not strictly increasing; no note attacks inferred.' };
    }
    offsets.push(offset);
  }
  return offsets.length ? { kind: 'hits', offsets, sampled: text.trim().endsWith("'") }
    : { kind: 'text', text, reason: 'No explicit attacks; preserved literally.' };
}
