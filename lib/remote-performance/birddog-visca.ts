import { createSocket, type RemoteInfo } from 'node:dgram';
import { isIPv4 } from 'node:net';
import type { BirdDogPort, BirdDogPosition } from './birddog-motion.js';

// X-Series framed commands: https://birddog.tv/x1-series-visca-over-ip-commands/
// X4/X4E command reference: https://birddog.tv/x4-series-visca-over-ip-commands/
// The Sony VISCA over IP reference specifies the common reply type and socket behavior.
const HEADER_LENGTH = 8;
const MAX_SEQUENCE = 0xffff;
const MAX_PRESET_SLOT = 0x3f;
const MAX_OPTICAL_ZOOM = 0x4000;
const TRIM_SPEED = 1;
const INQUIRY_TIMEOUT_MS = 750;
const COMMAND_TIMEOUT_MS = 4000;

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
    packet.readUInt16BE(2) !== packet.length - HEADER_LENGTH || packet.readUInt32BE(4) !== sequence ||
    packet[HEADER_LENGTH] !== 0x90 || packet[packet.length - 1] !== 0xff) return;
  return packet.subarray(HEADER_LENGTH);
}

export class BirdDogVisca implements BirdDogPort {
  private readonly socket = createSocket('udp4');
  private readonly shutdown = new AbortController();
  private connection: Promise<void> | undefined;
  private sequence = 0;
  private busy = false;

  constructor(private readonly host: string, private readonly port = 52381) {
    if (!isIPv4(host) || !inRange(port, 1, 0xffff)) {
      this.socket.close();
      throw new Error('BirdDog VISCA requires a literal IPv4 address and UDP port');
    }
    this.socket.on('error', error => this.stop(error));
  }

  readPosition(signal: AbortSignal): Promise<BirdDogPosition> {
    return this.exclusive(signal, async active => {
      const panTilt = await this.exchange({
        kind: 'inquiry', payload: [0x81, 0x09, 0x06, 0x12, 0xff], replyDataBytes: 8,
      }, active);
      const zoom = decodeWord(await this.exchange({
        kind: 'inquiry', payload: [0x81, 0x09, 0x04, 0x47, 0xff], replyDataBytes: 4,
      }, active), 0);
      if (zoom > MAX_OPTICAL_ZOOM) throw new Error('BirdDog reported a zoom position outside its optical range');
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
          payload: [0x81, 0x01, 0x06, 0x02, TRIM_SPEED, TRIM_SPEED, ...encodeWord(pan), ...encodeWord(tilt), 0xff],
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
    this.socket.close();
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

  private connect() {
    // Connect the datagram socket before sending so the kernel filters the peer
    // and a first command cannot sit in Node's bind queue after its deadline.
    return this.connection ??= new Promise<void>((resolve, reject) => {
      const { signal } = this.shutdown;
      const onAbort = () => reject(signal.reason);
      signal.throwIfAborted();
      signal.addEventListener('abort', onAbort, { once: true });
      try {
        this.socket.connect(this.port, this.host, () => {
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
    const sequence = this.sequence;
    if (sequence > MAX_SEQUENCE) throw new Error('BirdDog VISCA sequence space exhausted');
    const timeoutMs = request.kind === 'inquiry' ? INQUIRY_TIMEOUT_MS : COMMAND_TIMEOUT_MS;
    const deadline = performance.now() + timeoutMs;
    const packet = requestPacket(request, sequence);

    return new Promise<Buffer>((resolve, reject) => {
      let acknowledgedSocket = 0;
      const cleanup = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        this.socket.off('message', onMessage);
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
        const status = payload[1];
        if (payload.length === 4 && status >= 0x60 && status <= 0x62)
          return fail(new Error(`BirdDog VISCA error 0x${payload[2].toString(16).padStart(2, '0')}`));

        if (request.kind === 'inquiry') {
          const data = payload.subarray(2, -1);
          if (status === 0x50 && data.length === request.replyDataBytes && data.every(byte => byte <= 0xf))
            complete(data);
          return;
        }
        if (payload.length !== 3) return;
        if (acknowledgedSocket === 0 && (status === 0x41 || status === 0x42)) acknowledgedSocket = status & 0xf;
        if (acknowledgedSocket > 0 && status === 0x50 + acknowledgedSocket) complete(payload);
      };
      const timer = setTimeout(onTimeout, timeoutMs);
      signal.addEventListener('abort', onAbort, { once: true });
      void this.connect().then(() => {
        if (signal.aborted) return;
        if (performance.now() >= deadline) return onTimeout();
        this.socket.on('message', onMessage);
        // Consume the number before handing the datagram to the kernel. A send
        // error may leave the outcome uncertain, so the sequence is never replayed.
        this.sequence += 1;
        this.socket.send(packet, error => { if (error) fail(error); });
      }).catch(fail);
    });
  }
}
