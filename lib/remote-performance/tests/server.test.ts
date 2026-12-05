import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { networkInterfaces, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { decodePeripheralInputMap, runPeripheralBridge, type PeripheralDevice } from '../../peripherals/bridge.js';
import { withPeripheralMaintenance } from '../../peripherals/maintenance.js';
import type { HelperInput } from '../../peripherals/browser-protocol.js';
import { PF as LIGHT } from '../../performance/light-abi.js';
import { DEFAULT_BUTTON_BINDINGS, decodeInputBindings } from '../../performance/input-bindings.js';
import type { LiveEffectDefinition, VoiceEffectConfiguration } from '../../performance/model.js';
import { decodeSessionProfile } from '../session-profile.js';
import { serveProfile } from '../server.js';
import { decodeDeskBootstrap, decodeDeskPublication, decodeSongPreview } from '../session-schema.js';
import { finishChartReference, installedPackage, sessionProfile, until } from './session-fixture.js';
import dyc from '../../../songs/dance-yrself-clean.js';
import { buildSessionBundles } from '../../../scripts/session-bundles.js';
import { buildRunwaySong } from '../../../ui/runway/projection/build.js';

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'server-'));
  const reservation = createServer(); reservation.listen(0, '127.0.0.1'); await once(reservation, 'listening');
  const address = reservation.address(); assert(address && typeof address !== 'string');
  await new Promise<void>(resolve => reservation.close(() => resolve()));
  const port = address.port;
  const profile = { ...sessionProfile(directory), port, origin: `http://127.0.0.1:${port}` };
  const files = installedPackage(dyc.compiled);
  await mkdir(profile.staticRoot);
  await writeFile(join(profile.staticRoot, 'index.html'), '<title>Desk</title>');
  await writeFile(profile.tokenFile, '0123456789abcdef0123456789abcdef', { mode: 0o600 });
  const songDirectory = profile.catalog.entries[0].path;
  await mkdir(songDirectory);
  await writeFile(join(songDirectory, 'manifest.json'), files.manifest);
  await writeFile(join(songDirectory, 'song.pfp'), files.packet);
  await writeFile(join(songDirectory, 'effects.json'), JSON.stringify(files.configurations));
  await writeFile(join(songDirectory, 'source.musicxml'), await readFile('songs/dance-yrself-clean.musicxml'));
  const headers = { authorization: 'Bearer 0123456789abcdef0123456789abcdef', origin: profile.origin, 'content-type': 'application/json' };
  return { directory, profile, headers };
}

test('peripheral maintenance keeps an authenticated client from enabling audio or editing the chart', async () => {
  const { directory, profile, headers } = await fixture();
  const peripheralProfile = join(await realpath(directory), 'peripheral.json');
  const app = await serveProfile({ ...profile, peripheralProfile });
  try {
    const session = decodeDeskBootstrap(await (await fetch(profile.origin + '/api/session', { headers })).json());
    const request = (path: string, sequence: number, body: Record<string, unknown>) =>
      fetch(profile.origin + path, { method: 'POST', headers, body: JSON.stringify({
        sessionId: session.sessionId, sequence, ...body,
      }) }).then(response => response.json());
    const baseline = await readFile(join(profile.catalog.entries[0].path, 'source.musicxml'), 'utf8');
    await withPeripheralMaintenance(peripheralProfile, async () => {
      const result = await request('/api/audio', 1, { goal: 'on' });
      assert.equal(result.outcome, 'rejected');
      assert.equal(result.error, 'Peripheral maintenance is in progress');
      assert.equal((await request('/api/chart', 2, { musicXml: baseline, expectedRevision: session.view.revision })).outcome, 'rejected');
      assert.equal(app.controller.snapshot().audio.kind, 'off');
      assert.equal((await request('/api/audio', 3, { goal: 'off' })).outcome, 'accepted');
    });
    assert.equal((await request('/api/chart', 4, { musicXml: baseline, expectedRevision: session.view.revision })).outcome, 'accepted');
    assert.equal((await request('/api/audio', 5, { goal: 'on' })).outcome, 'accepted');
  } finally { await app.close(); await rm(directory, { recursive: true, force: true }); }
});

