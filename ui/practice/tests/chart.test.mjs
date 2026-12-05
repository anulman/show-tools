import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { importSheetChart, columnName } from '../../../lib/performance/chart.js';

const source = JSON.parse(await readFile(new URL('../../../songs/dance-yrself-clean.chart.json', import.meta.url)));
const chart = importSheetChart(source);

test('real chart maps bars and sections to their actual sheet columns', () => {
  assert.equal(chart.bpm, 98);
  assert.equal(chart.bars.length, 218);
  assert.equal(chart.bars[0].column, 3);
  assert.equal(chart.bars[12].section, 'Verse A1');
  assert.equal(chart.bars[76].section, 'Intro B1');
  assert.equal(chart.bars[217].partial, true);
  assert.equal(chart.bars[1].cues.R1, 'cb');
  assert.equal(chart.bars[10].cues.R2, 'x');
  assert.equal(columnName(chart.leadInColumn), 'B');
  assert.equal(columnName(chart.bars[76].column), 'CA');
  assert.equal(columnName(222), 'HN');
  assert.throws(() => columnName(0));
});
