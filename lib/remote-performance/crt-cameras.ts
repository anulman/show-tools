import { Schema } from 'effect';
import type { CrtCameraId, CrtCameraProfile, OfflineCrtCameras, ReadyCrtCameras } from './crt-camera-schema.js';
import type { CrtCameraPreviews } from './crt-camera-previews.js';
import { ObsCrtConnection, ObsCrtError, obsSceneUuid, type ObsCrtRequest } from './obs-crt-connection.js';
import { BirdDogMotionError, type BirdDogMotion } from './birddog-motion.js';
import type { BirdDogAction } from './birddog-schema.js';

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
  private readonly offline: OfflineCrtCameras;
  private connection: ObsCrtConnection | undefined;
  private retryAt = 0;
  private closed = false;
  private tail = Promise.resolve();
  private reading: Promise<ReadyCrtCameras | OfflineCrtCameras> | undefined;
  private pendingCuts = 0;
  private framing = false;
  private startingRecording?: Promise<void>;

  constructor(private readonly profile: CrtCameraProfile, private readonly password: string | undefined,
    readonly previews?: CrtCameraPreviews, private readonly birdDog?: BirdDogMotion) {
    this.offline = { kind: 'offline', cameras: profile.cameras.map(({ id, label }) => {
      const preview = previews?.enabled(id);
      const ptz = preview && birdDog && profile.birdDog?.cameraId === id
        ? { presets: profile.birdDog.presets.map(({ id, label }) => ({ id, label })), offAir: false } : undefined;
      return { id, label, ...(preview ? { previewEnabled: true } : {}), ...(ptz ? { ptz } : {}) };
    }) };
  }

  snapshot() {
    if (!this.reading) {
      this.reading = this.enqueue(undefined).then(result =>
        result.kind === 'applied' ? result.snapshot : this.offline).finally(() => { this.reading = undefined; });
    }
    return this.reading;
  }

  select(cameraId: CrtCameraId): Promise<CameraCut> {
    if (!this.profile.cameras.some(camera => camera.id === cameraId))
      return Promise.resolve({ kind: 'invalid', error: 'Unknown CRT camera' });
    if (this.pendingCuts >= MAX_PENDING_CUTS)
      return Promise.resolve({ kind: 'busy', error: 'Another CRT camera cut is pending' });
    if (this.framing && cameraId === this.profile.birdDog?.cameraId)
      return Promise.resolve({ kind: 'busy', error: 'Wait for BirdDog framing to finish before taking it to CRT' });
    this.pendingCuts++;
    return this.enqueue(cameraId).finally(() => { this.pendingCuts--; });
  }

  controlBirdDog(cameraId: string, action: BirdDogAction, signal: AbortSignal) {
    const birdDog = this.birdDog;
    if (!birdDog || this.profile.birdDog?.cameraId !== cameraId || !this.previews?.enabled(cameraId))
      return Promise.resolve({ status: 404, error: 'BirdDog framing is unavailable for this camera' });
    if (this.framing || this.pendingCuts)
      return Promise.resolve({ status: 409, error: 'Another camera action is pending' });
    this.framing = true;
    return this.queue(async deadline => {
      try {
        await birdDog.run(action, async () => {
          if (signal.aborted) return false;
          const current = await this.run(deadline, undefined, false);
          return !signal.aborted && current.kind === 'applied' &&
            current.snapshot.cameras.some(camera => camera.id === cameraId && camera.ptz?.offAir);
        });
        return { status: 204 };
      } catch (error) {
        return { status: 409, error: error instanceof BirdDogMotionError ? error.message : 'BirdDog action was not confirmed. Check framing before trying again.' };
      }
    }).finally(() => { this.framing = false; });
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
    this.closed = true;
    this.connection?.close();
    this.previews?.close();
    this.birdDog?.close();
  }

  private enqueue(selected: CrtCameraId | undefined): Promise<CameraCut> {
    return this.queue(async deadline => {
      if (selected !== undefined && selected === this.profile.birdDog?.cameraId &&
        (!this.birdDog || !await this.birdDog.confirmSettled())) {
        return { kind: 'busy', error: 'BirdDog position is unconfirmed. Keep the current CRT source and check framing.' };
      }
      return this.run(deadline, selected);
    });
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

  private async run(deadline: number, selected: CrtCameraId | undefined, includeRecording = selected === undefined): Promise<CameraCut> {
    try {
      const profile = this.profile;
      const program = await this.withConnection(deadline, async request => profile.mode === 'program-scenes'
        ? this.runProgramScenes({ profile, request, selected })
        : { selectedId: await this.runGroup({ profile, request, selected }), programUuid: null });
      const offAir = program.programUuid !== null && program.selectedId !== profile.birdDog?.cameraId &&
        (profile.birdDog?.offAirSceneUuids.some(uuid => uuid.toLowerCase() === program.programUuid?.toLowerCase()) ?? false);
      const cameras = offAir ? this.offline.cameras.map(camera =>
        camera.ptz ? { ...camera, ptz: { ...camera.ptz, offAir: true } } : camera) : this.offline.cameras;
      const recording = includeRecording
        ? await this.withConnection(deadline, async request =>
          recordingStatus(await request({ requestType: 'GetRecordStatus' })).outputActive).catch(() => undefined)
        : undefined;
      return { kind: 'applied', snapshot: { kind: 'ready', cameras, selectedId: program.selectedId,
        ...(recording === undefined ? {} : { recording }) } };
    } catch (error) {
      const target = this.profile.mode === 'program-scenes' ? 'Program scenes' : 'camera group';
      return { kind: 'unavailable', snapshot: this.offline, error: error instanceof ObsCrtError ? error.message : 'Cannot read the configured OBS ' + target };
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
