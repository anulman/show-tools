import { angularVelocity, gravityProjection, normalizeDownstrokeAxis, type DownstrokeAxis } from './tambourine-direction.js';
import type { MotionReading, TambourineSlot, TambourineTrace } from './phone-motion.js';

type Frame = { time: number; angular: DownstrokeAxis; speed: number; vertical: number };
type Stroke =
  | { kind: 'ready' }
  | { kind: 'down'; peak: Frame; firstAxis: DownstrokeAxis }
  | { kind: 'return'; time: number; reverseSpeed: number; reverseFloor: number };

const dot = (a: DownstrokeAxis, b: DownstrokeAxis) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

export function tambourineWristGrooveDetector(
  play: (slot: TambourineSlot) => void,
  accentThreshold: () => number,
  trace?: (entry: TambourineTrace) => void,
) {
  let previous: Frame | undefined;
  let axis: DownstrokeAxis | undefined;
  let stroke: Stroke = { kind: 'ready' };
  let quietSince: number | undefined;
  let armed = false;
  let lastHit = -Infinity;
  let lastDownwardImpulse = -Infinity;

  function discardPartialStroke() {
    previous = undefined;
    axis = undefined;
    stroke = { kind: 'ready' };
    quietSince = undefined;
    lastDownwardImpulse = -Infinity;
  }

  function detect(reading: MotionReading) {
    const { time } = reading;
    if (!Number.isFinite(time) || (previous && time <= previous.time)) return;
    const angular = angularVelocity(reading);
    const projection = gravityProjection(reading);
    if (!angular || !projection || (previous && time - previous.time > 80)) {
      discardPartialStroke();
      if (!angular || !projection) {
        trace?.({ reading, decision: angular ? 'missing-gravity' : 'missing-rotation', slots: [] });
        return;
      }
    }
    const { magnitude, verticalAcceleration: vertical, gravityMagnitude } = projection;
    const angularSpeed = Math.hypot(...angular);
    const trialAxis = axis ?? (stroke.kind === 'down' ? stroke.firstAxis : undefined);
    const speed = trialAxis ? dot(trialAxis, angular) : angularSpeed;
    const prior = previous;
    previous = { time, angular, speed, vertical };
    const report = (decision: TambourineTrace['decision'], slot?: TambourineSlot, strength?: number) => {
      trace?.({ reading, magnitude, gravityMagnitude, verticalAcceleration: vertical,
        signedSpeed: axis ? dot(axis, angular) : undefined, downstrokeStrength: strength, decision,
        gesture: slot === undefined ? undefined : slot === 2 ? 'upshake' : 'hit',
        slots: slot === undefined ? [] : [slot] });
    };

    if (magnitude <= 1.5 && angularSpeed <= 40) {
      quietSince ??= time;
      if (time - quietSince >= 64) armed = true;
      if (time - quietSince >= 850) {
        axis = undefined;
        stroke = { kind: 'ready' };
      }
    } else quietSince = undefined;
    if (!armed) { report('waiting-for-stillness'); return; }
    if (vertical >= 3) lastDownwardImpulse = time;

    if (stroke.kind === 'return') {
      stroke.reverseSpeed = Math.max(stroke.reverseSpeed, -speed);
      if (time - stroke.time > 380) {
        stroke = { kind: 'ready' };
      } else if (speed > 0 && stroke.reverseSpeed >= stroke.reverseFloor && time - stroke.time >= 32) {
        stroke = { kind: 'ready' };
        play(2);
        report('shake', 2);
      } else {
        report('waiting-for-return');
        return;
      }
    }

    if (stroke.kind === 'down' && time - stroke.peak.time > 135) stroke = { kind: 'ready' };
    const canStart = axis ? speed >= 220 : speed >= 300 && magnitude >= 12
      && time - lastDownwardImpulse <= 75 && speed > (prior?.speed ?? 0);
    if ((stroke.kind === 'ready' && canStart) || (stroke.kind === 'down' && speed > stroke.peak.speed)) {
      const firstAxis = stroke.kind === 'down' ? stroke.firstAxis : normalizeDownstrokeAxis(angular);
      if (firstAxis) stroke = { kind: 'down', peak: previous, firstAxis };
    }
    if (stroke.kind === 'ready') { report('awaiting-downstroke'); return; }
    const peak = stroke.peak;
    const brake = prior ? (prior.speed - speed) * 1000 / (time - prior.time) : 0;
    const confirmed = speed <= peak.speed * .55 && magnitude >= Math.max(9, Math.min(20, peak.speed * .028))
      && brake >= Math.max(3200, peak.speed * 12)
      && (axis !== undefined || vertical <= 0 || Boolean(prior && prior.vertical - vertical >= 4));
    if (confirmed && time - lastHit >= 80) {
      axis ??= stroke.firstAxis;
      if (axis) {
        const projectedPeak = dot(axis, peak.angular);
        const strength = projectedPeak / 1500;
        const slot = strength >= accentThreshold() ? 1 : 0;
        lastHit = time;
        stroke = { kind: 'return', time, reverseSpeed: Math.max(0, -dot(axis, angular)), reverseFloor: Math.max(110, projectedPeak * .30) };
        play(slot);
        report('hit', slot, strength);
        return;
      }
    }
    if (speed <= 0) stroke = { kind: 'ready' };
    report('waiting-for-turn');
  }

  return Object.assign(detect, {
    reset(calibrated = false) {
      discardPartialStroke();
      armed ||= calibrated;
      lastHit = -Infinity;
    },
  });
}
