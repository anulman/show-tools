import { createSocket, type RemoteInfo, type Socket as DatagramSocket } from 'node:dgram';
import { createConnection, isIPv4 } from 'node:net';
import { BirdDogCommandError, BirdDogReadError, type BirdDogPort, type BirdDogPosition } from './birddog-motion.js';
import type { BirdDogProtocol } from './birddog-schema.js';

// X-Series framed commands: https://birddog.tv/x1-series-visca-over-ip-commands/
// X4/X4E command reference: https://birddog.tv/x4-series-visca-over-ip-commands/
// The Sony VISCA over IP reference specifies the common reply type and socket behavior.
const HEADER_LENGTH = 8;
const MAX_SEQUENCE = 0xffff;
const MAX_PRESET_SLOT = 0x3f;
const MAX_OPTICAL_ZOOM = 0x4000;
const INQUIRY_TIMEOUT_MS = 750;
const COMMAND_TIMEOUT_MS = 4000;
const MAX_TCP_REPLY_BYTES = 128;

type Request = {
  kind: 'inquiry';
  payload: readonly number[];
  replyDataBytes: 4 | 8;
} | {
  kind: 'command';
  payload: readonly number[];
};

function inRange(value: number, minimum: number, maximum: number) {
  return Number.isInteger(value) && value >= minimum && value <= maximum;
}

function encodeWord(value: number) {
  return [value >>> 12 & 0xf, value >>> 8 & 0xf, value >>> 4 & 0xf, value & 0xf];
}

function decodeWord(data: Buffer, offset: number) {
  return data[offset] << 12 | data[offset + 1] << 8 | data[offset + 2] << 4 | data[offset + 3];
}

function signedWord(value: number) {
  return value < 0x8000 ? value : value - 0x10000;
}

function requestPacket(request: Request, sequence: number) {
  const packet = Buffer.alloc(HEADER_LENGTH + request.payload.length);
  packet.writeUInt16BE(request.kind === 'inquiry' ? 0x0110 : 0x0100, 0);
  packet.writeUInt16BE(request.payload.length, 2);
  packet.writeUInt32BE(sequence, 4);
  packet.set(request.payload, HEADER_LENGTH);
  return packet;
}

function replyPayload(packet: Buffer, sequence: number) {
  if (packet.length < HEADER_LENGTH + 3 || packet.readUInt16BE(0) !== 0x0111 ||
    packet.readUInt16BE(2) !== packet.length - HEADER_LENGTH || packet.readUInt32BE(4) !== sequence) return;
  return packet.subarray(HEADER_LENGTH);
}

function readReply(request: Request) {
  let acknowledgedSocket = 0;
  return (payload: Buffer) => {
    if (payload.length < 3 || payload[0] !== 0x90 || payload[payload.length - 1] !== 0xff) return;
    const status = payload[1];
    if (payload.length === 4 && status >= 0x60 && status <= 0x62) {
      const socket = status & 0xf;
      const code = payload[2];
      const message = `BirdDog VISCA error 0x${code.toString(16).padStart(2, '0')}`;
      if (request.kind === 'command') {
        // Socket zero rejects a command before its ACK. Once an ACK assigns a
        // socket, only a terminal reply for that same socket settles the command.
        if (socket !== acknowledgedSocket) return;
        if (code === 0x41) throw new BirdDogCommandError('not-executable', message);
        if (socket === 0 && code === 0x02) throw new BirdDogCommandError('syntax-error', message);
        if (socket === 0 && code === 0x03) throw new BirdDogCommandError('buffer-full', message);
        if (socket !== 0 && code === 0x04) throw new BirdDogCommandError('canceled', message);
      }
      throw new Error(message);
    }
    if (request.kind === 'inquiry') {
      const data = payload.subarray(2, -1);
      if (status === 0x50 && data.length === request.replyDataBytes && data.every(byte => byte <= 0xf)) return data;
      return;
    }
    if (payload.length !== 3) return;
    if (acknowledgedSocket === 0 && (status === 0x41 || status === 0x42)) acknowledgedSocket = status & 0xf;
    if (acknowledgedSocket > 0 && status === 0x50 + acknowledgedSocket) return payload;
  };
}

export class BirdDogVisca implements BirdDogPort {
  private readonly socket: DatagramSocket | undefined;
  private readonly port: number;
  private readonly shutdown = new AbortController();
  private connection: Promise<void> | undefined;
  private sequence = 0;
  private busy = false;
  private readonly speed: number;

