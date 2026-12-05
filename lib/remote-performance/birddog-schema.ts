import { Schema } from 'effect';

const id = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,47}$/));
const label = Schema.NonEmptyString.check(Schema.isMaxLength(64), Schema.isPattern(/^[^\x00-\x1f\x7f]+$/),
  Schema.makeFilter(value => value.trim() === value));
const sceneUuid = Schema.String.check(Schema.isPattern(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i));
const presetFields = { id, label };
const slot = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 63 }));
const preset = Schema.Struct({ ...presetFields, slot });
const presetCount = Schema.isMinLength(1);
const presetLimit = Schema.isMaxLength(16);
const browserPreset = Schema.Struct(presetFields);
export const BirdDogVisible = Schema.Struct({
  presets: Schema.Array(browserPreset).check(presetCount, presetLimit),
  offAir: Schema.optionalKey(Schema.Boolean),
});

const trimAxis = (min: number, max: number) => {
  const coordinate = Schema.Int.check(Schema.isBetween({ minimum: min, maximum: max }));
  return Schema.Struct({
    minimum: coordinate, maximum: coordinate,
    step: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4096 })),
  }).check(Schema.makeFilter(({ minimum, maximum, step }) => maximum - minimum >= step));
};
const panTilt = trimAxis(-32768, 32767);
const zoom = trimAxis(0, 0x4000);
const fieldSample = Schema.Struct({
  zoom: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0x4000 })),
  panPerPicture: Schema.Number.check(Schema.isBetween({ minimum: 1, maximum: 8192 })),
  tiltPerPicture: Schema.Number.check(Schema.isBetween({ minimum: 1, maximum: 8192 })),
});
const ipv4 = Schema.String.check(Schema.makeFilter(value => {
  const parts = value.split('.');
  if (parts.length !== 4 || parts.some(part => !/^\d{1,3}$/.test(part) || String(Number(part)) !== part || Number(part) > 255)) return false;
  const [a, b] = parts.map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}));
export const BirdDogProfile = Schema.Struct({
  protocol: Schema.Literals(['visca-x-series', 'visca-ptzoptics-tcp']),
  cameraId: id,
  offAirSceneUuids: Schema.optionalKey(Schema.Array(sceneUuid).check(Schema.isMaxLength(15),
    Schema.makeFilter(values => new Set(values.map(value => value.toLowerCase())).size === values.length))),
  host: ipv4,
  presets: Schema.Array(preset).check(presetCount, presetLimit, Schema.makeFilter(values =>
    new Set(values.map(value => value.id)).size === values.length &&
    new Set(values.map(value => value.label.toLowerCase())).size === values.length &&
    new Set(values.map(value => value.slot)).size === values.length)),
  trim: Schema.Struct({ pan: panTilt, tilt: panTilt, zoom }),
  speed: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 20 }))),
  zoomTolerance: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 8 }))),
  framing: Schema.optionalKey(Schema.Array(fieldSample).check(Schema.isMinLength(1), Schema.isMaxLength(16),
    Schema.makeFilter(values => values.every((point, index) => index === 0 || values[index - 1].zoom < point.zoom)))),
});
export type BirdDogProtocol = typeof BirdDogProfile.Type.protocol;
const step = Schema.Int.check(Schema.isBetween({ minimum: -1, maximum: 1 }));
const nudge = Schema.Struct({ kind: Schema.Literal('nudge'), pan: step, tilt: step, zoom: step })
  .check(Schema.makeFilter(({ pan, tilt, zoom }) => zoom === 0 ? pan !== 0 || tilt !== 0 : pan === 0 && tilt === 0));
const fraction = Schema.Number.check(Schema.isBetween({ minimum: -1, maximum: 1 }));
const aim = Schema.Struct({ kind: Schema.Literal('aim'), across: fraction, down: fraction })
  .check(Schema.makeFilter(({ across, down }) => across !== 0 || down !== 0));
const zoomBy = Schema.Struct({
  kind: Schema.Literal('zoom'), steps: Schema.Number.check(Schema.isBetween({ minimum: -8, maximum: 8 })),
}).check(Schema.makeFilter(({ steps }) => steps !== 0));
const action = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('recall'), preset: id }),
  Schema.Struct({ kind: Schema.Literal('save'), preset: id }),
  nudge,
  aim,
  zoomBy,
]);
export const decodeBirdDogCommand = Schema.decodeUnknownSync(Schema.Struct({ cameraId: id, action }), { onExcessProperty: 'error' });
export const decodeBirdDogFailure = Schema.decodeUnknownSync(Schema.Struct({ error: Schema.NonEmptyString.check(Schema.isMaxLength(256)) }));
export type BirdDogAction = typeof action.Type;
export type BirdDogPreset = typeof preset.Type;

const rename = Schema.Struct({ cameraId: id, presetId: id, expected: label, label });
export const decodeBirdDogRename = Schema.decodeUnknownSync(rename, { onExcessProperty: 'error' });
export type BirdDogRename = typeof rename.Type;
export const decodeBirdDogStoredNames = Schema.decodeUnknownSync(Schema.Array(preset));
