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

type Profile = typeof BirdDogProfile.Type;
type Trim = Profile['trim'];
type AxisTrim = Trim[keyof Trim];
type Operation = { signal: AbortSignal; checkDeadline(): void };
type PresetChange = { kind: 'recall' | 'save'; slot: number };
type CameraChange = PresetChange | { kind: 'moveAbsolute'; position: BirdDogPosition };

const OPERATION_TIMEOUT_MS = 5000;
const POSITION_SAMPLE_INTERVAL_MS = 75;
const STABLE_POSITION_SAMPLES = 3;
const CONTROLS_CLOSED = 'BirdDog framing controls are closed';
const UNCONFIRMED_CHANGE = 'BirdDog could not confirm the last change. Verify the camera locally before restarting the Desk';

export class BirdDogMotionError extends Error {}
export class BirdDogReadTimeoutError extends Error {}

function samePosition(a: BirdDogPosition, b: BirdDogPosition) {
  return a.pan === b.pan && a.tilt === b.tilt && a.zoom === b.zoom;
}

function shiftAxis(current: number, delta: number, { minimum, maximum }: AxisTrim) {
  if (!delta) return current;
  if (current < minimum || current > maximum)
    throw new BirdDogMotionError('BirdDog is outside the configured trim range. Recall a preset within range first');
  return Math.min(maximum, Math.max(minimum, Math.round(current + delta)));
}

function pictureScale(samples: NonNullable<Profile['framing']>, zoom: number) {
  const next = samples.findIndex(sample => sample.zoom >= zoom);
  if (next === -1) return samples[samples.length - 1];
  if (next === 0) return samples[0];
  const before = samples[next - 1];
  const after = samples[next];
  const fraction = (zoom - before.zoom) / (after.zoom - before.zoom);
  return {
    panPerPicture: before.panPerPicture + fraction * (after.panPerPicture - before.panPerPicture),
    tiltPerPicture: before.tiltPerPicture + fraction * (after.tiltPerPicture - before.tiltPerPicture),
  };
}

export class BirdDogMotion {
  private readonly port: BirdDogPort;
  private readonly trim: Trim;
  private readonly slots: ReadonlyMap<string, number>;
  private readonly framing: Profile['framing'];
  private readonly zoomTolerance: number;
  private active: AbortController | undefined;
  private uncertain = false;
  private closed = false;

  constructor({ port, presets, trim, framing, zoomTolerance = 0 }: {
    port: BirdDogPort; presets: readonly BirdDogPreset[]; trim: Trim; framing?: Profile['framing']; zoomTolerance?: number;
  }) {
    this.port = port;
    this.trim = trim;
    this.framing = framing;
    this.zoomTolerance = zoomTolerance;
    this.slots = new Map(presets.map(preset => [preset.id, preset.slot]));
  }

  async run(action: BirdDogAction, signal: AbortSignal): Promise<void> {
    if (this.closed) throw new BirdDogMotionError(CONTROLS_CLOSED);
    if (this.active) throw new BirdDogMotionError('Another BirdDog framing check is in progress');
    if (this.uncertain) throw new BirdDogMotionError(UNCONFIRMED_CHANGE);
    const preset = action.kind === 'recall' || action.kind === 'save' ? this.presetChange(action) : undefined;

    try {
      await this.exclusive(async operation => {
        signal.throwIfAborted();
        const before = action.kind === 'save' ? await this.stablePosition(operation) : await this.readPosition(operation);
        const change: CameraChange = preset ?? { kind: 'moveAbsolute', position: this.target(before, action) };
        if (change.kind === 'moveAbsolute' && samePosition(change.position, before)) return;
        signal.throwIfAborted();
        operation.checkDeadline();

        // Keep the fence set if anything fails after a command may have been sent.
        this.uncertain = true;
        const active = operation.signal;
        switch (change.kind) {
          case 'recall': await this.port.recall(change.slot, active); break;
          case 'save': await this.port.save(change.slot, active); break;
          case 'moveAbsolute': await this.port.moveAbsolute(change.position, active, before); break;
          default: { const exhaustive: never = change; throw new Error(exhaustive); }
        }
        const expected = change.kind === 'moveAbsolute' ? change.position
          : change.kind === 'save' ? before : undefined;
        await this.stablePosition(operation, expected, true, change.kind === 'moveAbsolute' ? 1 : STABLE_POSITION_SAMPLES,
          change.kind === 'moveAbsolute' ? this.zoomTolerance : 0);
        operation.checkDeadline();
        this.uncertain = false;
      });
    } catch (error) {
      if (this.uncertain) throw new BirdDogMotionError(UNCONFIRMED_CHANGE);
      if (error instanceof BirdDogMotionError) throw error;
      throw new BirdDogMotionError('Cannot confirm BirdDog camera position');
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.active?.abort(new BirdDogMotionError(CONTROLS_CLOSED));
    this.port.close?.();
  }

  private presetChange(action: Extract<BirdDogAction, { kind: 'recall' | 'save' }>): PresetChange {
    const slot = this.slots.get(action.preset);
    if (slot === undefined) throw new BirdDogMotionError('Unknown BirdDog preset');
    return { kind: action.kind, slot };
  }

  private target(before: BirdDogPosition, action: BirdDogAction) {
    const { pan, tilt, zoom } = this.trim;
    const field = this.framing ? pictureScale(this.framing, before.zoom)
      : { panPerPicture: pan.maximum - pan.minimum, tiltPerPicture: tilt.maximum - tilt.minimum };
    const panDelta = action.kind === 'aim' ? -action.across * field.panPerPicture
      : action.kind === 'nudge' ? action.pan * pan.step : 0;
    const tiltDelta = action.kind === 'aim' ? action.down * field.tiltPerPicture
      : action.kind === 'nudge' ? action.tilt * tilt.step : 0;
    const zoomDelta = action.kind === 'zoom' ? action.steps * zoom.step
      : action.kind === 'nudge' ? action.zoom * zoom.step : 0;
    return {
      pan: shiftAxis(before.pan, panDelta, pan),
      tilt: shiftAxis(before.tilt, tiltDelta, tilt),
      zoom: shiftAxis(before.zoom, zoomDelta, zoom),
    };
  }

  private async readPosition(operation: Operation) {
    operation.checkDeadline();
    const { pan, tilt, zoom } = await this.port.readPosition(operation.signal);
    operation.checkDeadline();
    if (![pan, tilt, zoom].every(Number.isSafeInteger)) {
      throw new BirdDogMotionError('BirdDog returned an invalid camera position');
    }
    return { pan, tilt, zoom };
  }

  private async stablePosition(
    operation: Operation, expected?: BirdDogPosition, afterWrite = false, samples = STABLE_POSITION_SAMPLES, zoomTolerance = 0,
  ) {
    let previous: BirdDogPosition | undefined;
    let matches = 0;
    for (;;) {
      operation.checkDeadline();
      let position: BirdDogPosition;
      try {
        position = await this.readPosition(operation);
      } catch (error) {
        if (!afterWrite || !(error instanceof BirdDogReadTimeoutError)) throw error;
        operation.checkDeadline();
        previous = undefined;
        matches = 0;
        await delay(POSITION_SAMPLE_INTERVAL_MS, undefined, { signal: operation.signal });
        continue;
      }
      operation.checkDeadline();
      matches = previous && samePosition(previous, position) ? matches + 1 : 1;
      if (matches >= samples && (!expected || position.pan === expected.pan && position.tilt === expected.tilt
        && Math.abs(position.zoom - expected.zoom) <= zoomTolerance)) return position;
      previous = position;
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
