import type { DeskView } from '../../lib/remote-performance/session-schema.js';
import { chartMotionInstrument } from '../practice/chart-motion-instrument.js';
import { calibratePhoneShake, readPhoneShakeCalibration, savePhoneShakeCalibration, type PhoneShakeCalibration } from '../practice/phone-calibration.js';
import { enablePhoneMotion, type MotionSurface } from '../practice/phone-motion.js';
import { readTambourineSettings } from '../practice/tambourine-tuning.js';
import { DEFAULT_WRIST_ACCENT, readSavedWristAccent } from '../practice/wrist-accent.js';

export function shakeInstrument(song: DeskView['song']) {
  const id = song.id === 'tribulations' ? 'tambourine' : song.id === 'christmas' ? 'sleigh-bells' : undefined;
  if (!id || !song.compiled) return;
  const instrument = chartMotionInstrument(song.compiled.externalSamples ?? [], id);
  if (!instrument) return;
  return { id, ...instrument, chartKey: JSON.stringify([song.id, song.compiled.source.digest, instrument.slots]) };
}

type ShakeInstrument = NonNullable<ReturnType<typeof shakeInstrument>>;
type ShakeTarget = {
  readonly scope: string;
  readonly instrument: ShakeInstrument;
  readonly runId: string | undefined;
  send(slot: number, ids: { commandId: string; expectedRunId: string }): Promise<unknown>;
};
export type ShakeMotionStatus =
  | { readonly kind: 'paused'; readonly resume: boolean; readonly message?: string }
  | { readonly kind: 'enabling'; readonly message: string }
  | { readonly kind: 'enabled'; readonly message?: string };

export function createShakeMotion({ changed, surface }: {
  changed(status: ShakeMotionStatus): void;
  surface?: MotionSurface;
}) {
  let target: ShakeTarget | undefined;
  let status: ShakeMotionStatus = { kind: 'paused', resume: false };
  let active: {
    cancel: AbortController;
    calibration?: PhoneShakeCalibration;
    resetStroke?: () => void;
  } | undefined;

  function publish(next: ShakeMotionStatus) {
    status = next;
    changed(next);
  }
  function suspend(message?: string) {
    if (status.kind === 'paused' && message === undefined) return;
    const resume = status.kind !== 'paused' || status.resume;
    active?.cancel.abort();
    active = undefined;
    publish({ kind: 'paused', resume, message });
  }

  return {
    suspend,
    observe(next: ShakeTarget | undefined) {
      const previous = target;
      target = next;
      if (!active || !previous) return;
      if (!next || previous.scope !== next.scope) {
        suspend();
        return;
      }
      const chartChanged = previous.instrument.chartKey !== next.instrument.chartKey;
      if (chartChanged) {
        const saved = status.kind === 'enabled' && readPhoneShakeCalibration(next.instrument.id, readTambourineSettings().tuning);
        if (!saved) {
          suspend();
          return;
        }
        active.calibration = saved;
      }
      if (chartChanged || previous.runId !== next.runId) {
        active.resetStroke?.();
        if (status.kind === 'enabled' && status.message) publish({ kind: 'enabled' });
      }
    },
    async enable() {
      if (!target || status.kind !== 'paused') return;
      const { instrument } = target;
      const settings = readTambourineSettings();
      const direction = settings.mode === 'gravity' ? 'gravity' : settings.mode === 'wrist' ? settings.axis : undefined;
      const accent = readSavedWristAccent() ?? DEFAULT_WRIST_ACCENT;
      const attempt: NonNullable<typeof active> = {
        cancel: new AbortController(),
        calibration: readPhoneShakeCalibration(instrument.id, settings.tuning),
      };
      active = attempt;
      const { signal } = attempt.cancel;
      const current = () => active === attempt && !signal.aborted;
      const calibration = attempt.calibration ? undefined : calibratePhoneShake(settings.tuning, direction, signal,
        prompt => publish({ kind: 'enabling', message: prompt }), settings.savedTuning);
      let sessionId: string | undefined;
      let sequence = 0;
      let heardDownstroke = false;
      publish({ kind: 'enabling', message: 'Waiting for motion permission…' });
      try {
        const motion = await enablePhoneMotion({
          surface,
          sensor: 'tambourine', signal, current,
          tambourineTuning: () => attempt.calibration?.tuning ?? settings.tuning,
          tambourineDirection: () => attempt.calibration ? attempt.calibration.direction : direction,
          wristAccentThreshold: () => attempt.calibration?.wristAccent ?? accent,
          tambourineCalibration: calibration?.read,
          tambourineTrace: calibration?.observe,
          hit(stroke) {
            const playing = target;
            if (!current() || status.kind !== 'enabled' || !playing?.runId || !sessionId) return;
            const slot = playing.instrument.slots[stroke];
            if (slot === undefined) return;
            if (attempt.calibration?.wristAccent !== undefined) {
              if (stroke < 2) heardDownstroke = true;
              else if (!heardDownstroke) return;
            }
            const expectedRunId = playing.runId;
            const sentSequence = ++sequence;
            void playing.send(slot, { commandId: `phone-motion/${sessionId}/${sentSequence}`, expectedRunId }).catch(error => {
              if (current() && status.kind === 'enabled' && target?.runId === expectedRunId && sentSequence === sequence) {
                publish({ kind: 'enabled', message: error instanceof Error ? error.message : 'The Desk could not play the shake.' });
              }
            });
          },
        });
        if (!current()) return;
        sessionId = crypto.randomUUID();
        if (calibration) {
          const fitted = await calibration.wait();
          if (!current() || !fitted) return;
          attempt.calibration = fitted;
          savePhoneShakeCalibration(instrument.id, fitted);
        }
        if (!current()) return;
        attempt.resetStroke = () => { heardDownstroke = false; motion.reset(); };
        attempt.resetStroke();
        publish({ kind: 'enabled' });
      } catch (error) {
        if (current()) suspend(error instanceof Error ? error.message : 'Motion could not start.');
      }
    },
  };
}
