import assert from 'node:assert/strict';
import { createSocket, type RemoteInfo, type Socket } from 'node:dgram';
import { once } from 'node:events';
import { createServer, type Socket as TcpSocket } from 'node:net';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { BirdDogCommandError, BirdDogMotion, BirdDogReadError } from '../birddog-motion.js';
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
  const port = new BirdDogVisca(loopback, { port: camera.address().port });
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

async function tcpFixture(t: TestContext) {
  const sockets = new Set<TcpSocket>();
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => sockets.delete(socket));
  });
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    return new Promise<void>(resolve => server.close(() => resolve()));
  });
  server.listen(0, loopback);
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  const port = new BirdDogVisca(loopback, { port: address.port, protocol: 'visca-ptzoptics-tcp' });
  t.after(() => port.close());
  const next = () => new Promise<{ socket: TcpSocket; payload: string }>(resolve => {
    server.once('connection', socket => {
      const chunks: Buffer[] = [];
      const read = (chunk: Buffer) => {
        chunks.push(chunk);
        if (!chunk.includes(0xff)) return;
        socket.off('data', read);
        resolve({ socket, payload: Buffer.concat(chunks).toString('hex') });
      };
      socket.on('data', read);
    });
  });
  return { port, next, sockets, server, address };
}

test('raw TCP position handles split and joined frames on a separate connection per inquiry', { timeout: 3000 }, async t => {
  const { port, next } = await tcpFixture(t);
  const panTiltRequest = next();
  const reading = port.readPosition(t.signal);
  const panTilt = await panTiltRequest;
  assert.equal(panTilt.payload, '81090612ff');
  const zoomRequest = next();
  panTilt.socket.write(Buffer.from('905000000000ff90500f0e0d', 'hex'));
  await delay(20);
  panTilt.socket.write(Buffer.from('0d00020304ff', 'hex'));
  const zoom = await zoomRequest;
  assert.equal(zoom.payload, '81090447ff');
  assert.notEqual(zoom.socket, panTilt.socket);
  zoom.socket.write(Buffer.from('905000040d02ff', 'hex'));
  assert.deepEqual(await reading, start);
});

test('raw TCP drops an ACK-only exchange and a new connection needs its own matching completion', { timeout: 7000 }, async t => {
  const { port, next, sockets } = await tcpFixture(t);
  const recallRequest = next();
  const rejected = assert.rejects(port.recall(3, t.signal), /VISCA reply timed out/);
  const recall = await recallRequest;
  assert.equal(recall.payload, '8101043f0203ff');
  const retired = once(recall.socket, 'close');
  recall.socket.write(Buffer.from('9051ff9041ff9052ff', 'hex'));
  await rejected;
  await retired;
  assert.equal(sockets.size, 0);

  const saveRequest = next();
  const saved = port.save(4, t.signal);
  const save = await saveRequest;
  assert.equal(save.payload, '8101043f0104ff');
  assert.notEqual(save.socket, recall.socket);
  save.socket.write(Buffer.from('9042ff9051ff9052', 'hex'));
  assert.equal(await Promise.race([saved.then(() => false), delay(25, true)]), true);
  save.socket.write(Buffer.from('ff', 'hex'));
  await saved;
});

test('a raw TCP disconnect invalidates a mutation without replay', { timeout: 3000 }, async t => {
  const { port, next, sockets } = await tcpFixture(t);
  const command = next();
  const unresolved = assert.rejects(port.moveAbsolute({ ...start, pan: 0 }, t.signal, start), /closed before a reply/);
  const { socket, payload } = await command;
  assert.equal(payload, '8101060201010000000000020304ff');
  const retired = once(socket, 'close');
  socket.end(Buffer.from('9041ff', 'hex'));
  await unresolved;
  await retired;
  assert.equal(sockets.size, 0);
});

test('raw TCP rechecks position after reset and EOF without replaying a completed recall', { timeout: 3500 }, async t => {
  const { port, next } = await tcpFixture(t);
  const axis = { minimum: -1000, maximum: 1000, step: 1 };
  const motion = new BirdDogMotion({
    port, presets: [{ id: 'stage', label: 'Stage', slot: 9 }],
    trim: { pan: axis, tilt: axis, zoom: { ...axis, minimum: 0, maximum: 2000 } },
  });
  t.after(() => motion.close());
  const position = async () => {
    const panTilt = await next();
    assert.equal(panTilt.payload, '81090612ff');
    const zoomRequest = next();
    panTilt.socket.write(Buffer.from('90500f0e0d0d00020304ff', 'hex'));
    const zoom = await zoomRequest;
    assert.equal(zoom.payload, '81090447ff');
    zoom.socket.write(Buffer.from('905000040d02ff', 'hex'));
  };

  const recalled = motion.run({ kind: 'recall', preset: 'stage' }, t.signal);
  await Promise.race([position(), recalled]);
  const recall = await Promise.race([next(), recalled.then(() => assert.fail('Missing preset command'))]);
  assert.equal(recall.payload, '8101043f0209ff');
  recall.socket.write(Buffer.from('9041ff9051ff', 'hex'));
  const reset = await Promise.race([next(), recalled.then(() => assert.fail('Missing position inquiry'))]);
  assert.equal(reset.payload, '81090612ff');
  reset.socket.resetAndDestroy();
  const eof = await Promise.race([next(), recalled.then(() => assert.fail('Missing position inquiry after reset'))]);
  assert.equal(eof.payload, '81090612ff');
  eof.socket.end();
  for (let sample = 0; sample < 3; sample++) await Promise.race([position(), recalled]);
  await recalled;
});