test('a Standby chart publish updates the running desk and survives restart', async () => {
  const { directory, profile, headers } = await fixture();
  const { readMusicXmlSong, writeMusicXmlSong } = await import('../../performance/musicxml-song.js');
  const path = join(profile.catalog.entries[0].path, 'source.musicxml');
  const baseline = await readFile(path, 'utf8');
  const document = await readMusicXmlSong(baseline);
  const title = 'Dance Yrself Clean revised';
  const musicXml = await writeMusicXmlSong({ song: document.song, report: { ...document.report, title } });
  const otherSong = await readFile('songs/tribulations.musicxml', 'utf8');
  let app = await serveProfile(profile);
  let stream: ReadableStreamDefaultReader<string> | undefined;
  try {
    const session = decodeDeskBootstrap(await (await fetch(`${profile.origin}/api/session`, { headers })).json());
    const origin = profile.origin;
    const events = await fetch(origin + '/api/events', { headers: { ...headers, 'x-session-id': session.sessionId } });
    const reader = events.body!.pipeThrough(new TextDecoderStream()).getReader();
    stream = reader;
    let publicationBuffer = '';
    const publication = async () => {
      for (;;) {
        while (!publicationBuffer.includes('\n\n')) {
          const received = await reader.read();
          assert.equal(received.done, false);
          publicationBuffer += received.value;
        }
        const boundary = publicationBuffer.indexOf('\n\n');
        const frame = publicationBuffer.slice(0, boundary);
        publicationBuffer = publicationBuffer.slice(boundary + 2);
        if (frame.startsWith(':')) continue;
        assert.ok(frame.startsWith('data: '));
        return decodeDeskPublication(JSON.parse(frame.slice(6)));
      }
    };
    assert.equal((await publication()).type, 'desk');
    let sequence = 0;
    const request = async (route: string, body: object, seq = ++sequence) => {
      const response = await fetch(origin + route, { method: 'POST', headers,
        body: JSON.stringify({ sessionId: session.sessionId, sequence: seq, ...body }) });
      return { status: response.status, result: await response.json() };
    };
    const publish = (xml: string, expectedRevision = app.controller.snapshot().revision) =>
      request('/api/chart', { musicXml: xml, expectedRevision });
    assert.equal((await fetch(origin + '/api/chart', { method: 'POST' })).status, 401);
    for (const bad of [otherSong, '<invalid/>']) {
      assert.equal((await publish(bad)).result.outcome, 'rejected');
      assert.equal(app.controller.snapshot().revision, session.view.revision);
    }
    const list = () => fetch(origin + '/api/songs', { headers }).then(response => response.json());
    const preview = async () => {
      const response = await fetch(origin + '/api/songs/dance-yrself-clean', { headers });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      return decodeSongPreview(await response.json());
    };
    const before = (await list()).songs[0];
    assert.equal((await preview()).packageDigest, before.packageDigest);
    const accepted = await publish(musicXml);
    assert.equal(accepted.result.outcome, 'accepted', JSON.stringify(accepted.result.error));
    assert.equal(accepted.result.view.song.chart.title, title);
    assert.equal(accepted.result.view.serverEpoch, session.view.serverEpoch);
    assert.equal(accepted.result.view.audio.kind, 'off');
    const updated = await publication();
    assert.equal(updated.type, 'desk');
    assert.equal(updated.view.song.chart.title, title);
    assert.equal(updated.view.revision, accepted.result.view.revision);
    assert.deepEqual(accepted.result.view.defaultVoiceEffects, session.view.defaultVoiceEffects);
    assert.deepEqual(accepted.result.view.song.compiled.inputBindings, session.view.song.compiled?.inputBindings);
    assert.equal((await request('/api/chart', { musicXml, expectedRevision: session.view.revision }, sequence)).result.outcome, 'accepted');
    assert.equal((await request('/api/chart', { musicXml: otherSong, expectedRevision: session.view.revision }, sequence)).status, 409);
    assert.equal((await publish(musicXml, session.view.revision)).result.outcome, 'rejected');
    const after = (await list()).songs[0];
    assert.equal(after.title, title);
    assert.notEqual(before.packageDigest, after.packageDigest);
    const previewAfterPublish = await preview();
    assert.equal(previewAfterPublish.packageDigest, after.packageDigest);
    assert.equal(previewAfterPublish.song.chart.title, title);
    assert.equal(app.controller.snapshot().revision, accepted.result.view.revision);
    assert.equal(await readFile(path, 'utf8'), baseline);
    await assert.rejects(stat(profile.runtimeRoot), { code: 'ENOENT' });

    assert.equal((await request('/api/audio', { goal: 'on' })).result.outcome, 'accepted');
    const live = await until(() => {
      const view = app.controller.snapshot();
      return view.audio.kind === 'ready' ? view : undefined;
    });
    assert.equal(live.song.chart.title, title);
    assert.equal((await publish(baseline)).result.outcome, 'rejected');
    await stream.cancel();
    stream = undefined;
    await app.close();
    app = await serveProfile(profile);
    assert.equal(app.controller.snapshot().song.chart.title, title);
    assert.equal(app.controller.snapshot().audio.kind, 'off');
    assert.deepEqual((await list()).songs[0], after);
    assert.deepEqual(await preview(), previewAfterPublish);
  } finally { await stream?.cancel(); await app.close(); await rm(directory, { recursive: true, force: true }); }
});

