import { createHardwareAuth, HardwareKeyRejectedError } from '../../practice/hardware-auth.js';
import { deskObserver, id, record, type DeskSong, type RunwayUpdate } from '../clock/observer.ts';

type LiveChart = {
  songId: string;
  spreadsheetId: string;
  leadInColumn: number;
  columns: number[];
  chartVersion: string;
};
type Score = { songs: { id: number; beats: number; live?: LiveChart }[] };

declare global {
  interface Window {
    runwayUpdate(update: RunwayUpdate): boolean;
    mountRunway(score: Score): void;
  }
}

const sessionUrl = new URL('/api/session', location.href);
const auth = createHardwareAuth({ endpoint: sessionUrl.href });
const status = document.querySelector<HTMLElement>('#runway-status')!;
const connectButton = document.querySelector<HTMLButtonElement>('#runway-connect')!;
const lifetime = new AbortController();
addEventListener('pagehide', () => lifetime.abort(), { once: true });
addEventListener('pageshow', event => { if (event.persisted) location.reload(); });

let score: Score | undefined;
let scoreTag: string | null = null;

function show(message: string, showButton = false) {
  if (status.textContent !== message) status.textContent = message;
  connectButton.hidden = !showButton;
}

async function get(path: URL, key: string, signal: AbortSignal, headers: Record<string, string> = {}) {
  const response = await fetch(path, {
    redirect: 'error', cache: 'no-store', signal,
    headers: { Authorization: 'Bearer ' + key, ...headers },
  });
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    if (response.status === 401) throw new HardwareKeyRejectedError();
    throw new Error('Desk connection failed (' + response.status + ')');
  }
  return response;
}

async function readScore(key: string, signal: AbortSignal, version?: string) {
  const path = new URL('/api/runway/score', sessionUrl);
  if (version !== undefined) path.searchParams.set('chartVersion', version);
  const response = await get(path, key, signal);
  const etag = response.headers.get('etag');
  if (score && etag !== null && etag === scoreTag) {
    void response.body?.cancel().catch(() => {});
    return { data: score, etag };
  }
  const data: Score = await response.json();
  if (!Array.isArray(data.songs) || !data.songs.length) throw new Error('The Runway score is empty');
  return { data, etag };
}

function mountScore({ data, etag }: Awaited<ReturnType<typeof readScore>>) {
  if (data !== score) window.mountRunway(data);
  score = data;
  scoreTag = etag;
}

async function openFeed(key: string, signal: AbortSignal) {
  const initial = await readScore(key, signal);
  signal.throwIfAborted();
  mountScore(initial);
  const bootstrap = await get(sessionUrl, key, signal);
  const sessionId = id(record(await bootstrap.json()).sessionId);
  const feed = await get(new URL('/api/events?runway=1', sessionUrl), key, signal, { 'X-Session-Id': sessionId });
  if (!feed.body || !feed.headers.get('content-type')?.startsWith('text/event-stream')) {
    void feed.body?.cancel().catch(() => {});
    throw new Error('The Desk did not provide its event feed');
  }
  return { body: feed.body, key };
}

function chartMatches(data: Score | undefined, chart: DeskSong, chartVersion: unknown) {
  const candidate = data?.songs.find(song => song.id === chart.sheetId);
  const map = candidate?.live;
  return map !== undefined && candidate?.beats === chart.beatsPerBar &&
    typeof chartVersion === 'string' && map.chartVersion === chartVersion &&
    map.songId === chart.id && map.spreadsheetId === chart.spreadsheetId &&
    map.leadInColumn === chart.leadInColumn && map.columns.length === chart.columns.length &&
    map.columns.every((column, index) => column === chart.columns[index]);
}

async function delay(ms: number, signal: AbortSignal) {
  if (!ms || signal.aborted) return;
  await new Promise<void>(resolve => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

async function follow(allowPrompt: boolean) {
  const signal = lifetime.signal;
  let wasConnected = false;
  while (!signal.aborted) {
    const attempt = new AbortController();
    const connection = AbortSignal.any([signal, attempt.signal]);
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    function expectData() {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => attempt.abort(), 6000);
    }
    try {
      show(wasConnected ? 'Reconnecting…' : 'Connecting…');
      expectData();
      const { body, key } = await auth.connect(key => openFeed(key, connection), reason =>
        allowPrompt ? window.prompt(reason === 'rejected' ? 'Hardware session key rejected. Enter your current key.' : 'Hardware session key') : null);
      allowPrompt = false;
      wasConnected = true;
      let matching = false;
      type Refresh = { chart: DeskSong; version: string; abort: AbortController };
      let refresh: Refresh | undefined;
      const observer = deskObserver(update => {
        const located = window.runwayUpdate(update);
        if (matching) show(located ? '' : 'Chart position unavailable');
      }, (chart, version) => {
        matching = chartMatches(score, chart, version);
        if (refresh && (matching || refresh.version !== version || refresh.chart.id !== chart.id)) {
          refresh?.abort.abort();
          refresh = undefined;
        }
        if (matching) return true;
        const canRefresh = typeof version === 'string' && /^[a-f0-9]{64}$/.test(version);
        show('Runway chart does not match the loaded Desk chart' + (canRefresh ? '. Retrying…' : ''));
        if (!refresh && canRefresh) {
          refresh = { chart, version, abort: new AbortController() };
          void refreshScore(refresh);
        }
        return false;
      });
      async function refreshScore(request: Refresh) {
        const signal = AbortSignal.any([connection, request.abort.signal]);
        let backoff = 0;
        while (!signal.aborted) {
          await delay(backoff, signal);
          if (signal.aborted) return;
          backoff = Math.min(8000, Math.max(250, backoff * 4));
          try {
            const next = await readScore(key, AbortSignal.any([signal, AbortSignal.timeout(2500)]), request.version);
            if (signal.aborted || refresh !== request) return;
            if (chartMatches(next.data, request.chart, request.version)) {
              mountScore(next);
              observer.refreshChart();
              return;
            }
          } catch (error) {
            if (signal.aborted) return;
            if (error instanceof HardwareKeyRejectedError) {
              auth.forget();
              attempt.abort();
              return;
            }
          }
        }
      }
      const reader = body.getReader();
      const decoder = new TextDecoder();
      try {
        let buffered = '';
        for (;;) {
          const { done, value } = await reader.read();
          if (done) throw new Error('Desk event stream closed');
          expectData();
          buffered += decoder.decode(value, { stream: true });
          let end: number;
          while ((end = buffered.indexOf('\n\n')) !== -1) {
            const block = buffered.slice(0, end);
            buffered = buffered.slice(end + 2);
            if (block.startsWith('data: ')) observer.receive(JSON.parse(block.slice(6)));
          }
          if (buffered.length > 8 * 1024 * 1024) throw new Error('Desk event is too large');
        }
      } finally {
        attempt.abort();
        observer.reset();
        void reader.cancel().catch(() => {});
      }
    } catch {
      if (signal.aborted) return;
      if (!auth.hasKey() || !wasConnected) {
        show(auth.hasKey() ? 'Desk connection unavailable' : 'Connect to the Hardware Desk', true);
        return;
      }
    } finally {
      clearTimeout(watchdog);
      attempt.abort();
    }
    show('Reconnecting…');
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
}

connectButton.addEventListener('click', () => { void follow(true); });
if (auth.hasKey()) void follow(false);
else show('Connect to the Hardware Desk', true);
