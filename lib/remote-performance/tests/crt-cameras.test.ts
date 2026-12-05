import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import { setTimeout } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { NodeWS } from '@effect/platform-node/NodeSocket';
import { Schema } from 'effect';
import { CrtCameraProfileSchema, decodeCrtCameraSelection, decodeCrtCameraSnapshot, decodeStudioCueSelection } from '../crt-camera-schema.js';
import { CrtCameras } from '../crt-cameras.js';
import { BirdDogPresetNames } from '../birddog-preset-names.js';
import { BirdDogMotion, type BirdDogPosition } from '../birddog-motion.js';
import { CrtCameraPreviews, MAX_CAMERA_SDP_BYTES } from '../crt-camera-previews.js';
import { createGateway } from '../gateway.js';
import { decodeDeskBootstrap } from '../session-schema.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PersistentDesk } from '../controller.js';
import { deskFixture, installedPackage, sessionProfile, until } from './session-fixture.js';

const token = '0123456789abcdef0123456789abcdef';
const origin = 'http://127.0.0.1:9999';
const headers = { authorization: 'Bearer ' + token, origin, 'content-type': 'application/json' };
const password = 'synthetic-camera-password';
const cameraPath = '/api/crt-cameras';
const studioPath = cameraPath + '/studio';
const allowlist = [
  { id: 'wide', label: 'Wide', sourceName: 'Capture A' },
  { id: 'close', label: 'Close', sourceName: 'Capture B' },
  { id: 'side', label: 'Side', sourceName: 'Capture C' },
];
const cameras = allowlist.map(({ id, label }) => ({ id, label }));
const readProfile = Schema.decodeUnknownSync(CrtCameraProfileSchema, { onExcessProperty: 'error' });
const connectionSettings = { passwordFile: '/private/secret', sceneCollection: 'Performance' };
const settings = { ...connectionSettings, group: 'CRT Cameras', cameras: allowlist };
const programSettings = {
  ...connectionSettings,
  mode: 'program-scenes',
  cameras: [
    { ...cameras[0], sceneName: 'CRT Wide' },
    { ...cameras[1], sceneName: 'CRT Close' },
    { ...cameras[2], sceneName: 'CRT Side' },
  ],
};

const studioCues = [
  { id: 'intermission', label: 'Intermission', sceneName: 'Intermission cue' },
  { id: 'opening', label: 'Opening', sceneName: 'Opening cue' },
];
const cueOptions = studioCues.map(({ id, label }) => ({ id, label }));
const studioReady = (programLabel: string | null) => ({ kind: 'ready', cues: cueOptions, programLabel });
const studioOffline = { kind: 'offline', cues: cueOptions, programLabel: null };

const decodeRequest = Schema.decodeUnknownSync(Schema.Struct({
  op: Schema.Int,
  d: Schema.Record(Schema.String, Schema.Unknown),
}));
const decodeToggle = Schema.decodeUnknownSync(Schema.Struct({
  sceneName: Schema.String, sceneItemId: Schema.Int, sceneItemEnabled: Schema.Boolean,
}));
type Item = { sceneItemId: number; sceneItemIndex: number; sceneItemEnabled: boolean; sourceName: string; inputKind: string | null };
type Toggle = { item: Item; enabled: boolean; respond(accepted?: boolean): void; socket: NodeWS.WebSocket };

const decodeSetProgram = Schema.decodeUnknownSync(Schema.Struct({ sceneUuid: Schema.String }), { onExcessProperty: 'error' });
type ProgramScene = { sceneName: string; sceneUuid: string };
type ProgramCut = { scene: ProgramScene; respond(accepted?: boolean): void };

