import { setTimeout as delay } from 'node:timers/promises';
import type { BirdDogAction, BirdDogPreset, BirdDogProfile } from './birddog-schema.js';

export type BirdDogPosition = Readonly<{ pan: number; tilt: number; zoom: number }>;

export interface BirdDogPort {
  // Read each inquiry live and match its response to the request.
  readPosition(signal: AbortSignal): Promise<BirdDogPosition>;
  // Mutations resolve on correlated command completion. An ACK only confirms acceptance.
  recall(slot: number, signal: AbortSignal): Promise<void>;
  save(slot: number, signal: AbortSignal): Promise<void>;
  moveAbsolute(position: BirdDogPosition, signal: AbortSignal, before: BirdDogPosition): Promise<void>;
  close?(): void;
}

type Trim = typeof BirdDogProfile.Type['trim'];
type AxisTrim = Trim[keyof Trim];
type Operation = { signal: AbortSignal; checkDeadline(): void };
type PresetChange = { kind: 'recall' | 'save'; slot: number };
type CameraChange = PresetChange | { kind: 'moveAbsolute'; position: BirdDogPosition };

const OPERATION_TIMEOUT_MS = 5000;
const POSITION_SAMPLE_INTERVAL_MS = 75;
const MAX_POSITION_AGE_MS = 250;
const STABLE_POSITION_SAMPLES = 3;
const CONTROLS_CLOSED = 'BirdDog framing controls are closed';
const OFF_AIR_REQUIRED = 'Confirm BirdDog is off air before changing its framing';
const UNCONFIRMED_CHANGE = 'BirdDog could not confirm the last change. Verify the camera locally before restarting the Desk';

export class BirdDogMotionError extends Error {}
export class BirdDogReadTimeoutError extends Error {}

function samePosition(a: BirdDogPosition, b: BirdDogPosition) {
  return a.pan === b.pan && a.tilt === b.tilt && a.zoom === b.zoom;
}

function nudgeAxis(current: number, direction: number, { minimum, maximum, step }: AxisTrim) {
  if (current < minimum || current > maximum)
    throw new BirdDogMotionError('BirdDog is outside the configured trim range. Recall a preset within range first');
  return Math.min(maximum, Math.max(minimum, current + Math.sign(direction) * step));
}

export class BirdDogMotion {
  private readonly port: BirdDogPort;
  private readonly trim: Trim;
  private readonly slots: ReadonlyMap<string, number>;
  private active: AbortController | undefined;
  private uncertain = false;
  private closed = false;

  constructor({ port, presets, trim }: { port: BirdDogPort; presets: readonly BirdDogPreset[]; trim: Trim }) {
    this.port = port;
    this.trim = trim;
    this.slots = new Map(presets.map(preset => [preset.id, preset.slot]));
  }

  async run(action: BirdDogAction, confirmOffAir: () => Promise<boolean>): Promise<void> {
    if (this.closed) throw new BirdDogMotionError(CONTROLS_CLOSED);
    if (this.active) throw new BirdDogMotionError('Another BirdDog framing check is in progress');
    if (this.uncertain) throw new BirdDogMotionError(UNCONFIRMED_CHANGE);
    const input = action.kind === 'nudge' ? action : this.presetChange(action);

    try {
      await this.exclusive(async operation => {
        await this.requireOffAir(confirmOffAir, operation);
        const before = await this.stablePosition(operation);
        const change: CameraChange = input.kind === 'nudge'
          ? {
            kind: 'moveAbsolute',
            position: {
              pan: nudgeAxis(before.position.pan, input.pan, this.trim.pan),
              tilt: nudgeAxis(before.position.tilt, input.tilt, this.trim.tilt),
              zoom: nudgeAxis(before.position.zoom, input.zoom, this.trim.zoom),
            },
          }
          : input;
        if (change.kind === 'moveAbsolute' && samePosition(change.position, before.position)) return;

        await this.requireOffAir(confirmOffAir, operation);
        operation.checkDeadline();
        if (performance.now() - before.observedAt > MAX_POSITION_AGE_MS)
          throw new BirdDogMotionError('BirdDog position expired while checking OBS. Try again');

        // Keep the fence set if anything fails after a command may have been sent.
        this.uncertain = true;
        const { signal } = operation;
        switch (change.kind) {
          case 'recall': await this.port.recall(change.slot, signal); break;
          case 'save': await this.port.save(change.slot, signal); break;
          case 'moveAbsolute': await this.port.moveAbsolute(change.position, signal, before.position); break;
          default: { const exhaustive: never = change; throw new Error(exhaustive); }
        }
        const expected = change.kind === 'moveAbsolute' ? change.position
          : change.kind === 'save' ? before.position : undefined;
        await this.stablePosition(operation, expected, true);
        operation.checkDeadline();
        this.uncertain = false;
      });
    } catch (error) {
      if (this.uncertain) throw new BirdDogMotionError(UNCONFIRMED_CHANGE);
      if (error instanceof BirdDogMotionError) throw error;
      throw new BirdDogMotionError('Cannot confirm BirdDog camera position');
    }
  }

