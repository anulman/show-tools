import type { TunerState } from '../../lib/tuner/model.js';

export function localTunerReference() {
  let context: AudioContext | undefined;
  let tone: OscillatorNode | undefined;
  let lastPreview: string | undefined;

  function stop() {
    if (!tone) return;
    tone.stop();
    tone.disconnect();
    tone = undefined;
  }

  return {
    async unlock() {
      context ??= new AudioContext();
      if (context.state !== 'running') await context.resume();
    },
    update(state: TunerState) {
      const preview = state.preview;
      const key = preview.kind === 'silent' ? undefined : `${state.revision}/${preview.kind}/${preview.step}`;
      if (key === lastPreview) return;
      lastPreview = key;
      stop();
      if (!context || context.state !== 'running' || preview.kind === 'silent') return;
      const target = state.targets[preview.step];
      if (!target) return;
      const start = context.currentTime;
      const end = start + 1.5;
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      oscillator.frequency.value = 440 * 2 ** ((target.midi - 69) / 12);
      gain.gain.setValueAtTime(0, start);
      gain.gain.linearRampToValueAtTime(.12, start + .01);
      gain.gain.setValueAtTime(.12, end - .03);
      gain.gain.linearRampToValueAtTime(0, end);
      oscillator.connect(gain).connect(context.destination);
      oscillator.onended = () => { oscillator.disconnect(); gain.disconnect(); if (tone === oscillator) tone = undefined; };
      oscillator.start(start);
      oscillator.stop(end);
      tone = oscillator;
    },
    reset() { stop(); lastPreview = undefined; },
    dispose() { stop(); void context?.close().catch(() => {}); context = undefined; lastPreview = undefined; },
  };
}