async function fakeObs(t: TestContext, { requirePassword = true, sayHello = true, mode = 'group', records = false, studio = false } = {}) {
  const server = new NodeWS.WebSocketServer({ port: 0, host: '127.0.0.1' });
  t.after(async () => {
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const input = (sceneItemId: number, sceneItemIndex: number, sourceName: string, sceneItemEnabled: boolean): Item =>
    ({ sceneItemId, sceneItemIndex, sourceName, sceneItemEnabled, inputKind: 'av_capture_input' });
  const items = [
    input(7, 0, 'Capture A', true), input(11, 1, 'Capture B', false), input(15, 2, 'Capture C', false),
    { sceneItemId: 19, sceneItemIndex: 3, sourceName: 'Unmanaged graphic', sceneItemEnabled: true, inputKind: 'image_source' },
  ];
  const scenes = [...programSettings.cameras.map(camera => camera.sceneName), 'Opening cue', 'Intermission cue', 'Unmanaged example'].map((sceneName, index) => ({
    sceneName, sceneUuid: 'b1c5a938-4572-4a84-9bac-00000000000' + (index + 1),
  }));
  const obs = {
    recording: false,
    collection: 'Performance', connections: 0, requests: new Array<string>(), writes: new Array<[number, boolean]>(), items,
    scenes, program: scenes[0], preview: scenes[1], programWrites: new Array<string>(),
    beforeCollectionRead() {},
    onToggle: ({ item, enabled, respond }: Toggle) => { item.sceneItemEnabled = enabled; respond(); },
    onSetProgram: ({ scene, respond }: ProgramCut) => {
      obs.setExternalProgram(scene);
      respond();
    },
    setExternalProgram: (scene: ProgramScene) => {
      obs.program = scene;
      obs.event('CurrentProgramSceneChanged');
    },
    event: (eventType: string) => {
      for (const socket of server.clients) socket.send(JSON.stringify({ op: 5, d: { eventType } }));
    },
  };
  const hash = (value: string) => createHash('sha256').update(value).digest('base64');
  server.on('connection', socket => {
    obs.connections++;
    let identified = false;
    const send = (op: number, d: object) => socket.send(JSON.stringify({ op, d }));
    socket.on('message', raw => {
      const { op, d } = decodeRequest(JSON.parse(raw.toString()));
      if (op === 1) {
        assert.equal(d.rpcVersion, 1);
        assert.equal(d.authentication, hash(hash(password + 'salt') + 'challenge'));
        assert.equal(typeof d.eventSubscriptions, 'number');
        assert.equal(Number(d.eventSubscriptions) & 2, 2);
        identified = true;
        send(2, { negotiatedRpcVersion: 1 });
        return;
      }
      assert(identified);
      assert.equal(op, 6);
      const { requestId, requestType, requestData } = d;
      assert.equal(typeof requestId, 'string');
      assert(typeof requestType === 'string');
      obs.requests.push(requestType);
      const respond = (responseData?: object, accepted = true) =>
        send(7, { requestType, requestId, requestStatus: { result: accepted, code: accepted ? 100 : 600 }, responseData });
      switch (requestType) {
        case 'GetRecordStatus':
          respond(records ? { outputActive: obs.recording } : undefined, records);
          break;
        case 'StartRecord':
          if (!records || obs.recording) respond(undefined, false);
          else { obs.recording = true; respond(); }
          break;
        case 'GetSceneCollectionList':
          obs.beforeCollectionRead();
          respond({ currentSceneCollectionName: obs.collection, sceneCollections: ['Performance', 'Other'] });
          break;
        case 'GetGroupSceneItemList':
          assert.equal(mode, 'group');
          assert.deepEqual(requestData, { sceneName: 'CRT Cameras' });
          respond({ sceneItems: items });
          break;
        case 'SetSceneItemEnabled': {
          assert.equal(mode, 'group');
          const { sceneName, sceneItemId, sceneItemEnabled } = decodeToggle(requestData);
          assert.equal(sceneName, 'CRT Cameras');
          const item = items.find(candidate => candidate.sceneItemId === sceneItemId);
          assert(item);
          obs.writes.push([sceneItemId, sceneItemEnabled]);
          obs.onToggle({ item, enabled: sceneItemEnabled, respond: accepted => respond(undefined, accepted), socket });
          break;
        }
        case 'GetSceneList':
          assert.equal(mode, 'program-scenes');
          assert.equal(requestData, undefined);
          respond({
            scenes,
            currentProgramSceneName: obs.program.sceneName,
            currentProgramSceneUuid: obs.program.sceneUuid,
            currentPreviewSceneName: obs.preview.sceneName,
            currentPreviewSceneUuid: obs.preview.sceneUuid,
          });
          break;
        case 'SetCurrentProgramScene': {
          assert.equal(mode, 'program-scenes');
          const { sceneUuid } = decodeSetProgram(requestData);
          const scene = scenes.find(candidate => candidate.sceneUuid === sceneUuid);
          assert(scene);
          assert(programSettings.cameras.some(camera => camera.sceneName === scene.sceneName)
            || (studio && studioCues.some(cue => cue.sceneName === scene.sceneName)));
          obs.programWrites.push(sceneUuid);
          obs.onSetProgram({ scene, respond: accepted => respond(undefined, accepted) });
          break;
        }
        default: assert.fail('Unscoped OBS request ' + requestType);
      }
    });
    if (sayHello) send(0, { rpcVersion: 1, authentication: requirePassword ? { salt: 'salt', challenge: 'challenge' } : undefined });
  });
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  return { obs, url: 'ws://127.0.0.1:' + address.port };
}

async function desk(t: TestContext, crtCameras?: CrtCameras, controller = deskFixture()) {
  const server = createGateway({ host: '127.0.0.1', port: 0, origin, token: Buffer.from(token), staticRoot: '.', crtCameras }, controller);
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  const base = 'http://127.0.0.1:' + address.port;
  const send = (path: string, options?: RequestInit) => fetch(base + path, { headers, ...options });
  return {
    send,
    read: async () => {
      const response = await send(cameraPath);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      return decodeCrtCameraSnapshot(await response.json());
    },
    select: (cameraId: string) => send(cameraPath, { method: 'POST', body: JSON.stringify({ cameraId }) }),
    readStudio: async () => {
      const response = await send(studioPath);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      return response.json();
    },
    selectStudio: (cueId: string, options?: RequestInit) =>
      send(studioPath, { method: 'POST', body: JSON.stringify({ cueId }), ...options }),
  };
}

const previewPath = cameraPath + '/preview/';
const offerSdp = 'v=0\r\ns=Video offer\r\na=recvonly\r\n';
const answerSdp = 'v=0\r\ns=Video answer\r\na=sendonly\r\n';
const upstreamId = '71de43d8-89e4-4c50-aacc-2b43aecb537a';
const previewSettings = (baseUrl: string) => ({
  ...settings, url: 'ws://127.0.0.1:9998',
  preview: { baseUrl, credentials: { username: 'desk-preview', passwordFile: '/private/whep-secret' } },
  cameras: [{ ...allowlist[0], previewPath: 'phone' }, { ...allowlist[1], previewPath: 'facecam' }, allowlist[2]],
});

async function fakeWhep(t: TestContext, post: (response: ServerResponse) => unknown) {
  const requests: { method: string | undefined; path: string | undefined; authorization: string | undefined; body: string }[] = [];
  const upstream = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    requests.push({ method: request.method, path: request.url, authorization: request.headers.authorization, body: Buffer.concat(chunks).toString() });
    if (request.method === 'POST') await post(response);
    else response.writeHead(200).end();
  });
  t.after(async () => {
    upstream.closeAllConnections();
    await new Promise<void>(resolve => upstream.close(() => resolve()));
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const address = upstream.address();
  assert(address && typeof address !== 'string');
  const baseUrl = 'http://127.0.0.1:' + address.port;
  const profile = readProfile(previewSettings(baseUrl));
  const previews = new CrtCameraPreviews(profile, password);
  const api = await desk(t, new CrtCameras(profile, undefined, previews));
  const sdpHeaders = { ...headers, 'content-type': 'application/sdp' };
  const offer = (id = 'wide', options?: RequestInit) => api.send(previewPath + id, {
    method: 'POST', headers: sdpHeaders, body: offerSdp, ...options,
  });
  return { api, offer, requests, sdpHeaders };
}

test('preview profiles name distinct paths and one HTTP origin with private Basic credentials', () => {
  const valid = previewSettings('http://127.0.0.1:8889');
  assert.equal(readProfile(valid).preview?.baseUrl, valid.preview.baseUrl);
  for (const baseUrl of ['http://user:secret@localhost', 'https://localhost?token=hidden', 'https://localhost/extra', 'ftp://localhost']) {
    assert.throws(() => readProfile({ ...valid, preview: { ...valid.preview, baseUrl } }));
  }
  for (const path of ['../phone', '/phone', 'phone?track=1', 'phone/%2e%2e', 'facecam']) {
    assert.throws(() => readProfile({ ...valid, cameras: [{ ...allowlist[0], previewPath: path }, ...valid.cameras.slice(1)] }));
  }
  assert.throws(() => readProfile({ ...valid, preview: undefined }));
  assert.throws(() => readProfile({ ...valid, cameras: allowlist }));
  assert.throws(() => readProfile({ ...valid, preview: { baseUrl: valid.preview.baseUrl } }));
});

test('opens and retires only the allowlisted camera WHEP session, even while OBS is offline', async t => {
  const { api, offer, requests, sdpHeaders } = await fakeWhep(t, response => response.writeHead(201, {
    'content-type': 'application/sdp', location: '/phone/whep/' + upstreamId, link: '<turn:unused.example>; rel="ice-server"',
  }).end(answerSdp));
  assert.deepEqual(await api.read(), { kind: 'offline', cameras: [
    { ...cameras[0], previewEnabled: true }, { ...cameras[1], previewEnabled: true }, cameras[2],
  ] });
  assert.equal((await offer(undefined, { headers: { ...sdpHeaders, authorization: '' } })).status, 401);
  assert.equal((await offer(undefined, { headers: { ...sdpHeaders, origin: '' } })).status, 403);
  assert.equal((await offer(undefined, { headers: { ...sdpHeaders, origin: 'https://elsewhere.example' } })).status, 403);
  assert.equal((await offer(undefined, { headers })).status, 415);
  assert.equal((await offer(undefined, { body: 'not SDP' })).status, 400);
  assert.equal((await offer(undefined, { body: offerSdp + 'x'.repeat(MAX_CAMERA_SDP_BYTES) })).status, 413);
  assert.equal((await offer('wide?path=/different')).status, 404);
  assert.equal((await offer('side')).status, 404);
  assert.equal((await offer('unknown')).status, 404);
  assert.equal(requests.length, 0);

  const reply = await offer();
  const location = reply.headers.get('location');
  assert.equal(reply.status, 201);
  assert.equal(reply.headers.get('content-type'), 'application/sdp');
  assert.equal(reply.headers.get('cache-control'), 'no-store');
  assert.equal(reply.headers.get('link'), null);
  assert.equal(await reply.text(), answerSdp);
  assert(location !== null && location.startsWith(previewPath + 'wide/'));
  assert(!location.includes(upstreamId));
  assert.equal((await api.send(location, { method: 'PATCH' })).status, 405);
  assert.equal((await api.send(location, { method: 'DELETE', headers: { ...headers, origin: '' } })).status, 403);
  assert.equal((await api.send(location.replace('/wide/', '/close/'), { method: 'DELETE' })).status, 204);
  assert.deepEqual(requests.map(entry => entry.path), ['/phone/whep']);
  assert.equal((await api.send(location, { method: 'DELETE' })).status, 204);
  assert.equal((await api.send(location, { method: 'DELETE' })).status, 204);
  assert.deepEqual(requests, [
    { method: 'POST', path: '/phone/whep', authorization: 'Basic ' + Buffer.from('desk-preview:' + password).toString('base64'), body: offerSdp },
    { method: 'DELETE', path: '/phone/whep/' + upstreamId, authorization: 'Basic ' + Buffer.from('desk-preview:' + password).toString('base64'), body: '' },
  ]);
});

test('waits for a cold camera within the publisher startup window', async t => {
  const { offer } = await fakeWhep(t, async response => {
    await setTimeout(5500);
    response.writeHead(201, {
      'content-type': 'application/sdp', location: '/phone/whep/' + upstreamId,
    }).end(answerSdp);
  });
  assert.equal((await offer()).status, 201);
});

test('camera preview recovers after browsers drop their session handles', async t => {
  const { offer } = await fakeWhep(t, response => {
    response.writeHead(201, {
      'content-type': 'application/sdp', location: '/phone/whep/' + upstreamId,
    }).end(answerSdp);
  });
  for (let i = 0; i < 66; ++i) assert.equal((await offer()).status, 201);
});

test('rejects out-of-scope WHEP locations, redirects and oversized answers', async t => {
  let inspect: (response: ServerResponse) => void = () => {};
  const { offer, requests } = await fakeWhep(t, response => inspect(response));
  for (const location of ['/facecam/whep/' + upstreamId, '/phone/whep/' + upstreamId + '?next=/other', 'http://127.0.0.1:1/phone/whep/' + upstreamId]) {
    inspect = response => response.writeHead(201, { 'content-type': 'application/sdp', location }).end(answerSdp);
    const rejected = await offer();
    assert.equal(rejected.status, 502);
    assert.equal(rejected.headers.get('location'), null);
  }
  inspect = response => response.writeHead(307, { location: '/facecam/whep' }).end();
  assert.equal((await offer()).status, 502);
  assert.deepEqual(requests.map(entry => entry.path), Array<string>(4).fill('/phone/whep'));

  inspect = response => {
    response.writeHead(201, { 'content-type': 'application/sdp', location: '/phone/whep/' + upstreamId });
    response.write(answerSdp);
    response.end('x'.repeat(MAX_CAMERA_SDP_BYTES));
  };
  assert.equal((await offer()).status, 502);
  await t.waitFor(() => assert.equal(requests.at(-1)?.method, 'DELETE'));
  assert.equal(requests.at(-1)?.path, '/phone/whep/' + upstreamId);
});

test('Enable Audio starts OBS recording, and Start restores recording before native transport', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'obs-desk-'));
  const controller = new PersistentDesk(sessionProfile(directory), installedPackage().installed);
  t.after(async () => { await controller.close(); await rm(directory, { recursive: true, force: true }); });
  const { obs, url } = await fakeObs(t, { records: true });
  const api = await desk(t, new CrtCameras(readProfile({ ...settings, url }), password), controller);
  const { sessionId } = decodeDeskBootstrap(await (await api.send('/api/session')).json());
  const post = async (path: string, body: object) => {
    const response = await api.send(path, { method: 'POST', body: JSON.stringify({ sessionId, ...body }) });
    assert.equal(response.status, 200);
    return response.json();
  };
  assert.equal((await post('/api/audio', { sequence: 1, goal: 'on' })).outcome, 'accepted');
  assert.deepEqual(await api.read(), { kind: 'ready', cameras, selectedId: 'wide', recording: true });
  const live = await until(() => {
    const audio = controller.snapshot().audio;
    return audio.kind === 'ready' ? audio : undefined;
  });
  const target = { attempt: live.attempt, hostEpoch: live.performance.hostEpoch };
  const args = { bpm: 134, countInBars: 1, startBar: 1, endBar: 10 };
  const starts = () => obs.requests.filter(request => request === 'StartRecord').length;
  assert.equal((await post('/api/audio', { sequence: 2, goal: 'on' })).outcome, 'accepted');
  assert.equal(starts(), 1, 'Enable Audio keeps an existing OBS recording');
  obs.recording = false;
  const phases: boolean[] = [];
  const unsubscribe = controller.subscribe(value => {
    if (value.type === 'native' && value.performance.state.phase === 'count-in') phases.push(obs.recording);
  });
  try {
    assert.equal((await post('/api/command', { sequence: 3, target, command: 'start', args })).outcome, 'applied');
    await until(() => phases.length > 0 ? true : undefined);
    assert.deepEqual([...new Set(phases)], [true]);
    assert.equal(starts(), 2);
    assert.equal((await post('/api/command', { sequence: 4, target, command: 'stop', args: {} })).outcome, 'applied');
    assert.equal(obs.recording, true, 'Stopping the song leaves OBS recording');
  } finally { unsubscribe(); }
});

