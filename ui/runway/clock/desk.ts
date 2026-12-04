import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { deskObserver as observeDesk, id, record, type RunwayUpdate } from './observer.ts';
export type { RunwayUpdate } from './observer.ts';

const MESSAGE_LIMIT = 8 * 1024 * 1024;
const TOKEN_LIMIT = 4096;
const IDLE_MS = 5000;

// The operator named the copied workbook; production packages reference the canonical workbook.
const WORKBOOKS = new Set([
  '1Nrqmoirz7jMAtfdLD5oTrLeB272Qpik4ZlkyTarBTdo',
  '1HZ6FipBtjaqPWAisDmjFY-Vvn_UtUfaH2gsNsY41USg',
]);

export function deskObserver(emit: (update: RunwayUpdate) => void) {
  return observeDesk(emit, song => WORKBOOKS.has(song.spreadsheetId));
}

export async function readToken(env: NodeJS.ProcessEnv) {
  const path = env.SHOW_TOOLS_DESK_TOKEN_FILE ?? join(homedir(), '.config', 'show-tools', 'desk-token');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => {
    throw new Error('Cannot open the Desk token file. Set SHOW_TOOLS_DESK_TOKEN_FILE to its path.');
  });
  try {
    const stat = await file.stat();
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.() || stat.size > TOKEN_LIMIT)
      throw new Error('The Desk token file must be a private regular file owned by you (chmod 600)');
    const bytes = Buffer.alloc(TOKEN_LIMIT + 1);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    const token = bytes.toString('utf8', 0, bytesRead).trim();
    if (bytesRead !== stat.size || !/^[\x21-\x7e]{32,4096}$/.test(token)) throw new Error('Invalid Desk token file');
    return token;
  } finally { await file.close(); }
}

export function deskOrigin(value: string | undefined) {
  const url = value && URL.canParse(value) ? new URL(value) : undefined;
  if (!url || url.protocol !== 'https:' || url.origin !== value)
    throw new Error('Set SHOW_TOOLS_DESK_ORIGIN to the existing exact Desk HTTPS origin');
  return url.origin;
}

async function readBootstrap(response: Response) {
  if (!response.body) throw new Error('The Desk returned no session');
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for await (const chunk of response.body.values()) {
    bytes += chunk.length;
    if (bytes > MESSAGE_LIMIT) throw new Error('The Desk session exceeds the size limit');
    chunks.push(chunk);
  }
  return record(JSON.parse(Buffer.concat(chunks).toString('utf8')));
}

class DeskRequestError extends Error {
  readonly status: number;
  constructor(status: number) { super(`Desk returned HTTP ${status}`); this.status = status; }
}

type Follow = {
  origins: readonly string[];
  token: string;
  signal: AbortSignal;
  emit: (update: RunwayUpdate) => void;
  log: (status: string) => void;
  request?: typeof fetch;
};

export async function followDesk({ origins, token, signal, emit, log, request = fetch }: Follow) {
  const endpoints = [...new Set(origins.map(deskOrigin))];
  if (!endpoints.length) throw new Error('A Desk origin is required');
  let index = 0;
  while (!signal.aborted) {
    const origin = endpoints[index];
    const connection = new AbortController();
    const connected = AbortSignal.any([signal, connection.signal]);
    const observer = deskObserver(emit);
    let streamReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expectData = () => {
      clearTimeout(timer);
      timer = setTimeout(() => connection.abort(new Error('The Desk event stream stopped sending data')), IDLE_MS);
    };
    const cancelRead = () => { void streamReader?.cancel().catch(() => {}); };
    connected.addEventListener('abort', cancelRead, { once: true });
    async function get(path: '/api/session' | '/api/events', sessionId?: string) {
      const response = await request(new URL(path, origin), {
        method: 'GET', redirect: 'error', cache: 'no-store', signal: connected,
        headers: { Authorization: `Bearer ${token}`, Origin: origin, ...(sessionId ? { 'X-Session-Id': sessionId } : {}) },
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new DeskRequestError(response.status);
      }
      return response;
    }
    try {
      expectData();
      const bootstrap = await readBootstrap(await get('/api/session'));
      const sessionId = id(bootstrap.sessionId);
      expectData();
      const stream = await get('/api/events', sessionId);
      if (!stream.body || !stream.headers.get('content-type')?.startsWith('text/event-stream')) {
        await stream.body?.cancel();
        throw new Error('The Desk did not provide its SSE event feed');
      }
      streamReader = stream.body.getReader();
      log(`Following Desk events at ${origin}`);
      const decoder = new TextDecoder('utf-8', { fatal: true });
      expectData();
      let buffered = '';
      while (!connected.aborted) {
        const { done, value } = await streamReader.read();
        if (done || connected.aborted) break;
        expectData();
        buffered += decoder.decode(value, { stream: true });
        let end: number;
        while (!connected.aborted && (end = buffered.indexOf('\n\n')) >= 0) {
          if (end > MESSAGE_LIMIT) throw new Error('A Desk event exceeds the size limit');
          const message = buffered.slice(0, end);
          buffered = buffered.slice(end + 2);
          if (message.startsWith('data: ')) observer.receive(JSON.parse(message.slice(6)));
        }
        if (buffered.length > MESSAGE_LIMIT) throw new Error('A Desk event exceeds the size limit');
      }
      if (!signal.aborted) throw connection.signal.reason ?? new Error('The Desk event stream closed');
    } catch (error) {
      if (!signal.aborted) {
        if (error instanceof DeskRequestError && error.status < 500 && error.status !== 409) throw error;
        index = (index + 1) % endpoints.length;
        log(`Desk feed paused: ${error instanceof Error ? error.message : 'connection interrupted'}. Reconnecting…`);
      }
    } finally {
      clearTimeout(timer);
      connected.removeEventListener('abort', cancelRead);
      connection.abort();
      await streamReader?.cancel().catch(() => {});
      streamReader?.releaseLock();
      observer.reset();
    }
    await delay(1000, undefined, { signal }).catch(() => {});
  }
}