test('profile server starts off without native executable and SSE bootstraps the desk', async () => {
  const { directory, profile, headers } = await fixture();
  const app = await serveProfile({ ...profile, native: { ...profile.native, executable: '/missing/native-host' } });
  try {
    const bootstrap = decodeDeskBootstrap(await (await fetch(`${profile.origin}/api/session`, { headers })).json());
    assert.equal(bootstrap.view.audio.kind, 'off');
    assert.equal(bootstrap.view.song.id, 'dance-yrself-clean');
    assert.deepEqual(bootstrap.view.defaultVoiceEffects, installedPackage().configurations);
    await assert.rejects(stat(profile.runtimeRoot));
    await symlink(profile.tokenFile, join(profile.staticRoot, 'secret.txt'));
    assert.equal((await fetch(`${profile.origin}/secret.txt`)).status, 404);
    const events = await fetch(`${profile.origin}/api/events`, { headers: { ...headers, 'x-session-id': bootstrap.sessionId } });
    const reader = events.body!.pipeThrough(new TextDecoderStream()).getReader();
    let data = '';
    while (!data.includes('\n\n')) data += (await reader.read()).value;
    assert.equal(decodeDeskPublication(JSON.parse(data.slice(6))).type, 'desk');
    await reader.cancel();
    const controlSession = decodeDeskBootstrap(await (await fetch(`${profile.origin}/api/session`, { headers })).json());
    const result = await fetch(`${profile.origin}/api/audio`, { method: 'POST', headers, body: JSON.stringify({ sessionId: controlSession.sessionId, sequence: 1, goal: 'on' }) });
    assert.equal((await result.json()).outcome, 'accepted');
    await until(() => {
      const audio = app.controller.snapshot().audio;
      return audio.kind === 'stopping' && audio.error?.includes('ownership is uncertain') ? true : undefined;
    });
    const replacement = await fetch(`${profile.origin}/api/audio`, { method: 'POST', headers, body: JSON.stringify({ sessionId: controlSession.sessionId, sequence: 2, goal: 'on' }) });
    assert.equal((await replacement.json()).outcome, 'rejected');
    assert.equal((await fetch(`${profile.origin}/api/status`, { headers })).status, 200);
    await assert.rejects(app.close(), /Native cleanup did not confirm exit/);
    assert.equal(app.server.listening, false);
    await assert.rejects(app.close(), /Native cleanup did not confirm exit/);
  } finally {
    app.server.closeAllConnections();
    if (app.server.listening) await new Promise<void>(done => app.server.close(() => done()));
    await rm(directory, { recursive: true, force: true });
  }
});