  constructor(private readonly host: string, { protocol = 'visca-x-series', port, speed = 1 }: {
    protocol?: BirdDogProtocol; port?: number; speed?: number;
  } = {}) {
    const framed = protocol === 'visca-x-series';
    this.port = port ?? (framed ? 52381 : 5678);
    if (!isIPv4(host) || !inRange(this.port, 1, 0xffff))
      throw new Error('BirdDog VISCA requires a literal IPv4 address and a valid port');
    if (!inRange(speed, 1, 20)) throw new Error('BirdDog VISCA drive speed is outside its range');
    this.speed = speed;
    if (framed) {
      this.socket = createSocket('udp4');
      this.socket.on('error', error => this.stop(error));
    }
  }

  readPosition(signal: AbortSignal): Promise<BirdDogPosition> {
    return this.exclusive(signal, async active => {
      const panTilt = await this.exchange({
        kind: 'inquiry', payload: [0x81, 0x09, 0x06, 0x12, 0xff], replyDataBytes: 8,
      }, active);
      const zoom = decodeWord(await this.exchange({
        kind: 'inquiry', payload: [0x81, 0x09, 0x04, 0x47, 0xff], replyDataBytes: 4,
      }, active), 0);
      if (zoom > MAX_OPTICAL_ZOOM)
        throw new BirdDogReadError('invalid-reply', 'BirdDog reported a zoom position outside its optical range');
      return { pan: signedWord(decodeWord(panTilt, 0)), tilt: signedWord(decodeWord(panTilt, 4)), zoom };
    });
  }

  recall(slot: number, signal: AbortSignal): Promise<void> {
    return this.preset(slot, 0x02, signal);
  }

  save(slot: number, signal: AbortSignal): Promise<void> {
    return this.preset(slot, 0x01, signal);
  }

  moveAbsolute(position: BirdDogPosition, signal: AbortSignal, before: BirdDogPosition): Promise<void> {
    return this.exclusive(signal, async active => {
      const { pan, tilt, zoom } = position;
      if (!inRange(pan, -0x8000, 0x7fff) || !inRange(tilt, -0x8000, 0x7fff) ||
        !inRange(zoom, 0, MAX_OPTICAL_ZOOM)) throw new Error('BirdDog trim exceeds the VISCA coordinate range');
      if (pan !== before.pan || tilt !== before.tilt) {
        await this.exchange({
          kind: 'command',
          payload: [0x81, 0x01, 0x06, 0x02, this.speed, this.speed, ...encodeWord(pan), ...encodeWord(tilt), 0xff],
        }, active);
      }
      // Pan/tilt may finish before a zoom failure. The owner retains its movement interlock on uncertainty.
      if (zoom !== before.zoom) {
        await this.exchange({
          kind: 'command', payload: [0x81, 0x01, 0x04, 0x47, ...encodeWord(zoom), 0xff],
        }, active);
      }
    });
  }

  close() {
    this.stop(new Error('BirdDog VISCA connection closed'));
  }

  private stop(error: Error) {
    if (this.shutdown.signal.aborted) return;
    this.shutdown.abort(error);
    this.socket?.close();
  }

  private preset(slot: number, operation: 0x01 | 0x02, signal: AbortSignal): Promise<void> {
    return this.exclusive(signal, async active => {
      if (!inRange(slot, 0, MAX_PRESET_SLOT)) throw new Error('BirdDog VISCA preset slot must be between 0 and 63');
      await this.exchange({
        kind: 'command', payload: [0x81, 0x01, 0x04, 0x3f, operation, slot, 0xff],
      }, active);
    });
  }

  private async exclusive<T>(signal: AbortSignal, run: (active: AbortSignal) => Promise<T>): Promise<T> {
    const active = AbortSignal.any([signal, this.shutdown.signal]);
    active.throwIfAborted();
    if (this.busy) throw new Error('BirdDog VISCA exchange already in progress');
    this.busy = true;
    try {
      return await run(active);
    } finally {
      this.busy = false;
    }
  }

