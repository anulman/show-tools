import { readFile, stat } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { setTimeout as delay } from 'node:timers/promises';
import { Schema } from 'effect';
import type { SessionProfile } from './session-profile.js';
import { decodeAudioDecision, decodeDeskBootstrap, decodeSongChoices, DeskViewSchema, type AudioGoal, type DeskView } from './session-schema.js';
import { decodeInputBindings, type InputBindings } from '../performance/input-bindings.js';
import { connectionOptions } from './connection-options.js';

const decodeView = Schema.decodeUnknownSync(DeskViewSchema);
const sha256 = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const gitSha = Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/));
const decodeChartReadback = Schema.decodeUnknownSync(Schema.Struct({
  songId: Schema.NonEmptyString, chartVersion: sha256, musicXml: Schema.NonEmptyString,
}));
const ReleaseStatus = Schema.Struct({
  serverEpoch: Schema.NonEmptyString,
  audio: Schema.Struct({ kind: Schema.NonEmptyString }),
  chartVersion: Schema.optionalKey(sha256),
  song: Schema.Struct({ id: Schema.NonEmptyString, compiled: Schema.optionalKey(Schema.Struct({
    source: Schema.Struct({ digest: Schema.NonEmptyString }),
  })) }),
});
const decodeReleaseStatus = Schema.decodeUnknownSync(ReleaseStatus);
const decodeObserver = Schema.decodeUnknownSync(Schema.Struct({ sessionId: sha256 }));
const decodeObservedChart = Schema.decodeUnknownSync(Schema.Struct({
  type: Schema.Literal('desk'), view: ReleaseStatus, chartVersion: Schema.optionalKey(sha256),
}));
const decodeServedBuild = Schema.decodeUnknownSync(Schema.Struct({
  source: Schema.Struct({ revision: gitSha, tree: gitSha, dirty: Schema.Boolean }),
}));
export class DeskUnavailableError extends Error {
  constructor() { super('Cannot reach the desk. Run show-tools session start with this profile.'); }
}
export class SessionHttpError extends Error {
  constructor(readonly status: number) { super(`Desk HTTP request failed (${status}). Check the profile and private token file.`); }
}

