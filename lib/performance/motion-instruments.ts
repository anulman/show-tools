import manifest from '../../assets/instruments/motion/instruments.json' with { type: 'json' };
import type { ExternalSampleAsset } from './external-assets.js';

type MotionInstrument = {
  readonly id: string;
  readonly name: string;
  readonly gestures: {
    readonly lightHit: number;
    readonly hardHit: number;
    readonly returnShake?: number;
    readonly hardReturn?: number;
  };
  readonly samples: readonly (Omit<ExternalSampleAsset, 'uri'> & { readonly file: string })[];
};

export const MOTION_INSTRUMENTS: readonly MotionInstrument[] = manifest;
