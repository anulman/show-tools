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

const oldScoreFile = process.argv[4];
const current = score.songs.find(song => song.live?.songId === 'someone-great');
assert(current);
const sweep = current.lanes.find(lane => lane.label === 'Sweep Synth');
const glockenspiel = current.lanes.find(lane => lane.label === 'Glockenspiel');
assert(sweep && glockenspiel);
const oldScore = oldScoreFile ? JSON.parse(await readFile(oldScoreFile, 'utf8')) : structuredClone(score);
const old = oldScore.songs.find(song => song.id === current.id);
if (!oldScoreFile) {
  old.live.chartVersion = '1'.repeat(64);
  const first = old.bars.find(bar => bar.column === 'B');
  first.controls[sweep.id] = [{ id: 'R2', address: 'B23', text: 'follow', marks: [] }];
}
assert.notEqual(old.live.chartVersion, current.live.chartVersion);

function deskFrame(song, revision) {
  const { songId, spreadsheetId, leadInColumn, columns, chartVersion } = song.live;
  const chart = { sheetId: song.id, spreadsheetId, leadInColumn, beatsPerBar: song.beats,
    bars: columns.map(column => ({ column })) };
  return 'data: ' + JSON.stringify({ type: 'desk', chartVersion, view: {
    serverEpoch: 'fixture-gateway', revision: String(revision), song: { id: songId, chart, practice: { startBar: 1 } }, audio: { kind: 'off' },
  } }) + '\n\n';
}

const connected = await chromium.launch({ executablePath: process.env.RUNWAY_CHROME, headless: true });
try {
  const page = await connected.newPage({ viewport: { width: 1440, height: 840 } });
  const errors = [];
  const requests = [];
  const delayedScore = structuredClone(oldScore);
  const delayedSong = delayedScore.songs.find(song => song.id === current.id);
  delayedSong.live.chartVersion = '2'.repeat(64);
  let seeDelayedRead;
  const requestedDelay = new Promise(resolve => { seeDelayedRead = resolve; });
  let replyToDelayedRead;
  const delayedReply = new Promise(resolve => { replyToDelayedRead = resolve; });
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(({ origin, key, initial }) => {
    localStorage.setItem('show-tools-hardware-key:' + origin + '/api/session', key);
    const browserFetch = window.fetch;
    window.fetch = (input, init) => {
      if (!String(input).startsWith(origin + '/api/events?')) return browserFetch(input, init);
      if (init.headers.Authorization !== 'Bearer ' + key || init.headers['X-Session-Id'] !== 'test-session')
        throw new Error('Unauthenticated fixture event request');
      window.fixtureFeedCount = (window.fixtureFeedCount ?? 0) + 1;
      const body = new ReadableStream({
        start(stream) {
          const encoder = new TextEncoder();
          window.fixtureDeskFrame = frame => stream.enqueue(encoder.encode(frame));
          window.fixtureDeskFrame(initial);
          const heartbeat = setInterval(() => window.fixtureDeskFrame(': heartbeat\n\n'), 1000);
          init.signal.addEventListener('abort', () => {
            clearInterval(heartbeat);
            stream.close();
          }, { once: true });
        },
      });
      return Promise.resolve(new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }));
    };
  }, { origin, key, initial: deskFrame(old, 1) });
  await page.route(origin + '/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === '/runway/') return route.fulfill({ contentType: 'text/html', body: pageHtml });
    if (url.pathname === '/runway/client.js') return route.fulfill({ contentType: 'text/javascript', body: script });
    assert.equal(request.method(), 'GET');
    assert.equal(request.headers().authorization, 'Bearer ' + key);
    if (url.pathname === '/api/runway/score') {
      const version = url.searchParams.get('chartVersion');
      requests.push(version);
      if (version === delayedSong.live.chartVersion) {
        seeDelayedRead();
        await delayedReply;
        await route.fulfill({ json: delayedScore }).catch(() => {});
        return;
      }
      if (requests.length <= 2) return route.fulfill({ json: oldScore });
      if (requests.length <= 4) return route.fulfill({ status: 503, json: { error: 'Fixture score unavailable' } });
      return route.fulfill({ json: score });
    }
    if (url.pathname === '/api/session') return route.fulfill({ json: { sessionId: 'test-session' } });
    throw new Error('Unexpected request ' + request.url());
  });
  await page.goto(origin + '/runway/');
  await page.waitForFunction(id => document.querySelector('#song').value === String(id), old.id);
  const arm = page.locator(`.rs-control[data-lane="${sweep.id}"][data-control="R2"] [data-source-cell="B23"]`);
  assert.equal(await arm.first().getAttribute('data-written-cue'), 'follow');
  const newer = deskFrame(current, 2);
  await page.evaluate(frame => {
    for (let repetition = 0; repetition < 8; repetition++) window.fixtureDeskFrame(frame);
  }, newer);
  await page.waitForFunction(() => document.querySelector('#runway-status').textContent.includes('does not match'));
  await arm.and(page.locator('[data-written-cue="r(low)4a"]')).waitFor({ state: 'visible', timeout: 10000 });
  const navigateTo = column => page.evaluate(column => window.runwayUpdate({ sheetId: 108, column, beat: 0, playing: false }), column);
  assert(await navigateTo(50));
  await page.locator(`.rs-voice[data-lane="${glockenspiel.id}"] .rs-voice-hit[data-source-cell="AX17"][data-count="4&"]`).waitFor({ state: 'visible', timeout: 4000 });
  await page.locator(`.rs-control[data-lane="${glockenspiel.id}"][data-control="Phone"] .rs-button-hit[data-source-cell="AX26"][data-count="4&"]`).waitFor({ state: 'visible', timeout: 4000 });
  assert(await navigateTo(6));
  await page.locator(`.rs-control[data-lane="${sweep.id}"][data-control="R2"] .rs-execution[data-source-cell="F23"][data-count="4a"][data-written-cue="c(low)4a"]`).waitFor({ state: 'visible' });
  const publish = (song, revision) => page.evaluate(frame => window.fixtureDeskFrame(frame), deskFrame(song, revision));
  await publish(old, 1);
  assert.equal(await page.locator('#runway-status').textContent(), '');
  await publish(delayedSong, 3);
  await Promise.race([requestedDelay, page.waitForTimeout(3000).then(() => assert.fail('Runway did not request the delayed score'))]);
  await publish(current, 4);
  await page.waitForFunction(() => document.querySelector('#runway-status').textContent === '');
  replyToDelayedRead();
  await arm.and(page.locator('[data-written-cue="r(low)4a"]')).waitFor({ state: 'visible', timeout: 4000 });
  assert.equal(await page.evaluate(() => window.fixtureFeedCount), 1);
  assert.deepEqual(requests, [null, ...Array(4).fill(current.live.chartVersion), delayedSong.live.chartVersion]);
  assert.deepEqual(errors, []);
  console.log('Open Runway updated Someone Great, retained one event stream, and rendered Glockenspiel and the new R2 Sweep cues.');
} finally {
  await connected.close();
}
