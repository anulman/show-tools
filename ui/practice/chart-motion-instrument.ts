import { MOTION_INSTRUMENTS, PITCHED_MOTION_SLOT } from '../../lib/performance/motion-instruments.js';

export function chartMotionInstrument(
  sources: readonly { readonly slot: number; readonly voiceId: string; readonly asset?: { readonly sha256: string } }[],
  voiceId: string,
) {
  const instrument = MOTION_INSTRUMENTS.find(entry => entry.id === voiceId);
  if (!instrument) return;
  if (voiceId === 'glockenspiel' && sources.some(source => source.voiceId === voiceId && source.slot === PITCHED_MOTION_SLOT && !source.asset))
    return { name: instrument.name, slots: [PITCHED_MOTION_SLOT, PITCHED_MOTION_SLOT, undefined, undefined] };
  const slots = instrument.samples.map(sample => sources.find(source =>
    source.voiceId === voiceId && source.asset?.sha256 === sample.sha256)?.slot);
  if (slots.some(slot => slot === undefined)) return;
  const { lightHit, hardHit, returnShake, hardReturn } = instrument.gestures;
  return { name: instrument.name, slots: [
    slots[lightHit], slots[hardHit],
    returnShake === undefined ? undefined : slots[returnShake],
    hardReturn === undefined ? undefined : slots[hardReturn],
  ] };
}