test('only authenticated Desk clients can read or submit a same-origin camera selection', async t => {
  const disabled = await desk(t);
  assert.equal((await disabled.send(cameraPath, { headers: {} })).status, 401);
  assert.deepEqual(await disabled.read(), { kind: 'disabled' });
  assert.equal((await disabled.select('wide')).status, 404);

  const { obs, url } = await fakeObs(t);
  const configured = await desk(t, new CrtCameras(readProfile({ ...settings, url }), password));
  const attempt = (body: object, requestHeaders = headers) => configured.send(cameraPath, {
    method: 'POST', headers: requestHeaders, body: JSON.stringify(body),
  });
  assert.equal((await attempt({ cameraId: 'close' }, { ...headers, authorization: '' })).status, 401);
  assert.equal((await attempt({ cameraId: 'close' }, { ...headers, origin: '' })).status, 403);
  assert.equal((await attempt({ cameraId: 'close' }, { ...headers, origin: 'https://different.example' })).status, 403);
  assert.equal((await attempt({ cameraId: 'close', sceneName: 'Another group' })).status, 400);
  assert.equal((await configured.select('unknown')).status, 400);
  assert.equal(obs.connections, 0);
});

test('cuts only direct allowlisted group inputs and publishes OBS readback', async t => {
  const { obs, url } = await fakeObs(t);
  const api = await desk(t, new CrtCameras(readProfile({ ...settings, url }), password));
  assert.deepEqual(await api.read(), { kind: 'ready', cameras, selectedId: 'wide' });
  const response = await api.select('close');
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { kind: 'ready', cameras, selectedId: 'close' });
  assert.deepEqual(obs.writes, [[11, true]]);
  assert.equal(obs.items[0].sceneItemEnabled, true);
  assert.equal(obs.items[3].sceneItemEnabled, true);

  assert.equal((await api.select('close')).status, 200);
  assert.deepEqual(obs.writes, [[11, true]]);
  obs.items[1].sceneItemEnabled = false;
  assert.deepEqual(await api.read(), { kind: 'ready', cameras, selectedId: 'wide' });
  obs.items[1].sceneItemEnabled = true;
  assert.deepEqual(await api.read(), { kind: 'ready', cameras, selectedId: 'close' });
  obs.items[2].sceneItemEnabled = true;
  assert.deepEqual(await api.read(), { kind: 'ready', cameras, selectedId: 'side' });
  const repair = await api.select('side');
  assert.equal(repair.status, 200);
  assert.deepEqual(await repair.json(), { kind: 'ready', cameras, selectedId: 'side' });

  obs.items[0].sceneItemEnabled = false;
  const fallback = await api.select('wide');
  assert.equal(fallback.status, 200);
  assert.deepEqual(await fallback.json(), { kind: 'ready', cameras, selectedId: 'wide' });
  assert.deepEqual(obs.writes, [[11, true], [11, false], [7, true], [15, false]]);
  assert.equal(obs.connections, 1);
});