  private connect(socket: DatagramSocket) {
    // Connect the datagram socket before sending so the kernel filters the peer
    // and a first command cannot sit in Node's bind queue after its deadline.
    return this.connection ??= new Promise<void>((resolve, reject) => {
      const { signal } = this.shutdown;
      const onAbort = () => reject(signal.reason);
      signal.throwIfAborted();
      signal.addEventListener('abort', onAbort, { once: true });
      try {
        socket.connect(this.port, this.host, () => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        });
      } catch (error) {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      }
    });
  }

  private async exchange(request: Request, signal: AbortSignal): Promise<Buffer> {
    signal.throwIfAborted();
    const socket = this.socket;
    const timeoutMs = request.kind === 'inquiry' ? INQUIRY_TIMEOUT_MS : COMMAND_TIMEOUT_MS;
    if (!socket) return this.exchangeTcp(request, signal, timeoutMs);
    const sequence = this.sequence;
    if (sequence > MAX_SEQUENCE) throw new Error('BirdDog VISCA sequence space exhausted');
    const deadline = performance.now() + timeoutMs;
    const packet = requestPacket(request, sequence);
    const read = readReply(request);

    return new Promise<Buffer>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        socket.off('message', onMessage);
      };
      const fail = (reason: unknown) => { cleanup(); reject(reason); };
      const complete = (data: Buffer) => { cleanup(); resolve(data); };
      const onAbort = () => fail(signal.reason);
      const onTimeout = () => fail(new Error('BirdDog VISCA reply timed out'));
      const onMessage = (datagram: Buffer, from: RemoteInfo) => {
        if (from.address !== this.host || from.port !== this.port) return;
        if (performance.now() >= deadline) return onTimeout();
        const payload = replyPayload(datagram, sequence);
        if (!payload) return;
        try {
          const result = read(payload);
          if (result) complete(result);
        } catch (error) {
          fail(error);
        }
      };
      const timer = setTimeout(onTimeout, timeoutMs);
      signal.addEventListener('abort', onAbort, { once: true });
      void this.connect(socket).then(() => {
        if (signal.aborted) return;
        if (performance.now() >= deadline) return onTimeout();
        socket.on('message', onMessage);
        // Consume the number before handing the datagram to the kernel. A send
        // error may leave the outcome uncertain, so the sequence is never replayed.
        this.sequence += 1;
        socket.send(packet, error => { if (error) fail(error); });
      }).catch(fail);
    });
  }

  private exchangeTcp(request: Request, signal: AbortSignal, timeoutMs: number): Promise<Buffer> {
    const deadline = performance.now() + timeoutMs;
    const read = readReply(request);
    return new Promise((resolve, reject) => {
      // An unframed reply carries no sequence number. Give each exchange its own connection.
      const socket = createConnection({ host: this.host, port: this.port, family: 4 });
      let settled = false;
      let dispatched = false;
      let bytesReceived = 0;
      let pending = Buffer.alloc(0);
      const finish = () => {
        if (settled) return false;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        socket.destroy();
        return true;
      };
      const fail = (error: unknown) => {
        if (!finish()) return;
        reject(request.kind === 'command' && !dispatched
          ? new BirdDogCommandError('not-sent', 'BirdDog VISCA command was not sent', { cause: error })
          : error);
      };
      const onAbort = () => fail(signal.reason);
      const failReply = (reason: BirdDogReadError['reason'], message: string) => fail(request.kind === 'inquiry'
        ? new BirdDogReadError(bytesReceived ? 'invalid-reply' : reason, message) : new Error(message));
      const onTimeout = () => failReply('inquiry-timeout', 'BirdDog VISCA reply timed out');
      const onSocketError = (error: Error) => {
        if (request.kind === 'inquiry' && 'code' in error && error.code === 'ECONNRESET') {
          failReply('connection-reset', 'BirdDog VISCA connection reset before a reply');
        } else fail(error);
      };
      const timer = setTimeout(onTimeout, timeoutMs);
      signal.addEventListener('abort', onAbort, { once: true });
      socket.once('error', onSocketError);
      socket.once('close', () => failReply('connection-ended', 'BirdDog VISCA connection closed before a reply'));
      socket.once('connect', () => {
        if (signal.aborted) return onAbort();
        if (performance.now() >= deadline) return onTimeout();
        if (socket.remoteAddress !== this.host || socket.remotePort !== this.port)
          return fail(new Error('BirdDog VISCA connected to an unexpected peer'));
        dispatched = true;
        socket.write(Buffer.from(request.payload), error => { if (error) onSocketError(error); });
      });
      socket.on('data', (chunk: Buffer) => {
        if (settled) return;
        if (performance.now() >= deadline) return onTimeout();
        bytesReceived += chunk.length;
        if (bytesReceived > MAX_TCP_REPLY_BYTES) return failReply('invalid-reply', 'BirdDog VISCA TCP reply is too large');
        pending = Buffer.concat([pending, chunk]);
        let end: number;
        while ((end = pending.indexOf(0xff)) >= 0) {
          const payload = pending.subarray(0, end + 1);
          pending = pending.subarray(end + 1);
          try {
            const result = read(payload);
            if (result && finish()) { resolve(result); return; }
          } catch (error) { fail(error); return; }
        }
      });
    });
  }
}
