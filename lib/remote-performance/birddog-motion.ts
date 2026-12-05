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
type ReadFailure = 'inquiry-timeout' | 'connection-reset' | 'connection-ended' | 'invalid-reply';
type PositionCheck = {
  expected?: BirdDogPosition;
  samples?: number;
  zoomTolerance?: number;
  failure?: ReadFailure | 'position-mismatch' | 'position-unsettled';
};
type Attempt = { kind: 'command'; action: BirdDogAction['kind'] }
  | { kind: 'readback'; action: BirdDogAction['kind']; check: PositionCheck };
type Interlock = Attempt | { kind: 'recheck' };
type CommandFailure = 'not-sent' | 'syntax-error' | 'buffer-full' | 'canceled' | 'not-executable';

const OPERATION_TIMEOUT_MS = 5000;
const POSITION_SAMPLE_INTERVAL_MS = 75;
const STABLE_POSITION_SAMPLES = 3;
const CONTROLS_CLOSED = 'BirdDog framing controls are closed';
const COMMAND_UNCONFIRMED = 'BirdDog command completion is unknown. Verify the camera locally before restarting the Desk';
const POSITION_UNCONFIRMED = 'BirdDog confirmed the command. The Desk could not verify its position. Check the preview before trying another action';
const RECHECK_UNCONFIRMED = 'The Desk could not verify BirdDog’s position. Check the preview before trying another action';

export class BirdDogMotionError extends Error {}
class BirdDogMotionTimeoutError extends BirdDogMotionError {}
export class BirdDogReadError extends Error {
  constructor(readonly reason: ReadFailure, message: string) { super(message); }
}
export class BirdDogCommandError extends Error {
  constructor(readonly reason: CommandFailure, message: string, options?: ErrorOptions) { super(message, options); }
}

function commandFailureMessage(reason: CommandFailure, action: BirdDogAction['kind']) {
  switch (reason) {
    case 'not-sent': return 'The BirdDog command was not sent. Check the camera connection before trying again';
    case 'syntax-error': return 'BirdDog rejected the command format';
    case 'buffer-full': return 'BirdDog was busy and could not accept the command';
    case 'canceled': return 'BirdDog canceled the command. Check the preview before trying again';
    case 'not-executable': return action === 'recall'
      ? 'BirdDog rejected the preset recall. Check that it has saved framing'
      : 'BirdDog could not execute the command in its current state';
  }
}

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
  private interlock: Interlock | undefined;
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
    if (this.interlock?.kind === 'command') throw new BirdDogMotionError(COMMAND_UNCONFIRMED);
    const preset = action.kind === 'recall' || action.kind === 'save' ? this.presetChange(action) : undefined;

    let attempt: Attempt | undefined;
    try {
      await this.exclusive(async operation => {
        signal.throwIfAborted();
        const recheck = this.interlock !== undefined;
        const before = recheck || action.kind === 'save'
          ? await this.stablePosition(operation, recheck ? {} : undefined)
          : await this.readPosition(operation);
        operation.checkDeadline();
        if (recheck) this.interlock = undefined;
        const change: CameraChange = preset ?? { kind: 'moveAbsolute', position: this.target(before, action) };
        if (change.kind === 'moveAbsolute' && samePosition(change.position, before)) return;
        signal.throwIfAborted();
        operation.checkDeadline();

        const command = { kind: 'command', action: action.kind } satisfies Attempt;
        this.interlock = attempt = command;
        const active = operation.signal;
        try {
          switch (change.kind) {
            case 'recall': await this.port.recall(change.slot, active); break;
            case 'save': await this.port.save(change.slot, active); break;
            case 'moveAbsolute': await this.port.moveAbsolute(change.position, active, before); break;
            default: { const exhaustive: never = change; throw new Error(exhaustive); }
          }
        } catch (error) {
          // The same attempt still owns the fence. Terminal rejection and an unsent
          // command cannot cause a late move, but a new action needs a fresh pose.
          if (error instanceof BirdDogCommandError && this.interlock === command) {
            this.interlock = { kind: 'recheck' };
          }
          throw error;
        }
        // A late completion cannot clear the interlock after the operation has ended.
        active.throwIfAborted();
        const check: PositionCheck = change.kind === 'moveAbsolute'
          ? { expected: change.position, samples: 1, zoomTolerance: this.zoomTolerance }
          : { expected: change.kind === 'save' ? before : undefined };
        this.interlock = attempt = { kind: 'readback', action: action.kind, check };
        await this.stablePosition(operation, check);
        operation.checkDeadline();
        this.interlock = undefined;
      });
    } catch (error) {
      if (attempt) {
        const cause = attempt.kind === 'readback' ? attempt.check.failure : undefined;
        const reason = error instanceof BirdDogReadError || error instanceof BirdDogCommandError ? error.reason
          : error instanceof BirdDogMotionTimeoutError ? cause ?? 'deadline' : 'exchange-failed';
        console.warn('BirdDog PTZ unconfirmed', { action: attempt.action, stage: attempt.kind, reason });
      }
      if (error instanceof BirdDogCommandError) throw new BirdDogMotionError(commandFailureMessage(error.reason, action.kind));
      const blockedStage = attempt?.kind ?? this.interlock?.kind;
      if (blockedStage === 'command') throw new BirdDogMotionError(COMMAND_UNCONFIRMED);
      if (blockedStage === 'readback') throw new BirdDogMotionError(POSITION_UNCONFIRMED);
      if (blockedStage === 'recheck') throw new BirdDogMotionError(RECHECK_UNCONFIRMED);
      if (error instanceof BirdDogMotionError) throw error;
      if (error instanceof BirdDogReadError && error.reason === 'invalid-reply')
        throw new BirdDogMotionError('BirdDog returned an invalid camera position');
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
      throw new BirdDogReadError('invalid-reply', 'BirdDog returned an invalid camera position');
    }
    return { pan, tilt, zoom };
  }

  private async stablePosition(operation: Operation, check?: PositionCheck) {
    const { expected, samples = STABLE_POSITION_SAMPLES, zoomTolerance = 0 } = check ?? {};
    let previous: BirdDogPosition | undefined;
    let matches = 0;
    for (;;) {
      operation.checkDeadline();
      let position: BirdDogPosition;
      try {
        position = await this.readPosition(operation);
      } catch (error) {
        if (!check || !(error instanceof BirdDogReadError)) throw error;
        check.failure = error.reason;
        if (error.reason === 'invalid-reply') throw error;
        operation.checkDeadline();
        previous = undefined;
        matches = 0;
        await delay(POSITION_SAMPLE_INTERVAL_MS, undefined, { signal: operation.signal });
        continue;
      }
      operation.checkDeadline();
      matches = previous && samePosition(previous, position) ? matches + 1 : 1;
      const atExpected = !expected || position.pan === expected.pan && position.tilt === expected.tilt
        && Math.abs(position.zoom - expected.zoom) <= zoomTolerance;
      if (matches >= samples && atExpected) return position;
      if (check) check.failure = atExpected ? 'position-unsettled' : 'position-mismatch';
      previous = position;
      await delay(POSITION_SAMPLE_INTERVAL_MS, undefined, { signal: operation.signal });
    }
  }

  private async exclusive<T>(work: (operation: Operation) => Promise<T>): Promise<T> {
    const active = new AbortController();
    this.active = active;
    const { signal } = active;
    const deadline = performance.now() + OPERATION_TIMEOUT_MS;
    const timeout = () => active.abort(new BirdDogMotionTimeoutError('BirdDog framing check timed out'));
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
