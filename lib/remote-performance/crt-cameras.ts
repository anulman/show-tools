import { Schema } from 'effect';
import type { CrtCameraId, CrtCameraProfile, OfflineCrtCameras, ReadyCrtCameras } from './crt-camera-schema.js';
import type { CrtCameraPreviews } from './crt-camera-previews.js';
import { ObsCrtConnection, ObsCrtError, obsSceneUuid, type ObsCrtRequest } from './obs-crt-connection.js';
import { BirdDogMotionError, type BirdDogMotion } from './birddog-motion.js';
import type { BirdDogAction, BirdDogRename } from './birddog-schema.js';
import type { BirdDogPresetNames } from './birddog-preset-names.js';

const collection = Schema.decodeUnknownSync(Schema.Struct({ currentSceneCollectionName: Schema.String }));
const sceneItem = Schema.Struct({
  sourceName: Schema.NonEmptyString,
  sceneItemId: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
  sceneItemIndex: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  sceneItemEnabled: Schema.Boolean,
  inputKind: Schema.NullOr(Schema.NonEmptyString),
});
const group = Schema.decodeUnknownSync(Schema.Struct({ sceneItems: Schema.Array(sceneItem) }));
type ManagedInput = { id: CrtCameraId; item: typeof sceneItem.Type };
type GroupProfile = Extract<CrtCameraProfile, { group: string }>;
type ProgramScenesProfile = Extract<CrtCameraProfile, { mode: 'program-scenes' }>;

const obsScene = Schema.Struct({ sceneName: Schema.NonEmptyString, sceneUuid: obsSceneUuid });
const sceneList = Schema.decodeUnknownSync(Schema.Struct({
  scenes: Schema.Array(obsScene),
  currentProgramSceneName: Schema.NonEmptyString,
  currentProgramSceneUuid: obsSceneUuid,
}));

const recordingStatus = Schema.decodeUnknownSync(Schema.Struct({ outputActive: Schema.Boolean }));
const MAX_PENDING_CUTS = 2;
const OPERATION_TIMEOUT_MS = 3500;
const RECONNECT_DELAY_MS = 1000;

type CameraCut =
  | { kind: 'applied'; snapshot: ReadyCrtCameras }
  | { kind: 'invalid' | 'busy'; error: string }
  | { kind: 'unavailable'; error: string; snapshot: OfflineCrtCameras };

export class CrtCameras {
  private readonly baseCameras: OfflineCrtCameras['cameras'];
  private presetLabels: NonNullable<OfflineCrtCameras['cameras'][number]['ptz']>['presets'] = [];
  private connection: ObsCrtConnection | undefined;
  private retryAt = 0;
  private closed = false;
  private tail = Promise.resolve();
  private reading: Promise<ReadyCrtCameras | OfflineCrtCameras> | undefined;
  private pendingCuts = 0;
  private startingRecording?: Promise<void>;

  constructor(private readonly profile: CrtCameraProfile, private readonly password: string | undefined,
    readonly previews?: CrtCameraPreviews, private readonly birdDog?: BirdDogMotion,
    private readonly presetNames?: BirdDogPresetNames) {
    const ptz = profile.birdDog;
    if (ptz) this.presetLabels = (presetNames?.read(ptz.cameraId, ptz.presets) ?? ptz.presets).map(({ id, label }) => ({ id, label }));
    this.baseCameras = profile.cameras.map(({ id, label }) => {
      const preview = previews?.enabled(id);
      const ptz = preview && birdDog && profile.birdDog?.cameraId === id
        ? { presets: this.presetLabels, offAir: false } : undefined;
      return { id, label, ...(preview ? { previewEnabled: true } : {}), ...(ptz ? { ptz } : {}) };
    });
  }

  private cameraList(offAir: boolean): OfflineCrtCameras['cameras'] {
    if (!this.profile.birdDog) return this.baseCameras;
    return this.baseCameras.map(camera =>
      camera.ptz ? { ...camera, ptz: { presets: this.presetLabels, offAir } } : camera);
  }

  renameBirdDogPreset(command: BirdDogRename): ReturnType<BirdDogPresetNames["rename"]> {
    const ptz = this.profile.birdDog;
    if (!this.presetNames || !ptz || ptz.cameraId !== command.cameraId)
      return { status: 404, error: 'Preset naming is unavailable for this camera.' };
    const result = this.presetNames.rename(command, ptz.presets);
    if (result.status === 204) this.presetLabels = result.presets.map(({ id, label }) => ({ id, label }));
    return result;
  }

  snapshot() {
    if (!this.reading) {
      this.reading = this.enqueue(undefined).then(result =>
        result.kind === 'applied' || result.kind === 'unavailable' ? result.snapshot
          : { kind: 'offline', cameras: this.cameraList(false) } satisfies OfflineCrtCameras).finally(() => { this.reading = undefined; });
    }
    return this.reading;
  }

