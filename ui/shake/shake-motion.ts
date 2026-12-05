import type { DeskView } from '../../lib/remote-performance/session-schema.js';
import { chartMotionInstrument } from '../practice/chart-motion-instrument.js';
import { calibratePhoneShake, readPhoneShakeCalibration, savePhoneShakeCalibration, type PhoneShakeCalibration } from '../practice/phone-calibration.js';
import { enablePhoneMotion, type MotionSurface } from '../practice/phone-motion.js';
import { readTambourineSettings } from '../practice/tambourine-tuning.js';
import { savedShakeRunLog, ShakeRunLog } from './run-log.js';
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
  readonly position?: { bar: number | null; beat: number | null; playing: boolean };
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
  const lastSavedLog = savedShakeRunLog();
  let log: ShakeRunLog | undefined;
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
    if (active && target?.runId === log?.id) log?.note(message ?? 'Motion suspended');
    log?.save();
    active?.cancel.abort();
    active = undefined;
    publish({ kind: 'paused', resume, message });
  }

  return {
    suspend,
    hasLog: () => Boolean(log || lastSavedLog),
    logText: () => log?.text() ?? lastSavedLog,
    observe(next: ShakeTarget | undefined) {
      const previous = target;
      target = next;
      if (previous?.runId && previous.runId !== next?.runId) {
        log?.note('Desk left run');
        log?.save();
      }
      if (next?.runId && next.runId !== log?.id) {
        log = new ShakeRunLog(next.runId, next.instrument.name);
        if (active?.calibration) log.note(`Calibration ${JSON.stringify(active.calibration)}`);
      }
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
    async enable(recalibrate = false) {
      if (!target || status.kind === 'enabling' || (status.kind === 'enabled' && !recalibrate)) return;
      if (recalibrate && active) suspend();
      if (recalibrate && target.runId === log?.id) log?.note('Recalibration requested');
      const { instrument } = target;
      const settings = readTambourineSettings();
      const sleighBells = () => target?.instrument.id === 'sleigh-bells';
      const direction = settings.mode === 'gravity' ? 'gravity' : settings.mode === 'wrist' ? settings.axis : undefined;
      const accent = readSavedWristAccent() ?? DEFAULT_WRIST_ACCENT;
      const attempt: NonNullable<typeof active> = {
        cancel: new AbortController(),
        calibration: recalibrate ? undefined : readPhoneShakeCalibration(instrument.id, settings.tuning),
      };
      active = attempt;
      const { signal } = attempt.cancel;
      const current = () => active === attempt && !signal.aborted;
      const calibration = attempt.calibration ? undefined : calibratePhoneShake(settings.tuning, sleighBells() ? undefined : direction, signal,
        prompt => publish({ kind: 'enabling', message: prompt }), settings.savedTuning);
      let sessionId: string | undefined;
      let sequence = 0;
      let heardDownstroke = false;
      const readTuning = () => attempt.calibration?.tuning ?? settings.tuning;
      publish({ kind: 'enabling', message: 'Waiting for motion permission…' });
      try {
        const motion = await enablePhoneMotion({
          surface,
          sensor: 'tambourine', signal, current,
          tambourineTuning: readTuning,
          sleighBells,
          tambourineDirection: () => sleighBells() ? undefined : attempt.calibration ? attempt.calibration.direction : direction,
          wristAccentThreshold: () => attempt.calibration?.wristAccent ?? accent,
          tambourineCalibration: calibration?.read,
          tambourineTrace(entry) {
            calibration?.observe(entry);
            if (target?.runId === log?.id) log?.motion(entry);
          },
          hit(stroke) {
            const playing = target;
            if (!current() || status.kind !== 'enabled' || !playing?.runId || !sessionId) return;
            const trace = log?.id === playing.runId ? log : undefined;
            const slot = playing.instrument.slots[stroke];
            if (slot === undefined || playing.position?.playing === false) {
              trace?.note(`Stroke ${stroke} skipped: ${slot === undefined ? 'no slot' : 'count-in'}`);
              return;
            }
            if (!sleighBells() && attempt.calibration?.wristAccent !== undefined) {
              if (stroke < 2) heardDownstroke = true;
              else if (!heardDownstroke) {
                trace?.note(`Stroke ${stroke} skipped: awaiting first downstroke`);
                return;
              }
            }
            const expectedRunId = playing.runId;
            const sentSequence = ++sequence;
            trace?.note(`Hit ${sentSequence} · stroke=${stroke} slot=${slot} bar=${playing.position?.bar ?? '-'} beat=${playing.position?.beat ?? '-'}`);
            void playing.send(slot, { commandId: `phone-motion/${sessionId}/${sentSequence}`, expectedRunId }).then(() => {
              trace?.note(`Hit ${sentSequence} · Desk acknowledged`);
            }, error => {
              trace?.note(`Hit ${sentSequence} · Desk error: ${error instanceof Error ? error.message : String(error)}`);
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
        if (target?.runId === log?.id) log?.note(`Motion enabled · ${JSON.stringify(attempt.calibration)}`);
        publish({ kind: 'enabled' });
      } catch (error) {
        if (current()) suspend(error instanceof Error ? error.message : 'Motion could not start.');
      }
    },
  };
}
