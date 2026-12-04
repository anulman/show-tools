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

async function openFeed(key: string, signal: AbortSignal) {
  async function get(path: URL, headers: Record<string, string> = {}) {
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
  const response = await get(new URL('/api/runway/score', sessionUrl));
  const etag = response.headers.get('etag');
  if (!score || etag === null || etag !== scoreTag) {
    const data: Score = await response.json();
    if (!Array.isArray(data.songs) || !data.songs.length) throw new Error('The Runway score is empty');
    window.mountRunway(data);
    score = data;
    scoreTag = etag;
  } else void response.body?.cancel().catch(() => {});
  const bootstrap = await get(sessionUrl);
  const sessionId = id(record(await bootstrap.json()).sessionId);
  const feed = await get(new URL('/api/events?runway=1', sessionUrl), { 'X-Session-Id': sessionId });
  if (!feed.body || !feed.headers.get('content-type')?.startsWith('text/event-stream')) {
    void feed.body?.cancel().catch(() => {});
    throw new Error('The Desk did not provide its event feed');
  }
  return feed.body;
}

function chartMatches(chart: DeskSong, chartVersion: unknown) {
  const candidate = score?.songs.find(song => song.id === chart.sheetId);
  const map = candidate?.live;
  const matches = map !== undefined && candidate?.beats === chart.beatsPerBar &&
    typeof chartVersion === 'string' && map.chartVersion === chartVersion &&
    map.songId === chart.id && map.spreadsheetId === chart.spreadsheetId &&
    map.leadInColumn === chart.leadInColumn && map.columns.length === chart.columns.length &&
    map.columns.every((column, index) => column === chart.columns[index]);
  if (!matches) show('Runway chart does not match the loaded Desk chart');
  return matches;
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
    let mapped = false;
    const observer = deskObserver(update => {
      if (window.runwayUpdate(update)) {
        if (!mapped) show('');
        mapped = true;
      } else {
        mapped = false;
        show('Chart position unavailable');
      }
    }, chartMatches);
    try {
      show(wasConnected ? 'Reconnecting…' : 'Connecting…');
      expectData();
      const body = await auth.connect(key => openFeed(key, connection), reason =>
        allowPrompt ? window.prompt(reason === 'rejected' ? 'Hardware session key rejected. Enter your current key.' : 'Hardware session key') : null);
      allowPrompt = false;
      wasConnected = true;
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
      observer.reset();
      attempt.abort();
    }
    show('Reconnecting…');
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
}

connectButton.addEventListener('click', () => { void follow(true); });
if (auth.hasKey()) void follow(false);
else show('Connect to the Hardware Desk', true);