test('refuses writes for an inactive collection, ambiguous camera, group input, or misplaced fallback', async t => {
  const { obs, url } = await fakeObs(t);
  const api = await desk(t, new CrtCameras(readProfile({ ...settings, url }), password));
  obs.collection = 'Other';
  const response = await api.select('close');
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), {
    error: 'The configured OBS scene collection is inactive', snapshot: { kind: 'offline', cameras },
  });
  assert.deepEqual(obs.requests, ['GetSceneCollectionList']);

  obs.collection = 'Performance';
  obs.items.push({ ...obs.items[1], sceneItemId: 20, sceneItemIndex: 4 });
  assert.equal((await api.select('close')).status, 503);
  obs.items.pop();
  const originalKind = obs.items[1].inputKind;
  obs.items[1].inputKind = null;
  assert.equal((await api.select('close')).status, 503);
  obs.items[1].inputKind = originalKind;
  obs.items[0].sceneItemIndex = 4;
  assert.equal((await api.select('close')).status, 503);
  assert.deepEqual(obs.writes, []);
  assert.equal(obs.items[0].sceneItemEnabled, true);
});

test('keeps the old feed when OBS rejects or fails to confirm enabling the target', async t => {
  const { obs, url } = await fakeObs(t);
  const api = await desk(t, new CrtCameras(readProfile({ ...settings, url }), password));
  obs.items[2].sceneItemEnabled = true;
  obs.onToggle = ({ respond }) => respond(false);
  assert.equal((await api.select('close')).status, 503);
  obs.onToggle = ({ respond }) => respond();
  assert.equal((await api.select('close')).status, 503);
  assert.deepEqual(await api.read(), { kind: 'ready', cameras, selectedId: 'side' });
  assert.deepEqual(obs.writes, [[11, true], [11, true]]);
});

