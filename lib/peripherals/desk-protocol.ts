import { Schema } from 'effect';
import { DeskBootstrapSchema, DeskViewSchema, NativeDeskPublicationSchema } from '../remote-performance/session-schema.js';

const { serverEpoch, audio } = DeskViewSchema.fields;
const PeripheralViewSchema = Schema.Struct({ serverEpoch, audio });

export const decodePeripheralView = Schema.decodeUnknownSync(PeripheralViewSchema);
export const decodePeripheralBootstrap = Schema.decodeUnknownSync(Schema.Struct({
  ...DeskBootstrapSchema.fields,
  view: PeripheralViewSchema,
}));
export const decodePeripheralPublication = Schema.decodeUnknownSync(Schema.Union([
  Schema.Struct({ type: Schema.Literal('desk'), view: PeripheralViewSchema }),
  ...NativeDeskPublicationSchema.members,
]));
