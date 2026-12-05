import type { LiveEffectDefinition } from './model.js';
import { PF } from './wasm-abi.js';

function bounded(value: number, minimum: number, maximum: number): boolean {
  return Number.isFinite(value) && value >= minimum && value <= maximum;
}

export function voiceEffectWire(effect: LiveEffectDefinition): readonly [number, number, number, number, number] {
  if (!effect || !bounded(effect.wet, 0, 1)) throw new Error('Invalid voice effect');
  switch (effect.kind) {
    case 'slapback':
      if (!bounded(effect.delayMs, 40, 250) || !bounded(effect.feedback, 0, .7)) throw new Error('Invalid slapback effect');
      return [PF.EFFECT_SLAPBACK, effect.delayMs, effect.feedback, effect.wet, 0];
    case 'chorus':
      if (!bounded(effect.rateHz, .05, 5) || !bounded(effect.depthMs, 0, 9) || !bounded(effect.baseDelayMs, 10, 40)) throw new Error('Invalid chorus effect');
      return [PF.EFFECT_CHORUS, effect.rateHz, effect.depthMs, effect.baseDelayMs, effect.wet];
    case 'hall-reverb':
      return [PF.EFFECT_HALL_REVERB, effect.wet, 0, 0, 0];
    default: {
      const unsupported: never = effect;
      throw new Error('Unsupported voice effect: ' + JSON.stringify(unsupported));
    }
  }
}

export function writeVoiceEffect(view: DataView, offset: number, effect: LiveEffectDefinition): void {
  const [type, ...values] = voiceEffectWire(effect);
  view.setUint32(offset + PF.EFFECT_TYPE_OFFSET, type, true);
  view.setUint32(offset + PF.EFFECT_VERSION_OFFSET, 1, true);
  values.forEach((value, index) => view.setFloat64(offset + PF.EFFECT_PARAMETER_OFFSET + index * 8, value, true));
}