test('serializes overlapping cuts without delaying urgent audio off', async t => {
  const { obs, url } = await fakeObs(t);
  const base = deskFixture();
  const audioGoals: string[] = [];
  const api = await desk(t, new CrtCameras(readProfile({ ...settings, url }), password), deskFixture({
    setAudio: goal => { audioGoals.push(goal); return base.setAudio(goal); },
  }));
  let resume = () => {};
  const held = new Promise<void>(resolve => {
    const apply = obs.onToggle;
    obs.onToggle = toggle => {
      obs.onToggle = apply;
      resume = () => apply(toggle);
      resolve();
    };
  });

  const first = api.select('close');
  await held;
  const second = api.select('side');
  const session = decodeDeskBootstrap(await (await api.send('/api/session')).json());
  const audio = await api.send('/api/audio', {
    method: 'POST', body: JSON.stringify({ sessionId: session.sessionId, sequence: 1, goal: 'off' }),
  });
  assert.equal(audio.status, 200);
  assert.deepEqual(audioGoals, ['off']);
  assert.deepEqual(obs.writes, [[11, true]]);
  resume();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.deepEqual(obs.writes, [[11, true], [15, true], [11, false]]);
  assert.deepEqual(await api.read(), { kind: 'ready', cameras, selectedId: 'side' });
});

test('pauses for a collection transition and cancels follow-on writes for the current cut', async t => {
  const { obs, url } = await fakeObs(t);
  const api = await desk(t, new CrtCameras(readProfile({ ...settings, url }), password));
  obs.onToggle = ({ item, enabled, respond }) => {
    item.sceneItemEnabled = enabled;
    obs.event('CurrentSceneCollectionChanging');
    respond();
  };
  assert.equal((await api.select('close')).status, 503);
  assert.deepEqual(obs.writes, [[11, true]]);
  const requestCount = obs.requests.length;
  assert.deepEqual(await api.read(), { kind: 'offline', cameras });
  assert.equal(obs.requests.length, requestCount);
  assert.equal(obs.items[0].sceneItemEnabled, true);

  obs.event('CurrentSceneCollectionChanged');
  const recovered = await api.read();
  if (recovered.kind === 'offline') {
    // HTTP and WebSocket travel independently, so allow OBS's event to arrive first.
    await setTimeout(25);
    assert.deepEqual(await api.read(), { kind: 'ready', cameras, selectedId: 'close' });
  } else {
    assert.deepEqual(recovered, { kind: 'ready', cameras, selectedId: 'close' });
  }
  assert.deepEqual(obs.writes, [[11, true]]);
});

test('reports an uncertain cut on silence, reconnects for a later read, and never replays the mutation', async t => {
  const { obs, url } = await fakeObs(t);
  const api = await desk(t, new CrtCameras(readProfile({ ...settings, url }), password));
  obs.onToggle = ({ item, enabled }) => { item.sceneItemEnabled = enabled; };
  const response = await api.select('close');
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: 'OBS request timed out', snapshot: { kind: 'offline', cameras } });
  assert.deepEqual(obs.writes, [[11, true]]);
  assert.deepEqual(await api.read(), { kind: 'offline', cameras });
  await setTimeout(1100);
  assert.deepEqual(await api.read(), { kind: 'ready', cameras, selectedId: 'close' });
  assert.deepEqual(obs.writes, [[11, true]]);
  assert.equal(obs.connections, 2);
});

test('refuses OBS without password authentication and bounds a silent handshake', async t => {
  const noAuth = await fakeObs(t, { requirePassword: false });
  const noAuthApi = await desk(t, new CrtCameras(readProfile({ ...settings, url: noAuth.url }), password));
  assert.equal((await noAuthApi.select('close')).status, 503);
  assert.deepEqual(noAuth.obs.requests, []);

  const silent = await fakeObs(t, { sayHello: false });
  const silentApi = await desk(t, new CrtCameras(readProfile({ ...settings, url: silent.url }), password));
  const response = await silentApi.select('close');
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: 'OBS connection timed out', snapshot: { kind: 'offline', cameras } });
  assert.deepEqual(silent.obs.requests, []);
});

test('the Desk and external controllers share Program, including noncamera cues', async t => {
  const { obs, url } = await fakeObs(t, { mode: 'program-scenes' });
  const api = await desk(t, new CrtCameras(readProfile({ ...programSettings, url }), password));
  const [wide, close, side, cue] = obs.scenes;
  assert.equal((await api.select('opening')).status, 400);
  assert.equal((await api.send(cameraPath, {
    method: 'POST', body: JSON.stringify({ cameraId: 'close', sceneUuid: cue.sceneUuid }),
  })).status, 400);
  assert.equal(obs.connections, 0);

  assert.equal(obs.preview.sceneName, close.sceneName);
  assert.deepEqual(await api.read(), { kind: 'ready', cameras, selectedId: 'wide' });
  obs.setExternalProgram(side);
  assert.deepEqual(await api.read(), { kind: 'ready', cameras, selectedId: 'side' });
  obs.setExternalProgram(cue);
  assert.deepEqual(await api.read(), { kind: 'ready', cameras, selectedId: null });
  assert.deepEqual(obs.programWrites, []);
  assert.equal(obs.program, cue);

  const response = await api.select('close');
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { kind: 'ready', cameras, selectedId: 'close' });
  assert.equal(obs.program, close);
  assert.equal((await api.select('close')).status, 200);
  assert.deepEqual(obs.programWrites, [close.sceneUuid]);

  obs.setExternalProgram(wide);
  assert.deepEqual(await api.read(), { kind: 'ready', cameras, selectedId: 'wide' });
  assert.deepEqual(obs.programWrites, [close.sceneUuid]);
});