test('raw TCP distinguishes a malformed inquiry reply from EOF without reply', { timeout: 3000 }, async t => {
  const { port, next } = await tcpFixture(t);
  const reading = assert.rejects(port.readPosition(t.signal),
    error => error instanceof BirdDogReadError && error.reason === 'invalid-reply');
  const { socket, payload } = await next();
  assert.equal(payload, '81090612ff');
  socket.end(Buffer.from('90500000000000000010ff', 'hex'));
  await reading;
});

test('raw TCP recognizes terminal camera errors for the current socket', { timeout: 3000 }, async t => {
  const { port, next } = await tcpFixture(t);
  const replies = [
    { wire: '906002ff', reason: 'syntax-error' },
    { wire: '906003ff', reason: 'buffer-full' },
    { wire: '906041ff', reason: 'not-executable' },
    { wire: '9042ff906204ff', reason: 'canceled' },
  ];
  for (const { wire, reason } of replies) {
    const request = next();
    const rejected = assert.rejects(port.recall(9, t.signal),
      error => error instanceof BirdDogCommandError && error.reason === reason);
    const { socket, payload } = await request;
    assert.equal(payload, '8101043f0209ff');
    socket.end(Buffer.from(wire, 'hex'));
    await rejected;
  }
});

for (const failure of ['not executable', 'not sent', 'unmatched error'] as const) {
  test(`raw TCP recall ${failure} preserves the correct motion interlock`, { timeout: 3500 }, async t => {
    const { port, next, server, address } = await tcpFixture(t);
    const axis = { minimum: -2000, maximum: 2000, step: 1 };
    const motion = new BirdDogMotion({
      port, presets: [{ id: 'stage', label: 'Stage', slot: 9 }],
      trim: { pan: axis, tilt: axis, zoom: { ...axis, minimum: 0 } },
    });
    t.after(() => motion.close());
    const warnings = t.mock.method(console, 'warn', () => {});
    const position = async (zoom = '905000040d02ff') => {
      const panTilt = await next();
      assert.equal(panTilt.payload, '81090612ff');
      const zoomRequest = next();
      panTilt.socket.write(Buffer.from('90500f0e0d0d00020304ff', 'hex'));
      const response = await zoomRequest;
      assert.equal(response.payload, '81090447ff');
      response.socket.write(Buffer.from(zoom, 'hex'));
    };
    const failed = failure === 'unmatched error' ? /completion is unknown/
      : failure === 'not executable' ? /rejected the preset recall/ : /not sent/;
    const recalling = assert.rejects(motion.run({ kind: 'recall', preset: 'stage' }, t.signal), failed);
    if (failure === 'not sent') {
      const panTilt = await next();
      assert.equal(panTilt.payload, '81090612ff');
      const zoomRequest = next();
      panTilt.socket.write(Buffer.from('90500f0e0d0d00020304ff', 'hex'));
      const zoom = await zoomRequest;
      assert.equal(zoom.payload, '81090447ff');
      const stopped = once(server, 'close');
      server.close();
      zoom.socket.write(Buffer.from('905000040d02ff', 'hex'));
      await recalling;
      await stopped;
      server.listen(address.port, loopback);
      await once(server, 'listening');
    } else {
      await position();
      const recall = await next();
      assert.equal(recall.payload, '8101043f0209ff');
      recall.socket.end(Buffer.from(failure === 'not executable' ? '9041ff906241ff906141ff' : '9041ff906241ff', 'hex'));
      await recalling;
    }

    const reason = failure === 'not executable' ? 'not-executable' : failure === 'not sent' ? 'not-sent' : 'exchange-failed';
    assert.deepEqual(warnings.mock.calls.map(call => call.arguments), [
      ['BirdDog PTZ unconfirmed', { action: 'recall', stage: 'command', reason }],
    ]);
    const action = { kind: 'nudge', pan: 0, tilt: 0, zoom: 1 } as const;
    if (failure === 'unmatched error') {
      await assert.rejects(motion.run(action, t.signal), /completion is unknown/);
      return;
    }
    const nudging = motion.run(action, t.signal);
    for (let sample = 0; sample < 3; sample++) await Promise.race([position(), nudging]);
    const nudge = await Promise.race([next(), nudging.then(() => assert.fail('Missing zoom command'))]);
    assert.equal(nudge.payload, '8101044700040d03ff');
    nudge.socket.write(Buffer.from('9042ff9052ff', 'hex'));
    await Promise.race([position('905000040d03ff'), nudging]);
    await nudging;
  });
}
