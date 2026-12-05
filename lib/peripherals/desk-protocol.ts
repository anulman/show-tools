import { Schema } from 'effect';
import { AttemptSchema, DeskBootstrapSchema, InputLeaseReceiptSchema, NativeOutcomeSchema, NativePerformanceSchema,
  ServerEpochSchema } from '../remote-performance/session-schema.js';

export const DESK_PERIPHERAL_WIRE_VERSION = 1;

const { hostEpoch, revision, state, lights } = NativePerformanceSchema.fields;
const RoutingStateSchema = Schema.Struct({ inputRouting: state.fields.inputRouting });
const PeripheralPerformanceSchema = Schema.Struct({ hostEpoch, state: RoutingStateSchema, lights });
export type PeripheralPerformance = typeof PeripheralPerformanceSchema.Type;

const PeripheralViewSchema = Schema.Struct({
  serverEpoch: ServerEpochSchema,
  audio: Schema.Union([
    Schema.Struct({ kind: Schema.Literal('ready'), attempt: AttemptSchema, performance: PeripheralPerformanceSchema }),
    Schema.Struct({ kind: Schema.Literals(['off', 'starting', 'stopping', 'fault']) }),
  ]),
});

export const decodePeripheralView = Schema.decodeUnknownSync(PeripheralViewSchema);
export const decodePeripheralBootstrap = Schema.decodeUnknownSync(Schema.Struct({
  ...DeskBootstrapSchema.fields,
  view: PeripheralViewSchema,
}));
export const decodePeripheralPublication = Schema.decodeUnknownSync(Schema.Union([
  Schema.Struct({ type: Schema.Literal('desk'), view: PeripheralViewSchema }),
  Schema.Struct({ type: Schema.Literal('native'), serverEpoch: ServerEpochSchema, attempt: AttemptSchema, performance: PeripheralPerformanceSchema }),
  Schema.Struct({ type: Schema.Literal('event'), attempt: AttemptSchema }),
  Schema.Struct({ type: Schema.Literal('gap') }),
]));

const failedOutcome = NativeOutcomeSchema.members[1];
export const decodePeripheralCommandOutcome = Schema.decodeUnknownSync(Schema.Union([
  Schema.Struct({ outcome: Schema.Literal('applied'), hostEpoch }),
  failedOutcome,
]));
export const decodePeripheralAttachOutcome = Schema.decodeUnknownSync(Schema.Union([
  Schema.Struct({ outcome: Schema.Literal('applied'), hostEpoch, revision, state: RoutingStateSchema, receipt: InputLeaseReceiptSchema }),
  failedOutcome,
]));