test('BirdDog framing works on air and OBS cuts continue during camera motion', { timeout: 10000 }, async t => {
  const { obs, url } = await fakeObs(t, { mode: 'program-scenes' });
  const [wide, birdDogScene] = obs.scenes;
  const trim = { minimum: -100, maximum: 100, step: 10 };
  const profile = readProfile({
    ...programSettings, url,
    preview: { baseUrl: 'http://127.0.0.1:8889', credentials: { username: 'fixture', passwordFile: '/private/whep-secret' } },
    cameras: [programSettings.cameras[0], { ...programSettings.cameras[1], previewPath: 'birddog' }, programSettings.cameras[2]],
    birdDog: {
      protocol: 'visca-ptzoptics-tcp', cameraId: 'close', host: '192.168.0.5', offAirSceneUuids: [wide.sceneUuid],
      presets: [{ id: 'wide', label: 'Wide', slot: 0 }, { id: 'keys', label: 'Keys', slot: 1 }],
      trim: { pan: trim, tilt: trim, zoom: { minimum: 0, maximum: 100, step: 10 } },
    },
  });
  assert(profile.birdDog);
  let position = { pan: 0, tilt: 0, zoom: 0 };
  const presets = new Map<number, BirdDogPosition>([[0, position]]);
  const mutations: string[] = [];
  let indicateRecall = () => {};
  const entered = new Promise<void>(resolve => { indicateRecall = resolve; });
  let finishRecall = () => {};
  const release = new Promise<void>(resolve => { finishRecall = resolve; });
  const motion = new BirdDogMotion({
    ...profile.birdDog,
    port: {
      readPosition: async () => position,
      moveAbsolute: async next => { position = next; mutations.push('nudge'); },
      save: async slot => { presets.set(slot, position); mutations.push('save ' + slot); },
      recall: async slot => {
        const saved = presets.get(slot);
        assert(saved);
        position = saved;
        mutations.push('recall ' + slot);
        if (slot === 1) { indicateRecall(); await release; }
      },
    },
  });
  const root = await mkdtemp(join(tmpdir(), 'ptz-names-'));
  const namePath = join(root, 'presets.sqlite');
  const api = await desk(t, new CrtCameras(profile, password, new CrtCameraPreviews(profile, password), motion,
    BirdDogPresetNames.open(namePath)));
  t.after(() => rm(root, { recursive: true, force: true }));
  const rename = (label: string, options: { expected?: string; auth?: typeof headers; id?: string } = {}) =>
    api.send(cameraPath + '/ptz/preset-name', { method: 'POST', headers: options.auth ?? headers,
      body: JSON.stringify({ cameraId: 'close', presetId: options.id ?? 'keys', expected: options.expected ?? 'Keys', label }) });

  const ptz = (action: object, auth = headers, cameraId = 'close') => api.send(cameraPath + '/ptz',
    { method: 'POST', headers: auth, body: JSON.stringify({ cameraId, action }) });
  const nudge = { kind: 'nudge', pan: 1, tilt: 0, zoom: 0 };
  const initial = await api.read();
  assert.equal(initial.kind, 'ready');
  assert.deepEqual(initial.cameras[1].ptz, {
    presets: [{ id: 'wide', label: 'Wide' }, { id: 'keys', label: 'Keys' }], offAir: true,
  });
  assert.equal((await ptz(nudge, { ...headers, authorization: 'Bearer wrong' })).status, 401);
  assert.equal((await ptz(nudge, { ...headers, origin: 'http://example.com' })).status, 403);
  assert.equal((await ptz({ ...nudge, pan: 2 })).status, 400);
  assert.equal((await ptz({ ...nudge, zoom: 1 })).status, 400);
  assert.equal((await ptz(nudge, headers, 'wide')).status, 404);
  assert.equal((await ptz({ kind: 'save', preset: 'unknown' })).status, 409);
  assert.equal((await ptz({ kind: 'aim', across: 2, down: 0 })).status, 400);
  assert.equal((await ptz({ kind: 'zoom', steps: 0 })).status, 400);
  obs.setExternalProgram(birdDogScene);
  assert.equal((await ptz(nudge)).status, 204);
  assert.equal(obs.program, birdDogScene);
  assert.deepEqual(obs.programWrites, []);

  obs.setExternalProgram(wide);
  assert.equal((await ptz({ kind: 'save', preset: 'keys' })).status, 204);
  assert.equal((await ptz({ kind: 'recall', preset: 'wide' })).status, 204);
  assert.equal(position.pan, 0);
  const recall = ptz({ kind: 'recall', preset: 'keys' });
  try {
    await Promise.race([entered, recall.then(response => { assert.fail('Recall ended before the camera acknowledged it: ' + response.status); })]);
    assert.equal((await api.select('close')).status, 200);
    assert.equal((await ptz(nudge)).status, 409);
    assert.equal((await rename('Piano', { auth: { ...headers, authorization: 'Bearer wrong' } })).status, 401);
    assert.equal((await rename('Piano', { auth: { ...headers, origin: 'https://other.invalid' } })).status, 403);
    assert.equal((await rename('Piano', { id: 'unknown' })).status, 404);
    assert.equal((await rename('Two\nlines')).status, 400);
    assert.equal((await rename('wide')).status, 409);
    assert.equal((await rename('Piano')).status, 204);
    assert.equal((await rename('Piano')).status, 204);
    assert.equal((await rename('Stale edit')).status, 409);
    const renamed = await api.read();
    assert.equal(renamed.kind, 'ready');
    assert.equal(renamed.cameras[1].ptz?.presets[1].label, 'Piano');
    assert.equal(obs.program, birdDogScene);
    assert.deepEqual(obs.programWrites, [birdDogScene.sceneUuid]);
  } finally { finishRecall(); }
  assert.equal((await recall).status, 204);
  assert.equal(position.pan, 10);
  assert.equal((await api.select('close')).status, 200);
  assert.equal(obs.program, birdDogScene);
  assert.deepEqual(mutations, ['nudge', 'save 1', 'recall 0', 'recall 1']);

  const reopened = BirdDogPresetNames.open(namePath);
  try {
    assert.deepEqual(reopened.read('close', profile.birdDog.presets), [
      { id: 'wide', slot: 0, label: 'Wide' }, { id: 'keys', slot: 1, label: 'Piano' },
    ]);
    assert.equal(reopened.read('close', [{ id: 'keys', slot: 2, label: 'Keys' }])[0].label, 'Keys');
  } finally { reopened.close(); }
});

