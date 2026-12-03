import type { MotionReading, TambourineTuning } from './phone-motion.js';
import { captureDownstrokeAxis, type TambourineDirection } from './tambourine-direction.js';

const stillMs = 120;
const freshReadingMs = 120;
const timeoutMs = 10000;

export function calibratePhoneShake(
  tuning: TambourineTuning, direction: TambourineDirection | undefined, signal: AbortSignal,
  prompt: (text: string) => void, preserveTuning = false,
) {
  let accept: ((reading: MotionReading) => void) | undefined;
  const wait = () => new Promise<{ tuning: TambourineTuning; direction: TambourineDirection | undefined } | undefined>((resolve, reject) => {
    if (signal.aborted) { resolve(undefined); return; }
    const captureAxis = Array.isArray(direction) ? captureDownstrokeAxis() : undefined;
    let calibratedDirection = direction;
    let last = -Infinity, stillSince: number | undefined, peak = 0;
    let stage: 'still' | 'shake' | 'settle' = 'still';
    const finish = () => {
      accept = undefined;
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
    };
    const abort = () => { finish(); resolve(undefined); };
    const timer = setTimeout(() => {
      finish();
      reject(new Error('No clear calibration shake detected. Tap Start to retry.'));
    }, timeoutMs);
    signal.addEventListener('abort', abort, { once: true });
    prompt('Hold the phone still in your playing grip');
    accept = reading => {
      const { x, y, z, gravity, time, rotation } = reading;
      if (x === null || y === null || z === null || ![x, y, z, time].every(Number.isFinite) || time <= last) return;
      if (time - last > freshReadingMs) stillSince = undefined;
      last = time;
      const magnitude = gravity ? Math.abs(Math.hypot(x, y, z) - 9.81) : Math.hypot(x, y, z);
      const angular = rotation && Math.hypot(rotation.x ?? 0, rotation.y ?? 0, rotation.z ?? 0);
      const quiet = magnitude <= 1.5 && (angular === undefined || angular <= 40);
      stillSince = quiet ? stillSince ?? time : undefined;
      const settled = stillSince !== undefined && time - stillSince >= stillMs;
      const wrist = captureAxis?.(reading);
      if (wrist?.kind === 'calibrated') calibratedDirection = wrist.axis;
      if (stage === 'still' && settled) {
        stage = 'shake';
        prompt('Shake once at playing strength, then hold still');
      } else if (stage === 'shake' && magnitude >= 5) {
        stage = 'settle';
        peak = magnitude;
      } else if (stage === 'settle') {
        peak = Math.max(peak, magnitude);
        if (!settled) return;
        if (captureAxis && calibratedDirection === direction) {
          stage = 'shake';
          prompt('Try one wrist downstroke, then hold still');
          return;
        }
        const shake = Math.max(4, Math.min(tuning.shake, peak * .55));
        const hardShake = Math.max(shake + 1, Math.min(tuning.hardShake, peak * 1.15));
        finish();
        resolve({ tuning: preserveTuning ? tuning : { ...tuning, shake, hardShake }, direction: calibratedDirection });
      }
    };
  });
  return {
    wait,
    read(reading: MotionReading): boolean {
      if (!accept) return false;
      accept(reading);
      return true;
    },
  };
}
