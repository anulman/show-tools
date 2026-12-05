import assert from 'node:assert/strict';
import { createSocket, type RemoteInfo, type Socket } from 'node:dgram';
import { once } from 'node:events';
import { test, type TestContext } from 'node:test';
import { BirdDogVisca } from '../birddog-visca.js';

const loopback = '127.0.0.1';
const start = { pan: -291, tilt: 564, zoom: 1234 };

async function bindFixture(t: TestContext) {
  const socket = createSocket('udp4');
  t.after(() => socket.close());
  const listening = once(socket, 'listening');
  socket.bind(0, loopback);
  await listening;
  return socket;
}

async function fixture(t: TestContext) {
  const camera = await bindFixture(t);
  const port = new BirdDogVisca(loopback, camera.address().port);
  t.after(() => port.close());
  return { camera, port };
}

function nextPacket(camera: Socket) {
  return new Promise<{ bytes: Buffer; peer: RemoteInfo }>(resolve => {
    camera.once('message', (bytes, peer) => resolve({ bytes, peer }));
  });
}

function reply(sequence: number, payload: string) {
  const data = Buffer.from(payload, 'hex');
  const header = Buffer.from('0111000000000000', 'hex');
  header.writeUInt16BE(data.length, 2);
  header.writeUInt32BE(sequence, 4);
  return Buffer.concat([header, data]);
}

function send(camera: Socket, peer: RemoteInfo, bytes: Buffer) {
  return new Promise<void>((resolve, reject) => {
    camera.send(bytes, peer.port, peer.address, error => error ? reject(error) : resolve());
  });
}

async function complete(camera: Socket, peer: RemoteInfo, sequence: number) {
  await send(camera, peer, reply(sequence, '9042ff'));
  await send(camera, peer, reply(sequence, '9052ff'));
}

test('position inquiries require fresh framed replies from the camera', { timeout: 3000 }, async t => {
  const [{ camera, port }, unrelatedPeer] = await Promise.all([fixture(t), bindFixture(t)]);
  const panTiltRequest = nextPacket(camera);
  const result = port.readPosition(t.signal);
  const panTilt = await panTiltRequest;
  assert.equal(panTilt.bytes.toString('hex'), '011000050000000081090612ff');
  const zoomRequest = nextPacket(camera);

  const wrongValue = '90500000000000000000ff';
  await send(unrelatedPeer, panTilt.peer, reply(0, wrongValue));
  await send(camera, panTilt.peer, reply(1, wrongValue));
  const wrongType = reply(0, wrongValue);
  wrongType[1] = 0x10;
  await send(camera, panTilt.peer, wrongType);
  const wrongLength = reply(0, wrongValue);
  wrongLength[3] += 1;
  await send(camera, panTilt.peer, wrongLength);
  await send(camera, panTilt.peer, reply(0, '9050000000000000000f00'));
  await send(camera, panTilt.peer, reply(0, '90500000000000000010ff'));
  await send(camera, panTilt.peer, reply(0, '90500f0e0d0d00020304ff'));

  const zoom = await zoomRequest;
  assert.equal(zoom.bytes.toString('hex'), '011000050000000181090447ff');
  await send(camera, zoom.peer, reply(0, '905000000000ff'));
  await send(camera, zoom.peer, reply(1, '905000040d02ff'));
  assert.deepEqual(await result, start);
});

test('presets and trim send exact bounded commands and omit unchanged axes', { timeout: 3000 }, async t => {
  const { camera, port } = await fixture(t);
  const commands: readonly [string, () => Promise<void>][] = [
    ['01000007000000008101043f013fff', () => port.save(63, t.signal)],
    ['0100000f000000018101060201010f0f0f0f00020304ff', () => port.moveAbsolute({ ...start, pan: -1 }, t.signal, start)],
    ['01000009000000028101044704000000ff', () => port.moveAbsolute({ ...start, zoom: 0x4000 }, t.signal, start)],
    ['01000007000000038101043f023fff', () => port.recall(63, t.signal)],
  ];
  for (const [sequence, [expected, invoke]] of commands.entries()) {
    const next = nextPacket(camera);
    const mutation = invoke();
    const { bytes, peer } = await next;
    assert.equal(bytes.toString('hex'), expected);
    await complete(camera, peer, sequence);
    await mutation;
  }
  await port.moveAbsolute(start, t.signal, start);
  await assert.rejects(port.save(64, t.signal), /preset slot/);
  await assert.rejects(port.moveAbsolute({ ...start, zoom: 0x4001 }, t.signal, start), /coordinate range/);
  await assert.rejects(port.moveAbsolute({ ...start, tilt: 0x8000 }, t.signal, start), /coordinate range/);
  await assert.rejects(port.moveAbsolute({ ...start, pan: 1.5 }, t.signal, start), /coordinate range/);
});

test('a mutation with only a valid ACK times out without replay or a second write', { timeout: 6500 }, async t => {
  const [{ camera, port }, unrelatedPeer] = await Promise.all([fixture(t), bindFixture(t)]);
  const panTiltRequest = nextPacket(camera);
  const packets: Buffer[] = [];
  camera.on('message', bytes => packets.push(bytes));
  const motion = port.moveAbsolute({ ...start, pan: 0, zoom: 0 }, t.signal, start);
  const rejected = assert.rejects(motion, /VISCA reply timed out/);
  const { peer } = await panTiltRequest;
  await send(camera, peer, reply(0, '9051ff'));
  await send(camera, peer, reply(0, '9041ff'));
  await send(camera, peer, reply(0, '9052ff'));
  await send(camera, peer, reply(1, '9051ff'));
  await send(unrelatedPeer, peer, reply(0, '9051ff'));
  await rejected;
  assert.equal(packets.length, 1);
});

test('abort retires the exchange and a later command still requires its own completion', { timeout: 3000 }, async t => {
  const { camera, port } = await fixture(t);
  const abort = new AbortController();
  const firstRequest = nextPacket(camera);
  const first = port.recall(3, abort.signal);
  const rejected = assert.rejects(first, /fixture cancelled/);
  const original = await firstRequest;
  abort.abort(new Error('fixture cancelled'));
  await rejected;

  const nextRequest = nextPacket(camera);
  const next = port.save(4, t.signal);
  const retry = await nextRequest;
  assert.equal(retry.bytes.toString('hex'), '01000007000000018101043f0104ff');
  await complete(camera, original.peer, 0);
  await complete(camera, retry.peer, 1);
  await next;

  const closingRequest = nextPacket(camera);
  const closing = assert.rejects(port.recall(3, t.signal), /connection closed/);
  await closingRequest;
  port.close();
  port.close();
  await closing;
  await assert.rejects(port.readPosition(t.signal), /connection closed/);
});