test('refuses Program cuts outside the active collection or with ambiguous main canvas scene identities', async t => {
  const { obs, url } = await fakeObs(t, { mode: 'program-scenes' });
  const api = await desk(t, new CrtCameras(readProfile({ ...programSettings, url }), password));
  const [wide, close] = obs.scenes;
  obs.collection = 'Other';
  assert.equal((await api.select('close')).status, 503);
  assert.deepEqual(obs.requests, ['GetSceneCollectionList']);
  obs.collection = 'Performance';

  obs.scenes.push({ ...close, sceneUuid: 'b1c5a938-4572-4a84-9bac-000000000005' });
  assert.equal((await api.select('close')).status, 503);
  obs.scenes.pop();
  obs.scenes.push({ sceneName: 'Different name', sceneUuid: close.sceneUuid.toUpperCase() });
  assert.equal((await api.select('close')).status, 503);
  obs.scenes.pop();
  obs.scenes[1] = { ...close, sceneName: close.sceneName.toLowerCase() };
  assert.equal((await api.select('close')).status, 503);
  obs.scenes[1] = close;
  obs.program = { ...wide, sceneUuid: close.sceneUuid };
  assert.equal((await api.select('close')).status, 503);

  assert.deepEqual(await api.read(), { kind: 'offline', cameras });
  assert.deepEqual(obs.programWrites, []);
});

test('requires observed Program after a cut and never replays an uncertain mutation', async t => {
  const { obs, url } = await fakeObs(t, { mode: 'program-scenes' });
  const api = await desk(t, new CrtCameras(readProfile({ ...programSettings, url }), password));
  const [, close, side, cue] = obs.scenes;
  obs.onSetProgram = ({ respond }) => {
    obs.setExternalProgram(cue);
    respond();
  };
  const unconfirmed = await api.select('close');
  assert.equal(unconfirmed.status, 503);
  assert.deepEqual(await unconfirmed.json(), {
    error: 'OBS did not confirm the CRT camera Program cut', snapshot: { kind: 'offline', cameras },
  });
  assert.deepEqual(await api.read(), { kind: 'ready', cameras, selectedId: null });
  obs.onSetProgram = ({ scene }) => obs.setExternalProgram(scene);
  assert.equal((await api.select('side')).status, 503);
  assert.deepEqual(obs.programWrites, [close.sceneUuid, side.sceneUuid]);

  await setTimeout(1100);
  assert.deepEqual(await api.read(), { kind: 'ready', cameras, selectedId: 'side' });
  assert.deepEqual(obs.programWrites, [close.sceneUuid, side.sceneUuid]);
  assert.equal(obs.connections, 2);
});

test('authorizes Studio Program reads and accepts only same-origin allowlisted cue IDs', async t => {
  const disabled = await desk(t);
  assert.deepEqual(await disabled.readStudio(), { kind: 'disabled' });
  assert.equal((await disabled.selectStudio('opening')).status, 404);

  const { obs, url } = await fakeObs(t, { mode: 'program-scenes', studio: true });
  const api = await desk(t, new CrtCameras(readProfile({ ...programSettings, studioCues, url }), password));
  assert.equal((await api.send(studioPath, { headers: {} })).status, 401);
  assert.equal((await api.selectStudio('opening', { headers: { ...headers, authorization: '' } })).status, 401);
  const { authorization, 'content-type': contentType } = headers;
  assert.equal((await api.selectStudio('opening', { headers: { authorization, 'content-type': contentType } })).status, 403);
  assert.equal((await api.selectStudio('opening', { headers: { ...headers, origin: 'https://untrusted.example' } })).status, 403);
  assert.equal((await api.selectStudio('unmanaged-example')).status, 400);
  assert.equal((await api.selectStudio('wide')).status, 400);
  assert.equal((await api.selectStudio('opening', { body: JSON.stringify({ cueId: 'opening', sceneName: 'Unmanaged example' }) })).status, 400);
  const method = await api.send(studioPath, { method: 'PUT' });
  assert.equal(method.status, 405);
  assert.equal(method.headers.get('allow'), 'GET, POST');
  assert.equal(obs.connections, 0);

  const [, , , opening, intermission, unmanaged] = obs.scenes;
  assert.deepEqual(await api.readStudio(), studioReady('Wide'));
  const accepted = await api.selectStudio('opening');
  assert.equal(accepted.status, 200);
  assert.deepEqual(await accepted.json(), studioReady('Opening'));
  assert.deepEqual(await api.read(), { kind: 'ready', cameras, selectedId: null });
  assert.equal((await api.selectStudio('opening')).status, 200);
  assert.deepEqual(obs.programWrites, [opening.sceneUuid]);
  obs.setExternalProgram(intermission);
  assert.deepEqual(await api.readStudio(), studioReady('Intermission'));
  obs.setExternalProgram(unmanaged);
  assert.deepEqual(await api.readStudio(), studioReady(null));
  assert.deepEqual(obs.programWrites, [opening.sceneUuid]);
});

test('blocks stale camera takes after a Studio cue and unlocks when OBS returns to a camera', async t => {
  const { obs, url } = await fakeObs(t, { mode: 'program-scenes', studio: true });
  const controls = new CrtCameras(readProfile({ ...programSettings, studioCues, url }), password);
  const api = await desk(t, controls);
  const [wide, close, , opening, intermission, unmanaged] = obs.scenes;
  assert.deepEqual(await api.read(), { kind: 'ready', cameras, selectedId: 'wide' });

  const arrival = new Promise<ProgramCut>(resolve => { obs.onSetProgram = resolve; });
  const cue = api.selectStudio('opening');
  const cut = await Promise.race([arrival, cue.then(response => assert.fail('Cue ended early: ' + response.status))]);
  const cameraId = decodeCrtCameraSelection({ cameraId: 'close' }).cameraId;
  const staleTake = controls.select(cameraId);
  obs.setExternalProgram(cut.scene);
  cut.respond();
  obs.onSetProgram = ({ scene, respond }) => { obs.setExternalProgram(scene); respond(); };
  assert.equal((await cue).status, 200);
  assert.equal((await staleTake).kind, 'locked');

  for (const scene of [opening, intermission, unmanaged]) {
    obs.setExternalProgram(scene);
    const rejected = await api.select('close');
    assert.equal(rejected.status, 409);
    assert.deepEqual(await rejected.json(), { error: 'Camera takes are locked until OBS returns to live cameras.' });
    assert.deepEqual(obs.programWrites, [opening.sceneUuid]);
  }

  obs.setExternalProgram(wide);
  let collectionReads = 0;
  obs.beforeCollectionRead = () => {
    if (++collectionReads === 2) obs.setExternalProgram(intermission);
  };
  const interrupted = await api.select('close');
  assert.equal(interrupted.status, 503);
  assert.equal((await interrupted.json()).error, 'OBS Program changed before the camera take');
  assert.deepEqual(obs.programWrites, [opening.sceneUuid]);

  obs.setExternalProgram(wide);
  assert.equal((await api.select('close')).status, 200);
  assert.deepEqual(obs.programWrites, [opening.sceneUuid, close.sceneUuid]);
});