  select(cameraId: CrtCameraId): Promise<CameraCut> {
    if (!this.profile.cameras.some(camera => camera.id === cameraId))
      return Promise.resolve({ kind: 'invalid', error: 'Unknown CRT camera' });
    if (this.pendingCuts >= MAX_PENDING_CUTS)
      return Promise.resolve({ kind: 'busy', error: 'Another CRT camera cut is pending' });
    this.pendingCuts++;
    return this.enqueue(cameraId).finally(() => { this.pendingCuts--; });
  }

  async controlBirdDog(cameraId: string, action: BirdDogAction, signal: AbortSignal) {
    const birdDog = this.birdDog;
    if (!birdDog || this.profile.birdDog?.cameraId !== cameraId || !this.previews?.enabled(cameraId))
      return { status: 404, error: 'BirdDog framing is unavailable for this camera' };
    try {
      await birdDog.run(action, signal);
      return { status: 204 };
    } catch (error) {
      return { status: 409, error: error instanceof BirdDogMotionError ? error.message : 'BirdDog action was not confirmed. Check framing before trying again.' };
    }
  }

  ensureRecording() {
    this.startingRecording ??= this.queue(async deadline => {
      try {
        await this.withConnection(deadline, async request => {
          if (recordingStatus(await request({ requestType: 'GetRecordStatus' })).outputActive) return;
          try { await request({ requestType: 'StartRecord' }); }
          catch (error) {
            // OBS can be started manually between the status read and our request.
            if (!recordingStatus(await request({ requestType: 'GetRecordStatus' })).outputActive) throw error;
          }
        });
      } catch {
        // OBS availability must not prevent a performance. Camera status shows when recording is unconfirmed.
      }
    }).finally(() => { this.startingRecording = undefined; });
    return this.startingRecording;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.presetNames?.close();
    this.connection?.close();
    this.previews?.close();
    this.birdDog?.close();
  }

  private enqueue(selected: CrtCameraId | undefined): Promise<CameraCut> {
    return this.queue(deadline => this.run(deadline, selected));
  }

  private queue<T>(operation: (deadline: number) => Promise<T>): Promise<T> {
    const deadline = performance.now() + OPERATION_TIMEOUT_MS;
    const next = this.tail.then(() => operation(deadline));
    this.tail = next.then(() => {}, () => {});
    return next;
  }

  private async withConnection<T>(deadline: number, operation: (request: ObsCrtRequest) => Promise<T>) {
    try {
      if (this.closed) throw new ObsCrtError('CRT camera controls have closed');
      if (!this.password) throw new ObsCrtError('The OBS camera password is unavailable on the Desk server');
      if (performance.now() >= deadline) throw new ObsCrtError('CRT camera request expired while waiting');
      const disconnected = this.connection?.disconnected;
      if (disconnected && (!disconnected.mayReconnect || performance.now() < this.retryAt)) throw disconnected;
      if (!this.connection || disconnected) this.connection = new ObsCrtConnection(this.profile.url, this.password);
      return await this.connection.run(deadline, operation);
    } finally {
      if (this.connection?.closed && performance.now() >= this.retryAt) this.retryAt = performance.now() + RECONNECT_DELAY_MS;
    }
  }

  private async run(deadline: number, selected: CrtCameraId | undefined): Promise<CameraCut> {
    try {
      const profile = this.profile;
      const program = await this.withConnection(deadline, async request => profile.mode === 'program-scenes'
        ? this.runProgramScenes({ profile, request, selected })
        : { selectedId: await this.runGroup({ profile, request, selected }), programUuid: null });
      // Older open Desk tabs still decode the tally for their framing controls.
      const offAir = program.programUuid !== null && program.selectedId !== profile.birdDog?.cameraId &&
        (profile.birdDog?.offAirSceneUuids?.some(uuid => uuid.toLowerCase() === program.programUuid?.toLowerCase()) ?? false);
      const recording = selected === undefined
        ? await this.withConnection(deadline, async request =>
          recordingStatus(await request({ requestType: 'GetRecordStatus' })).outputActive).catch(() => undefined)
        : undefined;
      return { kind: 'applied', snapshot: { kind: 'ready', cameras: this.cameraList(offAir), selectedId: program.selectedId,
        ...(recording === undefined ? {} : { recording }) } };
    } catch (error) {
      const target = this.profile.mode === 'program-scenes' ? 'Program scenes' : 'camera group';
      return { kind: 'unavailable', snapshot: { kind: 'offline', cameras: this.cameraList(false) }, error: error instanceof ObsCrtError ? error.message : 'Cannot read the configured OBS ' + target };
    }
  }

  private async checkCollection(request: ObsCrtRequest) {
    const value = collection(await request({ requestType: 'GetSceneCollectionList' }));
    if (value.currentSceneCollectionName !== this.profile.sceneCollection)
      throw new ObsCrtError('The configured OBS scene collection is inactive');
  }

