import { encodeCommand, isPriorityCommand } from './commands.js';
import { HostConnection } from './host-connection.js';
import { createSnapshotDecoder, decodeEvent } from './observation.js';
import type { Instrument, Observation, Outcome } from './gateway.js';

export class NativeInstrument implements Instrument {
	private connection: HostConnection | null = null;
	private current: ReturnType<ReturnType<typeof createSnapshotDecoder>> = null;
	private readonly listeners = new Set<(observation: Observation) => void>();
	private readonly waiters = new Set<() => void>();
	private closed = false;

	constructor(private readonly path: string, private readonly options: { disconnected?: () => void } = {}) { this.connect(); }
	private connect() {
		if (this.closed) return;
		const decodeSnapshot = createSnapshotDecoder();
		const connection = new HostConnection(this.path, (frame) => {
			if (frame.tag === 5) {
				const next = decodeSnapshot(frame.payload, connection.processEpoch);
				if (!next) { this.current = null; this.notify(); return; }
				if (this.current && next.revision <= this.current.revision) return;
				const changed = this.current?.song !== next.song;
				this.current = next;
				this.publish(changed
					? { type: 'session', song: next.song, state: next.state, lights: next.lights, tuner: next.tuner, demo: next.demo, audition: next.audition, revision: next.revision.toString(), hostEpoch: connection.processEpoch }
					: { type: 'state', state: next.state, lights: next.lights, tuner: next.tuner, demo: next.demo, audition: next.audition, revision: next.revision.toString(), hostEpoch: connection.processEpoch });
				this.notify();
			} else if (frame.tag === 6) {
				this.publish({ type: 'event', event: decodeEvent(frame.payload, connection.processEpoch), hostEpoch: connection.processEpoch });
			} else if (frame.tag === 7) {
				if (frame.payload.length !== 8) throw new Error('Invalid host gap');
				this.publish({ type: 'gap', dropped: frame.payload.readBigUInt64LE().toString(), hostEpoch: connection.processEpoch });
			} else throw new Error('Unknown host publication');
		}, reason => {
			if (this.connection !== connection) return;
			this.current = null;
			this.publish({ type: 'gap', hostEpoch: connection.processEpoch, reason: reason.message });
			this.notify();
			if (!this.closed) {
				this.options.disconnected?.();
			}
		});
		this.connection = connection;
	}
	private notify() { for (const waiter of this.waiters) waiter(); }
	private publish(value: Observation) { for (const listener of this.listeners) listener(value); }
	snapshot(): Observation | null {
		return this.current && { type: 'session', song: this.current.song, state: this.current.state, lights: this.current.lights, tuner: this.current.tuner, demo: this.current.demo, audition: this.current.audition, revision: this.current.revision.toString(), hostEpoch: this.connection?.processEpoch };
	}
	subscribe(listener: (value: Observation) => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
	async command(input: unknown): Promise<Outcome> {
		const current = this.current;
		const connection = this.connection;
		if (!current || !connection) return { outcome: 'rejected', error: 'Host unavailable' };
		let operation: Buffer;
		try { operation = encodeCommand(input, current.state, current.song.id, { run: current.run, tunerRevision: current.tuner.revision, compiled: current.song.compiled }); }
		catch (error) { return { outcome: 'rejected', error: error instanceof Error ? error.message : 'Invalid command' }; }
		const result = await connection.command(operation, isPriorityCommand(input, current.state));
		if (result.length !== 16) throw new Error('Invalid host result');
		const status = result.readUInt32LE(0);
		const code = result.readInt32LE(4);
		const revision = result.readBigUInt64LE(8);
		if (status === 4) return { outcome: 'rejected', error: 'Transport changed. Check the current song and try again.' };
		if (status > 3) throw new Error('Invalid host result status');
		if (status !== 0) return { outcome: 'rejected', error: status === 3 ? 'Host is busy' : `Native command rejected (${code})` };
		const readback = await this.waitForRevision(connection, revision);
		return { outcome: 'applied', state: readback.state, lights: readback.lights, tuner: readback.tuner, demo: readback.demo, audition: readback.audition, revision: readback.revision.toString(), hostEpoch: connection.processEpoch };
	}
	async replaceSong(operation: Buffer) {
		const connection = this.connection;
		if (!this.current || !connection) throw new Error('Host unavailable');
		const timeout = setTimeout(() => connection.close(), 5000);
		try {
			const result = await connection.command(operation);
			if (result.length !== 16 || result.readUInt32LE(0) > 3) throw new Error('Invalid native song result');
			if (result.readUInt32LE(0) !== 0) return false;
			await this.waitForRevision(connection, result.readBigUInt64LE(8));
			return true;
		} finally { clearTimeout(timeout); }
	}

  async takeAudio(request: import('../performance/take-audio.js').TakeAudioRequest): Promise<Uint8Array> {
    const current = this.current, connection = this.connection;
    if (!current || !connection || request.token !== current.state.runId || current.run > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Sample export changed; try again while stopped');
    const operation = Buffer.alloc(34); operation.writeUInt16LE(18);
    [request.take, request.offset, request.frames, Number(current.run)].forEach((value, index) => operation.writeDoubleLE(value, 2 + index * 8));
    const result = await connection.command(operation);
    if (this.connection !== connection || result.length < 28 || result.readUInt32LE(0) !== 0 || this.current?.state.runId !== request.token)
      throw new Error('Sample unavailable or practice changed during download');
    return new Uint8Array(result.subarray(16));
  }
	private waitForRevision(connection: HostConnection, revision: bigint) {
		return new Promise<NonNullable<NativeInstrument['current']>>((resolve, reject) => {
			const timer = setTimeout(() => finish(new Error('Host readback timed out')), 5000);
			const check = () => {
				if (this.connection !== connection || !this.current) return finish(new Error('Host disconnected'));
				if (this.current.revision >= revision) finish(null, this.current);
			};
			const finish = (error: Error | null, value?: NonNullable<NativeInstrument['current']>) => {
				clearTimeout(timer); this.waiters.delete(check);
				if (error) reject(error); else resolve(value!);
			};
			this.waiters.add(check); check();
		});
	}
	close() { this.closed = true; this.connection?.close(); this.current = null; this.notify(); }
}