export async function createSessionClient(profile: Pick<SessionProfile, 'origin' | 'tokenFile' | 'caFile' | 'connectAddress'>) {
  const url = new URL(profile.origin);
  if (url.origin !== profile.origin || url.username || url.password || !['http:', 'https:'].includes(url.protocol)) {
    throw new Error('Profile origin must be a plain HTTP(S) origin without credentials, path or query.');
  }
  if (url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('A non-loopback desk requires HTTPS. Configure TLS in the profile.');
  }
  const route = connectionOptions(url, profile.connectAddress);
  const metadata = await stat(profile.tokenFile);
  if (!metadata.isFile() || metadata.size > 4096 || (metadata.mode & 0o077) !== 0 || (process.getuid && metadata.uid !== process.getuid())) {
    throw new Error('Token file must be an owner-only regular file owned by the current user (chmod 600).');
  }
  const token = (await readFile(profile.tokenFile, 'utf8')).trim();
  if (token.length < 32 || /\s/.test(token)) throw new Error('Token file must contain a bearer token of at least 32 characters without whitespace.');
  const ca = profile.caFile ? await readFile(profile.caFile) : undefined;
  async function request(path: string, body?: unknown, {
    maxBytes = 8 * 1024 * 1024, observer,
  }: { maxBytes?: number; observer?: string } = {}): Promise<unknown> {
    return await new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const req = (url.protocol === 'https:' ? httpsRequest : httpRequest)(new URL(path, url), {
        ...route, method: payload ? 'POST' : 'GET', ca,
        headers: { ...route.headers, authorization: `Bearer ${token}`, origin: profile.origin,
          ...(observer ? { 'x-session-id': observer } : {}),
          ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}) },
      }, res => {
        if (res.statusCode !== 200) {
          res.resume();
          reject(new SessionHttpError(res.statusCode ?? 0));
          return;
        }
        const chunks: Buffer[] = [];
        let bytes = 0;
        let frame = '';
        const parse = (text: string) => {
          try { resolve(JSON.parse(text)); }
          catch { reject(new Error('Desk returned invalid JSON.')); }
        };
        if (observer) res.setEncoding('utf8');
        res.on('data', (chunk: Buffer) => {
          bytes += Buffer.byteLength(chunk);
          if (bytes > maxBytes) { res.destroy(); reject(new Error('Desk response exceeds the size limit.')); return; }
          if (!observer) { chunks.push(chunk); return; }
          frame += chunk;
          const end = frame.indexOf('\n\n');
          if (end === -1) return;
          if (frame.startsWith('data: ')) parse(frame.slice(6, end));
          else reject(new Error('Desk returned an invalid observer frame.'));
          res.destroy();
        });
        res.on('error', () => reject(new Error('Desk response interrupted.')));
        res.on('end', () => {
          if (observer) reject(new Error('Desk observer ended before its first frame.'));
          else parse(Buffer.concat(chunks).toString('utf8'));
        });
      });
      const timeout = setTimeout(() => req.destroy(new Error('timeout')), 3000);
      req.once('close', () => clearTimeout(timeout));
      req.on('error', error => reject('code' in error && error.code === 'ECONNREFUSED' ? new DeskUnavailableError() : new Error('Desk connection failed. Check the named service, profile and TLS configuration.')));
      req.end(payload);
    });
  }
  async function observeLoadedChart() {
    try {
      const { sessionId } = decodeObserver(await request('/api/session'));
      return decodeObservedChart(await request('/api/events?runway=1', undefined, { observer: sessionId }));
    } catch (error) {
      if (error instanceof SessionHttpError && [404, 409, 503].includes(error.status)) return null;
      throw error;
    }
  }
  async function servedBuild() {
    try { return decodeServedBuild(await request('/build-info.json')).source; }
    catch (error) {
      if (error instanceof SessionHttpError && error.status === 404) return null;
      throw error;
    }
  }
  const status = async () => decodeView(await request('/api/status'));
  async function wait(goal: AudioGoal, timeoutMs = 30_000): Promise<DeskView> {
    const deadline = Date.now() + timeoutMs;
    do {
      const view = await status();
      if ((goal === 'on' && view.audio.kind === 'ready') || (goal === 'off' && view.audio.kind === 'off')) return view;
      if (view.audio.kind === 'fault') throw new Error(`Audio fault: ${view.audio.error}`);
      await delay(100);
    } while (Date.now() < deadline);
    throw new Error(`Timed out waiting for audio ${goal}. Check session status and the named user service journal.`);
  }
  async function configure(change: { songId: string } | { bindings: InputBindings }): Promise<DeskView> {
    const bootstrap = decodeDeskBootstrap(await request('/api/session'));
    if (bootstrap.view.audio.kind !== 'off') throw new Error('Turn audio off before changing songs or button bindings.');
    const decision = decodeAudioDecision(await request('songId' in change ? '/api/song' : '/api/button-bindings', { sessionId: bootstrap.sessionId, sequence: 1,
      expectedRevision: bootstrap.view.revision, ...change }));
    if (decision.outcome === 'rejected') throw new Error(`Configuration rejected: ${decision.error}`);
    return decision.view;
  }
  return {
    status,
    releaseStatus: async () => decodeReleaseStatus(await request('/api/status')),
    observeLoadedChart,
    servedBuild,
    readChart: async (songId: string) => decodeChartReadback(await request('/api/charts/' + encodeURIComponent(songId),
      undefined, { maxBytes: 24 * 1024 * 1024 + 1024 })),
    songs: async () => decodeSongChoices(await request('/api/songs')).songs,
    selectSong: (songId: string) => configure({ songId }),
    configureButtonBindings: (bindings: unknown) => configure({ bindings: decodeInputBindings(bindings) }),
    audio: async (goal: AudioGoal) => {
      const bootstrap = decodeDeskBootstrap(await request('/api/session'));
      const decision = decodeAudioDecision(await request('/api/audio', { sessionId: bootstrap.sessionId, sequence: 1, goal }));
      if (decision.outcome === 'rejected') throw new Error(`Audio request rejected: ${decision.error}`);
      return await wait(goal);
    },
  };
}
export type SessionClient = Awaited<ReturnType<typeof createSessionClient>>;
