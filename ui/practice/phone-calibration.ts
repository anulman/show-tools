import type { MotionReading, TambourineTrace, TambourineTuning } from './phone-motion.js';
import { captureDownstrokeAxis, type TambourineDirection } from './tambourine-direction.js';
import { fitWristAccent } from './wrist-accent.js';

const stillMs = 120;
const freshReadingMs = 120;
const timeoutMs = 10000;

export function calibratePhoneShake(
  tuning: TambourineTuning, direction: TambourineDirection | undefined, signal: AbortSignal,
  prompt: (text: string) => void, preserveTuning = false,
) {
  let accept: ((reading: MotionReading) => void) | undefined;
  let observe: ((entry: TambourineTrace) => void) | undefined;
  const wait = () => new Promise<{ tuning: TambourineTuning; direction: TambourineDirection | undefined; wristAccent?: number } | undefined>((resolve, reject) => {
    if (signal.aborted) { resolve(undefined); return; }
    const captureAxis = Array.isArray(direction) ? captureDownstrokeAxis() : undefined;
    let calibratedDirection = direction;
    let last = -Infinity, stillSince: number | undefined, peak = 0;
    let stage: 'still' | 'shake' | 'settle' = 'still';
    let wristAccent: number | undefined;
    const finish = () => {
      accept = undefined;
      observe = undefined;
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
    observe = entry => {
      if (entry.decision === 'waiting-for-stillness') return;
      if (wristAccent !== undefined) {
        const quiet = entry.magnitude !== undefined && entry.magnitude <= 1.5
          && Math.hypot(entry.reading.rotation?.x ?? 0, entry.reading.rotation?.y ?? 0, entry.reading.rotation?.z ?? 0) <= 40;
        stillSince = quiet ? stillSince ?? entry.reading.time : undefined;
        if (stillSince !== undefined && entry.reading.time - stillSince >= stillMs) {
          finish();
          resolve({ tuning, direction, wristAccent });
        }
      } else if (entry.downstrokeStrength !== undefined) {
        wristAccent = fitWristAccent(entry.downstrokeStrength);
        prompt(wristAccent === undefined ? 'Try a sharper main-beat downstroke' : 'Hold still before the count-in');
        stillSince = undefined;
      } else if (stage === 'still' && entry.decision === 'awaiting-downstroke') {
        stage = 'shake';
        prompt('Play one sharp main-beat downstroke, then hold still');
      }
    };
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
    observe(entry: TambourineTrace) { observe?.(entry); },
    read(reading: MotionReading): boolean {
      if (!accept) return false;
      accept(reading);
      return true;
    },
  };
}