  private async runProgramScenes({ profile, request, selected }: {
    profile: ProgramScenesProfile; request: ObsCrtRequest; selected: CrtCameraId | undefined;
  }) {
    const readProgram = async () => {
      await this.checkCollection(request);
      // Omitting canvasUuid selects the main canvas, where OBS publishes Program.
      const { scenes, currentProgramSceneName, currentProgramSceneUuid } = sceneList(await request({ requestType: 'GetSceneList' }));
      await this.checkCollection(request);
      const byName = new Map(scenes.map(scene => [scene.sceneName, scene]));
      if (byName.size !== scenes.length || new Set(scenes.map(scene => scene.sceneUuid.toLowerCase())).size !== scenes.length)
        throw new ObsCrtError('OBS returned duplicate main canvas scene names or UUIDs');
      const program = byName.get(currentProgramSceneName);
      if (program?.sceneUuid !== currentProgramSceneUuid)
        throw new ObsCrtError('OBS could not identify the current Program scene');
      const allowed = profile.cameras.map(({ id, sceneName }) => {
        const scene = byName.get(sceneName);
        if (!scene) throw new ObsCrtError('Each configured CRT camera must match one OBS main canvas scene');
        return { id, sceneUuid: scene.sceneUuid };
      });
      return { allowed, programUuid: program.sceneUuid };
    };

    let { allowed, programUuid } = await readProgram();
    if (selected !== undefined) {
      const target = allowed.find(camera => camera.id === selected);
      if (!target) throw new ObsCrtError('The CRT camera Program scene is missing');
      if (target.sceneUuid !== programUuid) {
        await request({ requestType: 'SetCurrentProgramScene', requestData: { sceneUuid: target.sceneUuid } });
        ({ allowed, programUuid } = await readProgram());
        if (programUuid !== target.sceneUuid || !allowed.some(camera => camera.id === selected && camera.sceneUuid === programUuid))
          throw new ObsCrtError('OBS did not confirm the CRT camera Program cut');
      }
    }
    return { selectedId: allowed.find(camera => camera.sceneUuid === programUuid)?.id ?? null, programUuid };
  }

  private async runGroup({ profile, request, selected }: {
    profile: GroupProfile; request: ObsCrtRequest; selected: CrtCameraId | undefined;
  }): Promise<CrtCameraId | null> {
    const sceneName = profile.group;
    const readGroup = async () => {
      await this.checkCollection(request);
      const { sceneItems } = group(await request({ requestType: 'GetGroupSceneItemList', requestData: { sceneName } }));
      await this.checkCollection(request);
      return this.managedInputs(profile, sceneItems);
    };
    const setEnabled = (item: typeof sceneItem.Type, sceneItemEnabled: boolean) => request({
      requestType: 'SetSceneItemEnabled', requestData: { sceneName, sceneItemId: item.sceneItemId, sceneItemEnabled },
    });
    let inputs = await readGroup();
    const fallbackId = profile.cameras[0].id;
    const shouldEnable = (id: CrtCameraId) => id === selected || id === fallbackId;
    const confirmed = () => inputs.every(({ id, item }) => item.sceneItemEnabled === shouldEnable(id));
    if (selected !== undefined && !confirmed()) {
      const target = inputs.find(input => input.id === selected);
      if (!target) throw new ObsCrtError('The CRT camera input is missing');
      const [fallback] = inputs;
      if (!target.item.sceneItemEnabled) await setEnabled(target.item, true);
      if (selected !== fallbackId && !fallback.item.sceneItemEnabled) await setEnabled(fallback.item, true);
      if (!target.item.sceneItemEnabled || !fallback.item.sceneItemEnabled) inputs = await readGroup();
      if (inputs.some(({ id, item }) => shouldEnable(id) && !item.sceneItemEnabled))
        throw new ObsCrtError('OBS did not confirm the target and fallback cameras were enabled');

      for (const { id, item } of inputs) {
        if (!shouldEnable(id) && item.sceneItemEnabled) await setEnabled(item, false);
      }
      inputs = await readGroup();
      if (!confirmed()) throw new ObsCrtError('OBS did not confirm the CRT camera cut');
    }
    return inputs.filter(input => input.item.sceneItemEnabled)
      .sort((a, b) => b.item.sceneItemIndex - a.item.sceneItemIndex)[0]?.id ?? null;
  }

  private managedInputs(profile: GroupProfile, items: readonly (typeof sceneItem.Type)[]): ManagedInput[] {
    if (new Set(items.map(item => item.sceneItemId)).size !== items.length ||
      new Set(items.map(item => item.sceneItemIndex)).size !== items.length)
      throw new ObsCrtError('The OBS camera group returned duplicate item IDs or positions');
    const inputs = profile.cameras.map(camera => {
      const matches = items.filter(item => item.sourceName === camera.sourceName);
      const [item] = matches;
      if (matches.length !== 1 || !item?.inputKind) throw new ObsCrtError('Each configured CRT camera must match one OBS group input');
      return { id: camera.id, item };
    });
    const [fallback, ...overlays] = inputs;
    if (overlays.some(input => input.item.sceneItemIndex < fallback.item.sceneItemIndex))
      throw new ObsCrtError('The first configured CRT camera must be the bottom managed OBS input');
    return inputs;
  }
}
