import { mkdir } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
const { chromium } = await import(process.env.RUNWAY_PLAYWRIGHT ?? 'playwright');
const [html, frames] = process.argv.slice(2);
await mkdir(frames, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.RUNWAY_CHROME, headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1080, height: 800 } });
  await page.clock.install({ time: new Date('2026-01-01T00:00:00Z') });
  await page.goto(pathToFileURL(html).href + '?song=101&bar=12');
  const pulses = await page.$eval('#score', element => {
    const song = JSON.parse(element.textContent).songs.find(s => s.id === 101);
    return ['12', '13'].flatMap(label => Array.from({ length: 4 }, (_, beat) => ({
      sheetId: 101, column: song.bars.find(bar => bar.label === label).column, beat,
      bpm: 90, playing: true,
    }))).slice(2);
  });
  let index = 0;
  for (const position of pulses) {
    await page.evaluate(position => window.runwayUpdate(position), position);
    for (let frame = 0; frame < 15; frame++) {
      await page.clock.runFor(44);
      await page.screenshot({ path: frames + '/' + String(index++).padStart(3,'0') + '.png' });
    }
  }
} finally {
  await browser.close();
}