test('leaves camera controls available when Studio cues are offline and confirms every cue cut', async t => {
  const { obs, url } = await fakeObs(t, { mode: 'program-scenes', studio: true });
  const api = await desk(t, new CrtCameras(readProfile({ ...programSettings, studioCues, url }), password));
  const [wide, , , opening] = obs.scenes;
  obs.collection = 'Other';
  assert.deepEqual(await api.readStudio(), studioOffline);
  assert.equal((await api.selectStudio('opening')).status, 503);
  obs.collection = 'Performance';

  obs.scenes[3] = { ...opening, sceneName: 'Renamed opening' };
  assert.deepEqual(await api.readStudio(), studioOffline);
  assert.equal((await api.selectStudio('opening')).status, 503);
  assert.deepEqual(obs.programWrites, []);
  assert.equal((await api.select('close')).status, 200);
  obs.scenes[3] = opening;

  obs.onSetProgram = ({ respond }) => { obs.setExternalProgram(wide); respond(); };
  const unconfirmed = await api.selectStudio('opening');
  assert.equal(unconfirmed.status, 503);
  assert.deepEqual(await unconfirmed.json(), { error: 'OBS did not confirm the Studio cue Program cut' });
  assert.deepEqual(await api.readStudio(), studioReady('Wide'));
  assert.deepEqual(obs.programWrites, [obs.scenes[1].sceneUuid, opening.sceneUuid]);
});

test('serializes Studio cues with camera cuts and recording and skips disconnected queued cue requests', async t => {
  const { obs, url } = await fakeObs(t, { mode: 'program-scenes', studio: true, records: true });
  const controls = new CrtCameras(readProfile({ ...programSettings, studioCues, url }), password);
  const api = await desk(t, controls);
  const arrival = new Promise<ProgramCut>(resolve => { obs.onSetProgram = resolve; });
  const first = api.selectStudio('opening');
  const cut = await Promise.race([arrival, first.then(response => assert.fail('Cue ended early: ' + response.status))]);
  try {
    const cameraId = decodeCrtCameraSelection({ cameraId: 'close' }).cameraId;
    const cueId = decodeStudioCueSelection({ cueId: 'intermission' }).cueId;
    const client = new AbortController();
    const queued = controls.selectStudioCue(cueId, client.signal);
    const competing = await controls.select(cameraId);
    assert.equal(competing.kind, 'busy');
    const recording = controls.ensureRecording();
    assert.equal(obs.recording, false);
    assert.deepEqual(obs.programWrites, [cut.scene.sceneUuid]);
    client.abort();
    obs.setExternalProgram(cut.scene);
    cut.respond();
    assert.equal((await first).status, 200);
    assert.deepEqual(await queued, { kind: 'unavailable', error: 'The Studio cue request was canceled' });
    await recording;
    assert.equal(obs.recording, true);
    assert.deepEqual(obs.requests.slice(-6), ['SetCurrentProgramScene', 'GetSceneCollectionList', 'GetSceneList',
      'GetSceneCollectionList', 'GetRecordStatus', 'StartRecord']);
    assert.deepEqual(obs.programWrites, [cut.scene.sceneUuid]);
    assert.equal(obs.connections, 1);
  } finally {
    obs.onSetProgram = ({ scene, respond }) => { obs.setExternalProgram(scene); respond(); };
  }
});

test('validates the private camera profile defensively', () => {
  const url = 'wss://obs.example/endpoint';
  assert.doesNotThrow(() => readProfile({ ...settings, url }));
  assert.throws(() => readProfile({ ...settings, url, password: 'inline secret' }));
  assert.throws(() => readProfile({ ...settings, url: 'https://obs.example' }));
  assert.throws(() => readProfile({ ...settings, url: 'ws://user:secret@obs.example' }));
  assert.throws(() => readProfile({ ...settings, url: 'ws://obs.example?secret=value' }));
  assert.throws(() => readProfile({ ...settings, url, passwordFile: 'relative.txt' }));
  assert.throws(() => readProfile({ ...settings, url, cameras: [allowlist[0], { ...allowlist[1], id: 'wide' }] }));
  assert.throws(() => readProfile({ ...settings, url, cameras: [allowlist[0], { ...allowlist[1], sourceName: 'Capture A' }] }));
  assert.doesNotThrow(() => readProfile({ ...programSettings, url }));
  assert.doesNotThrow(() => readProfile({ ...programSettings, url, studioCues }));
  assert.throws(() => readProfile({ ...settings, url, studioCues }));
  assert.throws(() => readProfile({ ...programSettings, url, studioCues: [studioCues[0], studioCues[0]] }));
  assert.throws(() => readProfile({ ...programSettings, url, studioCues: [studioCues[0], { ...studioCues[1], sceneName: studioCues[0].sceneName }] }));
  assert.throws(() => readProfile({ ...programSettings, url, studioCues: [{ ...studioCues[0], id: 'bad ID' }] }));
  assert.throws(() => readProfile({ ...programSettings, url, studioCues: [{ ...studioCues[0], label: '\n' }] }));
  assert.throws(() => readProfile({ ...settings, url, mode: 'program-scenes' }));
  assert.throws(() => readProfile({ ...settings, url, mode: 'unknown' }));
  assert.throws(() => readProfile({ ...programSettings, url, group: 'CRT Cameras' }));
  assert.throws(() => readProfile({ ...programSettings, url, cameras: allowlist }));
  const [wide, close] = programSettings.cameras;
  assert.throws(() => readProfile({ ...programSettings, url, cameras: [wide, { ...close, sourceName: 'Capture B' }] }));
  assert.throws(() => readProfile({ ...programSettings, url, cameras: [wide, { ...close, id: wide.id }] }));
  assert.throws(() => readProfile({ ...programSettings, url, cameras: [wide, { ...close, sceneName: wide.sceneName }] }));
});