test('Runway serves one public page and requires authentication for its score', async () => {
  const { directory, profile, headers } = await fixture();
  await mkdir(join(profile.staticRoot, 'runway'));
  await writeFile(join(profile.staticRoot, 'runway/index.html'), '<title>Runway</title>');
  const musicXml = await readFile(join(profile.catalog.entries[0].path, 'source.musicxml'), 'utf8');
  const song = await buildRunwaySong('dance-yrself-clean', musicXml);
  const browsingSong = { id: 102 };
  const score = JSON.stringify({ songs: [song, browsingSong] });
  const scorePath = join(profile.staticRoot, '../runway-score.json');
  await writeFile(scorePath, score);
  const app = await serveProfile(profile);
  try {
    const response = await fetch(profile.origin + '/runway', { redirect: 'manual' });
    assert.equal(response.status, 308);
    assert.equal(response.headers.get('location'), '/runway/');
    const page = await fetch(profile.origin + '/runway/');
    assert.equal(page.status, 200);
    assert.equal(await page.text(), '<title>Runway</title>');
    for (const route of ['/runway/mobile/', '/runway-score.json']) {
      assert.equal((await fetch(profile.origin + route)).status, 404);
    }
    assert.equal((await fetch(profile.origin + '/api/runway/score')).status, 401);
    const chart = await fetch(profile.origin + '/api/runway/score', { headers });
    assert.equal(chart.status, 200);
    assert.equal(chart.headers.get('cache-control'), 'no-store');
    assert.equal(await chart.text(), score);
    const bootstrap = decodeDeskBootstrap(await (await fetch(profile.origin + '/api/session', { headers })).json());
    const revisedXml = musicXml + '\n';
    const published = await fetch(profile.origin + '/api/charts/dance-yrself-clean', { method: 'PUT', headers,
      body: JSON.stringify({ musicXml: revisedXml, expectedChartVersion: song.live.chartVersion }) });
    assert.equal(published.status, 200, await published.clone().text());
    const { chartVersion } = await published.json();
    const loadScore = (version: string) => fetch(profile.origin + '/api/runway/score?chartVersion=' + version, { headers });
    assert.equal((await loadScore(chartVersion)).status, 409);
    assert.equal(await (await loadScore(song.live.chartVersion)).text(), score);
    const selected = await fetch(profile.origin + '/api/song', { method: 'POST', headers,
      body: JSON.stringify({ sessionId: bootstrap.sessionId, sequence: 1, expectedRevision: bootstrap.view.revision,
        songId: 'dance-yrself-clean' }) });
    assert.equal(selected.status, 200, await selected.clone().text());
    assert.equal((await selected.json()).outcome, 'accepted');
    const responses = await Promise.all([loadScore(chartVersion), loadScore(chartVersion)]);
    for (const exact of responses) {
      assert.equal(exact.status, 200);
      assert.notEqual(exact.headers.get('etag'), chart.headers.get('etag'));
      const revisedScore = await exact.json();
      assert.deepEqual(revisedScore.songs, [{ ...song, live: { ...song.live, chartVersion } }, browsingSong]);
    }
    assert.equal((await loadScore(song.live.chartVersion)).status, 409);
    assert.equal(await readFile(scorePath, 'utf8'), score);
    for (const runway of [false, true]) {
      const bootstrap = decodeDeskBootstrap(await (await fetch(profile.origin + '/api/session', { headers })).json());
      const target = profile.origin + '/api/events' + (runway ? '?runway=1' : '');
      const events = await fetch(target, { headers: { ...headers, 'x-session-id': bootstrap.sessionId } });
      const reader = events.body!.pipeThrough(new TextDecoderStream()).getReader();
      try {
        let frame = '';
        while (!frame.includes('\n\n')) frame += (await reader.read()).value;
        const publication = JSON.parse(frame.slice(6));
        assert.equal(decodeDeskPublication(publication).type, 'desk');
        if (runway) assert.equal(publication.chartVersion, chartVersion);
        else assert.equal(publication.chartVersion, undefined);
      } finally { await reader.cancel(); }
    }
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('the Hardware Desk serves Phone Shake on the same origin', async () => {
  const { directory, profile } = await fixture();
  await mkdir(join(profile.staticRoot, 'shake'));
  await writeFile(join(profile.staticRoot, 'shake/index.html'), '<title>Phone Shake</title>');
  const app = await serveProfile(profile);
  try {
    const redirect = await fetch(profile.origin + '/shake', { method: 'HEAD', redirect: 'manual' });
    assert.equal(redirect.status, 308);
    assert.equal(redirect.headers.get('location'), '/shake/');
    const page = await fetch(profile.origin + '/shake');
    assert.equal(page.status, 200);
    assert.equal(new URL(page.url).pathname, '/shake/');
    assert.match(await page.text(), /Phone Shake/);
    assert.equal((await fetch(profile.origin + '/api/events')).status, 401);
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('killing the foreground server also releases its real owned fake native host', async () => {
  const { directory, profile, headers } = await fixture();
  await mkdir(join(directory, 'provenance'));
  await buildSessionBundles(resolve('.'), directory);
  const marker = join(directory, 'native-pid');
  const wrapper = join(directory, 'native-wrapper');
  await writeFile(wrapper, `#!/bin/sh\nprintf '%s' "$$" > '${marker}'\nexec '${profile.native.executable}' "$@"\n`, { mode: 0o700 });
  await chmod(wrapper, 0o700);
  const profilePath = join(directory, 'profile.json');
  await writeFile(profilePath, JSON.stringify({ ...profile, native: { ...profile.native, executable: wrapper } }));
  const parent = spawn(process.execPath, [await realpath(join(directory, 'gateway/server.mjs')), '--profile', profilePath], { stdio: 'ignore' });
  let nativePid: number | undefined;
  try {
    for (let count = 0; ; count++) {
      try { if ((await fetch(`${profile.origin}/api/status`, { headers })).ok) break; } catch {}
      if (count > 300 || parent.exitCode !== null) throw new Error('Server did not become ready');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const bootstrap = decodeDeskBootstrap(await (await fetch(`${profile.origin}/api/session`, { headers })).json());
    assert.equal(bootstrap.view.audio.kind, 'off');
    const named = `${profile.origin}/api/charts/dance-yrself-clean`;
    const before = await (await fetch(named, { headers })).json();
    const publish = (musicXml: string) => fetch(named, { method: 'PUT', headers,
      body: JSON.stringify({ musicXml, expectedChartVersion: before.chartVersion }) });
    assert.equal((await publish('<invalid/>')).status, 409);
    const published = await publish('\uFEFF' + before.musicXml);
    assert.equal(published.status, 200);
    assert.deepEqual(await published.json(), await (await fetch(named, { headers })).json());
    await fetch(`${profile.origin}/api/audio`, { method: 'POST', headers, body: JSON.stringify({ sessionId: bootstrap.sessionId, sequence: 1, goal: 'on' }) });
    for (let count = 0; ; count++) {
      const status = await (await fetch(`${profile.origin}/api/status`, { headers })).json();
      if (status.audio.kind === 'ready') { assert.equal(status.audio.performance.state.phase, 'idle'); break; }
      if (count > 300 || status.audio.kind === 'fault') throw new Error(JSON.stringify(status.audio));
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    nativePid = Number(await readFile(marker, 'utf8'));
    process.kill(nativePid, 'SIGTERM');
    for (let count = 0; ; count++) {
      const status = await (await fetch(`${profile.origin}/api/status`, { headers })).json();
      if (status.audio.kind === 'fault') break;
      if (count > 300) throw new Error('Native failure did not settle to fault');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.throws(() => process.kill(nativePid!, 0));
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal((await (await fetch(`${profile.origin}/api/status`, { headers })).json()).audio.kind, 'fault');
    await fetch(`${profile.origin}/api/audio`, { method: 'POST', headers, body: JSON.stringify({ sessionId: bootstrap.sessionId, sequence: 2, goal: 'on' }) });
    for (let count = 0; ; count++) {
      const status = await (await fetch(`${profile.origin}/api/status`, { headers })).json();
      if (status.audio.kind === 'ready') break;
      if (count > 300 || status.audio.kind === 'fault') throw new Error('Explicit restart failed');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    nativePid = Number(await readFile(marker, 'utf8'));
    parent.kill('SIGKILL'); await once(parent, 'exit');
    await until(() => { try { process.kill(nativePid!, 0); return undefined; } catch { return true; } }, 'Native host survived server crash');
  } finally {
    parent.kill('SIGKILL');
    if (nativePid) { try { process.kill(nativePid, 'SIGKILL'); } catch {} }
    await rm(directory, { recursive: true, force: true });
  }
});


test('failed listener startup can retry later and still publishes audio off without native acquisition', async () => {
  const { directory, profile, headers } = await fixture();
  const blocked = createServer();
  let app: Awaited<ReturnType<typeof serveProfile>> | undefined;
  const offProfile = { ...profile, native: { ...profile.native, executable: '/missing/native-host' } };
  try {
    blocked.listen(profile.port, profile.host); await once(blocked, 'listening');
    await assert.rejects(serveProfile(offProfile), { code: 'EADDRINUSE' });
    await assert.rejects(stat(profile.runtimeRoot), { code: 'ENOENT' });
    await new Promise<void>(resolve => blocked.close(() => resolve()));
    app = await serveProfile(offProfile);
    const bootstrap = decodeDeskBootstrap(await (await fetch(`${profile.origin}/api/session`, { headers })).json());
    assert.equal(bootstrap.view.audio.kind, 'off');
    await assert.rejects(stat(profile.runtimeRoot), { code: 'ENOENT' });
  } finally {
    if (blocked.listening) await new Promise<void>(resolve => blocked.close(() => resolve()));
    await app?.close();
    await rm(directory, { recursive: true, force: true });
  }
});


test('an unassigned configured listener address fails with EADDRNOTAVAIL before native acquisition', async () => {
  const { directory, profile } = await fixture();
  try {
    const assigned = new Set(Object.values(networkInterfaces()).flatMap(values => values?.map(value => value.address) ?? []));
    const unassigned = ['192.0.2.1', '198.51.100.1', '203.0.113.1'].find(value => !assigned.has(value));
    assert.ok(unassigned, 'fixture requires an unassigned documentation IPv4 address');
    const cert = join(directory, 'bind-test.crt'), key = join(directory, 'bind-test.key');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert,
      '-days', '1', '-subj', '/CN=unassigned.invalid'], { stdio: 'ignore' });
    await chmod(key, 0o600);
    await assert.rejects(serveProfile({ ...profile, host: unassigned, origin: `https://unassigned.invalid:${profile.port}`,
      tls: { cert, key }, native: { ...profile.native, executable: '/missing/native-host' } }), { code: 'EADDRNOTAVAIL' });
    await assert.rejects(stat(profile.runtimeRoot), { code: 'ENOENT' });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('installed catalog switches all three songs while stopped without replacing the native host and persists button bindings', async () => {
  const { directory, profile, headers } = await fixture();
  const [{ default: drunkGirls }, { default: tribulations }] = await Promise.all([import('../../../songs/drunk-girls.js'), import('../../../songs/tribulations.js')]);
  const entries = [profile.catalog.entries[0]];
  const dry = installedPackage().configurations;
  const defaults = new Map<string, readonly VoiceEffectConfiguration[]>([['dance-yrself-clean', dry]]);
  const songs = [
    [drunkGirls, { kind: 'chorus', rateHz: 1.2, depthMs: 4.5, baseDelayMs: 28, wet: 0.6 }],
    [tribulations, { kind: 'slapback', delayMs: 121, feedback: 0.15, wet: 0.2 }],
  ] satisfies readonly [typeof drunkGirls | typeof tribulations, LiveEffectDefinition][];
  for (const [song, effect] of songs) {
    const path = join(directory, song.id); await mkdir(path);
    const configurations = dry.map(configuration => configuration.profile === 4 ? { ...configuration, effects: [effect] } : configuration);
    defaults.set(song.id, configurations);
    const files = installedPackage(song.compiled, configurations);
    await writeFile(join(path, 'manifest.json'), files.manifest);
    await writeFile(join(path, 'song.pfp'), files.packet);
    await writeFile(join(path, 'effects.json'), JSON.stringify(files.configurations));
    await writeFile(join(path, 'source.musicxml'), await readFile(`songs/${song.id}.musicxml`));
    entries.push({ id: song.id, path });
  }
  const configured = decodeSessionProfile({ ...profile, catalog: { ...profile.catalog, entries: [entries[0], ...entries.slice(1)] } });
  let app = await serveProfile(configured);
  const abort = new AbortController();
  let bridge: Promise<void> | undefined;
  try {
    const songs = await (await fetch(`${profile.origin}/api/songs`, { headers })).json();
    assert.deepEqual(songs.songs.map((value: { id: string }) => value.id), ['dance-yrself-clean', 'drunk-girls', 'tribulations']);
    assert.equal((await fetch(`${profile.origin}/api/songs`)).status, 401);
    const previewPath = `${profile.origin}/api/songs/drunk-girls`;
    assert.equal((await fetch(previewPath)).status, 401);
    assert.equal((await fetch(previewPath, { headers: { ...headers, origin: 'https://other.example' } })).status, 403);
    assert.equal((await fetch(`${profile.origin}/api/songs/i-can-change`, { headers })).status, 404);
    const beforePreview = app.controller.snapshot();
    const previewResponse = await fetch(previewPath, { headers });
    assert.equal(previewResponse.status, 200);
    const preview = decodeSongPreview(await previewResponse.json());
    assert.equal(preview.song.id, 'drunk-girls');
    assert.equal(preview.song.compiled?.authoredCues, undefined);
    assert.equal(preview.packageDigest, songs.songs[1].packageDigest);
    assert.deepEqual(preview.defaultVoiceEffects, defaults.get('drunk-girls'));
    assert.equal(app.controller.snapshot(), beforePreview);
    await assert.rejects(stat(profile.runtimeRoot), { code: 'ENOENT' });
    const bootstrap = decodeDeskBootstrap(await (await fetch(`${profile.origin}/api/session`, { headers })).json());
    let sequence = 0;
    const post = async (route: string, body: object) => (await fetch(`${profile.origin}${route}`, { method: 'POST', headers,
      body: JSON.stringify({ sessionId: bootstrap.sessionId, sequence: ++sequence, ...body }) })).json();
    for (const songId of ['drunk-girls', 'tribulations', 'dance-yrself-clean']) {
      const selected = await post('/api/song', { songId, expectedRevision: app.controller.snapshot().revision });
      assert.equal(selected.outcome, 'accepted'); assert.equal(selected.view.song.id, songId); assert.equal(selected.view.audio.kind, 'off');
      assert.deepEqual(selected.view.song.compiled.inputBindings, DEFAULT_BUTTON_BINDINGS);
      assert.deepEqual(selected.view.defaultVoiceEffects, defaults.get(songId), 'Standby publishes the newly selected package defaults');
      if (songId === 'drunk-girls') {
        assert.equal(selected.view.song.compiled.authoredCues, undefined);
        assert.equal(preview.song.compiled?.playbackPairs?.length, 41);
        assert.equal(preview.song.compiled?.samplePitches?.length, 38);
        assert.deepEqual(selected.view.song.compiled.playbackPairs, preview.song.compiled.playbackPairs);
        assert.deepEqual(selected.view.song.compiled.samplePitches, preview.song.compiled.samplePitches);
        const operations = app.controller.snapshot().song.compiled?.authoredCues?.flatMap(cell => cell.actions.map(action => action.operation));
        assert.ok(operations?.includes('ru'));
        assert.ok(operations?.includes('cx'));
        assert.ok(operations?.includes('p'));
        const status = await (await fetch(`${profile.origin}/api/status`, { headers })).json();
        assert.deepEqual(status.song.compiled, selected.view.song.compiled);
        const fresh = decodeDeskBootstrap(await (await fetch(`${profile.origin}/api/session`, { headers })).json());
        const events = await fetch(`${profile.origin}/api/events`, { headers: { ...headers, 'X-Session-Id': fresh.sessionId } });
        const reader = events.body!.pipeThrough(new TextDecoderStream()).getReader();
        try {
          let data = '';
          while (!data.includes('\n\n')) {
            const chunk = await reader.read();
            assert.equal(chunk.done, false);
            data += chunk.value;
          }
          const publication = JSON.parse(data.split('\n')[0].slice(6));
          assert.equal(publication.type, 'desk');
          assert.deepEqual(publication.view.song.compiled, fresh.view.song.compiled);
          assert.equal(publication.view.song.compiled.authoredCues, undefined);
        } finally { await reader.cancel(); }
      }
    }
    await assert.rejects(stat(profile.runtimeRoot), { code: 'ENOENT' });
    const before = app.controller.snapshot();
    const unknown = await post('/api/song', { songId: 'not-installed', expectedRevision: before.revision });
    assert.equal(unknown.outcome, 'rejected'); assert.equal(app.controller.snapshot(), before);
    const bindings = decodeInputBindings([{ controlId: 'blue', target: { kind: 'cue-rows', rows: ['L1', 'L2'] } }, { controlId: 'yellow', target: { kind: 'cue-rows', rows: ['R1', 'R2'] } }]);
    const saved = await post('/api/button-bindings', { expectedRevision: before.revision, bindings });
    assert.equal(saved.outcome, 'accepted'); assert.deepEqual(saved.view.song.compiled.inputBindings, bindings);
    const stale = await post('/api/button-bindings', { expectedRevision: before.revision, bindings: [] });
    assert.equal(stale.outcome, 'rejected'); assert.deepEqual(app.controller.snapshot().song.compiled?.inputBindings, bindings);
    await post('/api/audio', { goal: 'on' });
    const ready = await until(() => {
      const view = app.controller.snapshot();
      return view.audio.kind === 'ready' ? { view, audio: view.audio } : undefined;
    });
    const target = { attempt: ready.audio.attempt, hostEpoch: ready.audio.performance.hostEpoch };
    const bindingGeneration = ready.audio.performance.state.inputRouting?.bindingGeneration;
    assert.ok(bindingGeneration);
    const command = (command: string, args: object) => post('/api/command', { target, command, args });
    const inputMap = decodePeripheralInputMap({
      sources: [
        { kind: 'linux', id: 'keys', interfaceNumber: 2, eventTypes: [0, 1], keyCodes: [41], relativeAxes: [] },
        { kind: 'linux', id: 'motion', interfaceNumber: 3, eventTypes: [0, 2], keyCodes: [], relativeAxes: [1] },
      ],
      switches: [{ controlId: 'blue', sourceId: 'keys', type: 1, code: 41 }],
      axis: { sourceId: 'motion', type: 2, code: 1 }, leds: [], confirmWiring: false,
    });
    let emitInput: ((event: HelperInput) => void) | undefined;
    let bridgeFailure: unknown;
    let binds = 0;
    let lightImage: number[] = [];
    const device: PeripheralDevice = {
      session: 1,
      snapshot: () => ({ type: 'ready', session: 1, version: 2, switches: [{ controlId: 'blue', state: 'released' }] }),
      subscribe: listener => { emitInput = listener; return () => { emitInput = undefined; }; },
      bind: () => { binds++; return '1 1 1 1'; },
      write: line => {
        if (!line.startsWith('light ')) return;
        const next = line.split(' ').slice(5).map(Number);
        if (lightImage.length) {
          assert.ok(next[LIGHT.LIGHT_SEQUENCE] >= lightImage[LIGHT.LIGHT_SEQUENCE], 'the I-PAC delivery fence rejects earlier light images');
          if (next[LIGHT.LIGHT_SEQUENCE] === lightImage[LIGHT.LIGHT_SEQUENCE]) assert.deepEqual(next, lightImage);
        }
        lightImage = next;
      },
      close: async () => {},
    };
    bridge = runPeripheralBridge({ version: 2, origin: profile.origin, tokenFile: profile.tokenFile, helperExecutable: '/unused/helpers/IPAC',
      inputMap, bindingRevision: 1, jiggle: { minimumTravel: 8, minimumReversal: 3 } }, abort.signal, device)
      .catch(error => { bridgeFailure = error; });
    const performance = () => {
      if (bridgeFailure) throw bridgeFailure;
      const audio = app.controller.snapshot().audio;
      assert.equal(audio.kind, 'ready', 'song switching leaves the original audio connection running');
      return audio.performance.state;
    };
    const producer = () => performance().inputRouting?.producers[0];
    const attached = await until(() => lightImage.length ? producer() : undefined);
    let observationSequence = 0;
    const button = async (down: boolean) => {
      assert.ok(emitInput, 'the original physical helper is still relaying');
      emitInput({ type: 'button', controlId: 'blue', session: device.session, sequence: ++observationSequence, down });
      return until(() => producer()?.lastSequence === observationSequence ? true : undefined, 'native did not acknowledge the physical observation');
    };
    assert.equal((await command('start', { bpm: 240, startBar: 1, endBar: 4, countInBars: 1 })).outcome, 'applied');
    await finishChartReference(app.controller, target);
    await until(() => performance().recording ? true : undefined, 'DYC opening recording did not start');
    assert.equal((await command('stop', {})).outcome, 'applied');
    await button(true);
    let previous = app.controller.snapshot();
    for (const songId of ['tribulations', 'drunk-girls', 'dance-yrself-clean']) {
      await until(() => app.controller.snapshot().revision !== previous.revision ? true : undefined);
      const selected = await post('/api/song', { songId, expectedRevision: previous.revision });
      assert.equal(selected.outcome, 'accepted', JSON.stringify(selected.error));
      assert.equal(selected.view.song.id, songId);
      assert.deepEqual(selected.view.song.compiled.inputBindings, bindings, 'the same saved assignments are sent with every song');
      assert.equal(selected.view.audio.kind, 'ready');
      assert.equal(selected.view.audio.attempt, target.attempt);
      assert.equal(selected.view.audio.performance.hostEpoch, target.hostEpoch);
      assert.equal(selected.view.audio.performance.state.phase, 'idle');
      const routing = selected.view.audio.performance.state.inputRouting;
      assert.equal(routing?.bindingGeneration, bindingGeneration, 'switching songs with the same binding table preserves the connected board');
      assert.equal(routing?.producers[0]?.session, attached.session);
      assert.equal(routing?.producers[0]?.heldMask, 1, 'holding a button through selection preserves its release barrier');
      assert.equal(routing?.producers[0]?.lastSequence, observationSequence);
      assert.equal(binds, 1, 'all songs use the same continuous peripheral bridge and LED binding');
      if (songId === 'tribulations') {
        const strum = tribulations.compiled?.takes.findIndex(take => take.id === 'tribulations/guitar/take-1');
        assert.ok(strum !== undefined && strum >= 0);
        assert.ok(previous.audio.kind === 'ready');
        const oldStart = await command('start', { expectedRunId: previous.audio.performance.state.runId });
        assert.equal(oldStart.outcome, 'rejected');
        assert.match(oldStart.error, /transport changed/i);
        const expectedRunId = performance().runId;
        assert.equal((await command('start', { bpm: 240, startBar: 13, endBar: 21, countInBars: 0, expectedRunId })).outcome, 'applied');
        const oldStop = await command('stop', { expectedRunId });
        assert.equal(oldStop.outcome, 'rejected');
        assert.match(oldStop.error, /transport changed/i);
        assert.equal(performance().phase, 'playing');
        assert.equal((await command('configureJiggle', { minimumTravel: 8, minimumReversal: 3 })).outcome, 'applied',
          'the board’s calibrated thresholds survive replacement');
        await until(() => performance().compiledTakes?.[strum]?.ready ? true : undefined,
          'the real Tribulations chart did not record its guitar take');
        assert.equal((await command('stop', {})).outcome, 'applied');
        assert.equal((await command('start', { bpm: 240, startBar: 40, endBar: 43, countInBars: 0 })).outcome, 'applied');
        await until(() => performance().bar === 40 ? true : undefined);
        await button(true);
        assert.equal(performance().compiledTakes?.[strum]?.playback, 'idle', 'holding through selection does not launch a new-song cue');
        await button(false);
        await button(true);
        await until(() => performance().compiledTakes?.[strum]?.playback === 'playing' ? true : undefined,
          'the fresh board press did not launch the written Tribulations guitar cue');
        assert.equal((await command('stop', {})).outcome, 'applied');
      } else {
        await button(false);
        await button(true);
      }
      const expected = defaults.get(songId);
      assert.deepEqual(selected.view.defaultVoiceEffects, expected);
      assert.deepEqual(selected.view.audio.performance.state.voiceEffects.map(({ profile, effects }: VoiceEffectConfiguration) => ({ profile, effects })), expected);
      assert.notEqual(selected.view.audio.performance.state.runId, previous.audio.kind === 'ready' && previous.audio.performance.state.runId);
      const staleSelection = await post('/api/song', { songId, expectedRevision: previous.revision });
      assert.equal(staleSelection.outcome, 'rejected');
      previous = app.controller.snapshot();
    }
    assert.equal((await app.controller.command(target, { command: 'start', args: {} })).outcome, 'applied');
    const whilePlaying = await post('/api/song', { songId: 'tribulations', expectedRevision: app.controller.snapshot().revision });
    assert.equal(whilePlaying.outcome, 'rejected');
    assert.match(whilePlaying.error, /Stop practice/);
    assert.equal((await app.controller.command(target, { command: 'stop', args: {} })).outcome, 'applied');
    abort.abort();
    await bridge;
    assert.equal(bridgeFailure, undefined);
    await until(() => performance().inputRouting?.producers.length === 0 ? true : undefined, 'closing the original bridge revokes its retained native lease');
    const failingHost = join(directory, 'failing-host');
    await writeFile(failingHost, '#!/bin/sh\nexit 42\n', { mode: 0o700 });
    await app.close(); app = await serveProfile({ ...configured, native: { ...configured.native, executable: failingHost } });
    assert.deepEqual(app.controller.snapshot().song.compiled?.inputBindings, bindings, 'the next server reads the actual SQLite authoring record');
    assert.equal(app.controller.snapshot().audio.kind, 'off');

    const fresh = decodeDeskBootstrap(await (await fetch(profile.origin + '/api/session', { headers })).json());
    let recoverySequence = 0;
    const recover = (route: string, body: object) => fetch(profile.origin + route, { method: 'POST', headers,
      body: JSON.stringify({ sessionId: fresh.sessionId, sequence: ++recoverySequence, ...body }) }).then(response => response.json());
    assert.equal((await recover('/api/audio', { goal: 'on' })).outcome, 'accepted');
    const fault = await until(() => {
      const view = app.controller.snapshot();
      return view.audio.kind === 'fault' ? view : undefined;
    });
    const invalid = await recover('/api/song', { songId: 'not-installed', expectedRevision: fault.revision });
    assert.equal(invalid.outcome, 'rejected');
    assert.equal(app.controller.snapshot(), fault, 'an invalid selection preserves the reported fault');
    const selected = await recover('/api/song', { songId: 'tribulations', expectedRevision: fault.revision });
    assert.equal(selected.outcome, 'accepted');
    assert.equal(selected.view.song.id, 'tribulations');
    assert.equal(selected.view.audio.kind, 'off');
  } finally {
    abort.abort();
    await bridge;
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('configuration locks audio and selection, commits no data on failure, and checks SQLite revision before activation', async () => {
  const { Effect } = await import('effect');
  const { PersistentDesk } = await import('../controller.js');
  const { loadInstalledSongCatalog } = await import('../song-catalog.js');
  const { SongBindingAuthority, prepareSongBindings } = await import('../song-bindings.js');
  const { directory, profile } = await fixture();
  const catalog = await Effect.runPromise(loadInstalledSongCatalog(profile.catalog));
  const authority = SongBindingAuthority.open(profile.authoringDatabase);
  const entry = catalog.get(catalog.initialSongId);
  const controller = new PersistentDesk(profile, entry.installed, { catalog, bindings: authority });
  const source = join(profile.catalog.entries[0].path, 'source.musicxml');
  const original = await readFile(source);
  const bindings = decodeInputBindings([{ controlId: 'blue', target: { kind: 'tempo' } }]);
  try {
    await writeFile(source, '<invalid/>');
    const failed = await controller.configureButtonBindings(controller.snapshot().revision, bindings);
    assert.equal(failed.outcome, 'rejected'); assert.equal(authority.read().revision, 0);
    await rm(source); execFileSync('/usr/bin/mkfifo', [source]);
    const pending = controller.configureButtonBindings(controller.snapshot().revision, bindings);
    assert.equal(controller.setAudio('on').outcome, 'rejected');
    assert.equal((await controller.selectSong(entry.id, controller.snapshot().revision)).outcome, 'rejected');
    await writeFile(source, original); assert.equal((await pending).outcome, 'accepted');
    assert.equal(controller.snapshot().audio.kind, 'off');
    await rm(source); await writeFile(source, original);
    const prepared = await prepareSongBindings(entry, []);
    await rm(source); execFileSync('/usr/bin/mkfifo', [source]);
    const before = controller.snapshot();
    const conflict = controller.configureButtonBindings(before.revision, bindings);
    const other = SongBindingAuthority.open(profile.authoringDatabase);
    try { other.save(prepared.bindings, authority.read().revision); } finally { other.close(); }
    await writeFile(source, original);
    assert.equal((await conflict).outcome, 'rejected'); assert.equal(controller.snapshot(), before, 'CAS failure cannot activate its prepared package');
    await rm(source); execFileSync('/usr/bin/mkfifo', [source]);
    const canceled = controller.configureButtonBindings(before.revision, bindings);
    const revisionBeforeClose = authority.read().revision;
    const closing = controller.close();
    await writeFile(source, original);
    assert.equal((await canceled).outcome, 'rejected'); await closing;
    assert.equal(authority.read().revision, revisionBeforeClose, 'shutdown before commit preserves authored bindings');
  } finally { await controller.close(); authority.close(); await rm(directory, { recursive: true, force: true }); }
});

test('authoring database cannot be created inside the public static root', async () => {
  const { directory, profile } = await fixture();
  const database = join(profile.staticRoot, 'private.sqlite');
  try { await assert.rejects(serveProfile({ ...profile, authoringDatabase: database }), /outside the static root/); await assert.rejects(stat(database)); }
  finally { await rm(directory, { recursive: true, force: true }); }
});
