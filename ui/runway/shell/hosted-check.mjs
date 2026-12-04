import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
const { chromium } = await import(process.env.RUNWAY_PLAYWRIGHT ?? 'playwright');
const [site, scoreFile] = process.argv.slice(2);
const score = JSON.parse(await readFile(scoreFile, 'utf8'));
const pageHtml = await readFile(join(site, 'index.html'), 'utf8');
const script = await readFile(join(site, 'client.js'), 'utf8');
const origin = 'https://runway.example';
const key = 'fixture-only-key';
const song = score.songs.find(song => song.id === 103);
const { songId, spreadsheetId, leadInColumn, columns, chartVersion } = song.live;
assert(!pageHtml.includes(spreadsheetId));

const browser = await chromium.launch({ executablePath: process.env.RUNWAY_CHROME, headless: true });
try {
  for (const width of [390, 768, 1440]) {
    const page = await browser.newPage({ viewport: { width, height: 780 } });
    const errors = [];
    const methods = [];
    page.on('pageerror', error => errors.push(error.message));
    if (width !== 390) {
      await page.addInitScript(({ origin, key }) =>
        localStorage.setItem('show-tools-hardware-key:' + origin + '/api/session', key), { key, origin });
    }
    await page.route(origin + '/**', async route => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      methods.push([request.method(), path]);
      if (path === '/runway/') return route.fulfill({ contentType: 'text/html', body: pageHtml });
      if (path === '/runway/client.js') return route.fulfill({ contentType: 'text/javascript', body: script });
      assert.equal(request.headers().authorization, 'Bearer ' + key);
      if (path === '/api/runway/score') return route.fulfill({ json: score });
      if (path === '/api/session') return route.fulfill({ json: { sessionId: 'test-session' } });
      if (path === '/api/events') {
        assert.equal(request.headers()['x-session-id'], 'test-session');
        assert.equal(new URL(request.url()).searchParams.get('runway'), '1');
        const map = columns;
        const chart = { sheetId: song.id, spreadsheetId, leadInColumn, beatsPerBar: song.beats,
          bars: map.map(column => ({ column })) };
        const view = { serverEpoch: 'fixture-gateway', revision: '1', song: { id: songId, chart, practice: { startBar: 1 } }, audio: { kind: 'off' } };
        return route.fulfill({ contentType: 'text/event-stream', body: 'data: ' + JSON.stringify({ type: 'desk', view, chartVersion: width === 1440 ? 'different-chart-version' : chartVersion }) + '\n\n' });
      }
      throw new Error('Unexpected request ' + path);
    });
    await page.goto(origin + '/runway/');
    if (width === 390) {
      assert(await page.getByRole('button', { name: 'Connect' }).isVisible());
      page.once('dialog', dialog => dialog.accept(key));
      await page.getByRole('button', { name: 'Connect' }).click();
    }
    await page.waitForFunction(() =>
      document.querySelector('#stage').dataset.clock === 'ready' ||
      document.querySelector('#runway-status').textContent === 'Runway chart does not match the loaded Desk chart' ||
      document.querySelector('#runway-status').textContent === 'Reconnecting…');
    if (width === 1440) assert.notEqual(await page.locator('#song').inputValue(), String(song.id));
    else assert.equal(await page.locator('#song').inputValue(), String(song.id));
    assert(await page.evaluate(() => document.documentElement.scrollHeight <= innerHeight));
    assert.deepEqual(methods.filter(([, path]) => path.startsWith('/api/')).slice(0, 3).map(([, path]) => path),
      ['/api/runway/score', '/api/session', '/api/events']);
    assert(methods.every(([method]) => method === 'GET'));
    assert.deepEqual(errors, []);
    await page.close();
  }
} finally {
  await browser.close();
}