  async confirmSettled(): Promise<boolean> {
    if (this.closed || this.active || this.uncertain) return false;
    try {
      await this.exclusive(operation => this.stablePosition(operation));
      return true;
    } catch {
      return false;
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.active?.abort(new BirdDogMotionError(CONTROLS_CLOSED));
    this.port.close?.();
  }

  private presetChange(action: Exclude<BirdDogAction, { kind: 'nudge' }>): PresetChange {
    const slot = this.slots.get(action.preset);
    if (slot === undefined) throw new BirdDogMotionError('Unknown BirdDog preset');
    return { kind: action.kind, slot };
  }

  private async requireOffAir(confirmOffAir: () => Promise<boolean>, operation: Operation) {
    operation.checkDeadline();
    let offAir = false;
    try { offAir = await confirmOffAir(); } catch {}
    operation.checkDeadline();
    if (!offAir) throw new BirdDogMotionError(OFF_AIR_REQUIRED);
  }

  private async stablePosition(operation: Operation, expected?: BirdDogPosition, afterWrite = false) {
    let previous: BirdDogPosition | undefined;
    let matches = 0;
    for (;;) {
      operation.checkDeadline();
      let position: BirdDogPosition;
      try {
        position = await this.port.readPosition(operation.signal);
      } catch (error) {
        if (!afterWrite || !(error instanceof BirdDogReadTimeoutError)) throw error;
        operation.checkDeadline();
        previous = undefined;
        matches = 0;
        await delay(POSITION_SAMPLE_INTERVAL_MS, undefined, { signal: operation.signal });
        continue;
      }
      operation.checkDeadline();
      const observedAt = performance.now();
      const { pan, tilt, zoom } = position;
      if (![pan, tilt, zoom].every(Number.isSafeInteger))
        throw new BirdDogMotionError('BirdDog returned an invalid camera position');
      const sample = { pan, tilt, zoom };
      matches = previous && samePosition(previous, sample) ? matches + 1 : 1;
      if (matches >= STABLE_POSITION_SAMPLES && (!expected || samePosition(position, expected)))
        return { position: sample, observedAt };
      previous = sample;
      await delay(POSITION_SAMPLE_INTERVAL_MS, undefined, { signal: operation.signal });
    }
  }

  private async exclusive<T>(work: (operation: Operation) => Promise<T>): Promise<T> {
    const active = new AbortController();
    this.active = active;
    const { signal } = active;
    const deadline = performance.now() + OPERATION_TIMEOUT_MS;
    const timeout = () => active.abort(new BirdDogMotionError('BirdDog framing check timed out'));
    const timer = setTimeout(timeout, OPERATION_TIMEOUT_MS);
    const checkDeadline = () => {
      if (performance.now() >= deadline) timeout();
      signal.throwIfAborted();
    };

    let onAbort: () => void = () => {};
    try {
      const aborted = new Promise<never>((_, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener('abort', onAbort, { once: true });
      });
      return await Promise.race([aborted, work({ signal, checkDeadline })]);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      this.active = undefined;
    }
  }
}
