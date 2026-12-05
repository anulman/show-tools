import { Schema } from 'effect';
import { BirdDogProfile, BirdDogVisible } from './birddog-schema.js';

const scopedId = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,47}$/));
const cameraId = scopedId.pipe(Schema.brand('CrtCameraId'));
const studioCueId = scopedId.pipe(Schema.brand('StudioCueId'));
const displayText = Schema.NonEmptyString.check(
  Schema.isMaxLength(256), Schema.isPattern(/^[^\x00-\x1f\x7f]+$/),
).check(Schema.makeFilter(value => value.trim().length > 0));
const obsUrl = Schema.NonEmptyString.check(Schema.isMaxLength(2048), Schema.makeFilter(value => {
  try {
    const url = new URL(value);
    return (url.protocol === 'ws:' || url.protocol === 'wss:') && Boolean(url.hostname)
      && !url.username && !url.password && !url.search && !url.hash && !value.includes('#') && !value.includes('?');
  } catch { return false; }
}));
const cameraFields = { id: cameraId, label: displayText };
const visibleCamera = Schema.Struct({ ...cameraFields, previewEnabled: Schema.optionalKey(Schema.Boolean), ptz: Schema.optionalKey(BirdDogVisible) });
const previewPath = Schema.String.check(Schema.isMaxLength(256), Schema.isPattern(/^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/));
const preview = Schema.Struct({
  baseUrl: Schema.String.check(Schema.isMaxLength(2048), Schema.makeFilter(value => {
    try {
      const url = new URL(value);
      return (url.protocol === 'http:' || url.protocol === 'https:') && (value === url.origin || value === url.origin + '/');
    } catch { return false; }
  })),
  credentials: Schema.Struct({
    username: displayText.check(Schema.isPattern(/^[^:]+$/)),
    passwordFile: Schema.String.check(Schema.isPattern(/^\//), Schema.isMaxLength(4096)),
  }),
});
const cameraProfileFields = { ...cameraFields, previewPath: Schema.optionalKey(previewPath) };
const profileFields = {
  url: obsUrl,
  passwordFile: Schema.NonEmptyString.check(Schema.isPattern(/^\//), Schema.isMaxLength(4096)),
  sceneCollection: displayText,
  preview: Schema.optionalKey(preview),
};
const cameraCount = Schema.isMinLength(2);
const maxCameraCount = Schema.isMaxLength(16);
const uniqueCameraIds = Schema.makeFilter<readonly (typeof visibleCamera.Type)[]>(cameras =>
  new Set(cameras.map(entry => entry.id)).size === cameras.length || 'Camera IDs must be unique');

const studioCue = Schema.Struct({ id: studioCueId, label: displayText, sceneName: displayText });
const studioCues = Schema.Array(studioCue).check(
  Schema.isMaxLength(32),
  Schema.makeFilter(cues => new Set(cues.map(cue => cue.id)).size === cues.length || 'Studio cue IDs must be unique'),
  Schema.makeFilter(cues => new Set(cues.map(cue => cue.sceneName)).size === cues.length || 'Studio cue OBS scene names must be unique'),
);

const groupProfile = Schema.Struct({
  ...profileFields,
  mode: Schema.optionalKey(Schema.Never),
  birdDog: Schema.optionalKey(Schema.Never),
  studioCues: Schema.optionalKey(Schema.Never),
  group: displayText,
  cameras: Schema.Array(Schema.Struct({ ...cameraProfileFields, sourceName: displayText })).check(
    cameraCount, maxCameraCount, uniqueCameraIds,
    Schema.makeFilter(cameras => new Set(cameras.map(entry => entry.sourceName)).size === cameras.length || 'OBS input names must be unique'),
  ),
});
const programScenesProfile = Schema.Struct({
  ...profileFields,
  mode: Schema.Literal('program-scenes'),
  group: Schema.optionalKey(Schema.Never),
  birdDog: Schema.optionalKey(BirdDogProfile),
  studioCues: Schema.optionalKey(studioCues),
  cameras: Schema.Array(Schema.Struct({ ...cameraProfileFields, sceneName: displayText })).check(
    cameraCount, maxCameraCount, uniqueCameraIds,
    Schema.makeFilter(cameras => new Set(cameras.map(entry => entry.sceneName)).size === cameras.length || 'OBS scene names must be unique'),
  ),
});
export const CrtCameraProfileSchema = Schema.Union([groupProfile, programScenesProfile]).check(Schema.makeFilter(profile => {
  const paths = profile.cameras.flatMap(camera => camera.previewPath === undefined ? [] : [camera.previewPath]);
  if ((profile.preview !== undefined) !== (paths.length > 0)) return 'CRT camera previews require an upstream and explicit camera paths';
  if (profile.birdDog && !profile.cameras.some(camera => camera.id === profile.birdDog?.cameraId && camera.previewPath))
    return 'BirdDog PTZ requires a configured camera with its own preview path';
  return new Set(paths).size === paths.length || 'CRT camera preview paths must be unique';
}));

export const decodeCrtCameraSelection = Schema.decodeUnknownSync(Schema.Struct({ cameraId }), { onExcessProperty: 'error' });
export const decodeStudioCueSelection = Schema.decodeUnknownSync(Schema.Struct({ cueId: studioCueId }), { onExcessProperty: 'error' });
export type StudioCue = typeof studioCue.Type;
export type StudioCueId = typeof studioCueId.Type;
export type StudioSnapshot =
  | { kind: 'disabled' }
  | { kind: 'ready'; cues: readonly Pick<StudioCue, 'id' | 'label'>[]; programLabel: string | null }
  | { kind: 'offline'; cues: readonly Pick<StudioCue, 'id' | 'label'>[]; programLabel: null };
export type CrtCameraProfile = typeof CrtCameraProfileSchema.Type;
export type CrtCameraId = typeof cameraId.Type;
const visibleCameras = Schema.Array(visibleCamera).check(cameraCount, maxCameraCount, uniqueCameraIds);
const ready = Schema.Struct({ kind: Schema.Literal('ready'), cameras: visibleCameras, selectedId: Schema.NullOr(cameraId), recording: Schema.optionalKey(Schema.Boolean) })
  .check(Schema.makeFilter(snapshot => snapshot.selectedId === null || snapshot.cameras.some(entry => entry.id === snapshot.selectedId)));
const offline = Schema.Struct({ kind: Schema.Literal('offline'), cameras: visibleCameras });
const snapshot = Schema.Union([Schema.Struct({ kind: Schema.Literal('disabled') }), ready, offline]);

export const decodeCrtCameraSnapshot = Schema.decodeUnknownSync(snapshot, { onExcessProperty: 'error' });
export type CrtCamera = typeof visibleCamera.Type;
export type ReadyCrtCameras = typeof ready.Type;
export type OfflineCrtCameras = typeof offline.Type;
export type CrtCameraSnapshot = typeof snapshot.Type;
