import { chartMetadata } from '../../lib/performance/chart.js';
import { decodeInputBindings, type InputBindings } from '../../lib/performance/input-bindings.js';
import type { TunerPort, TunerState } from '../../lib/tuner/model.js';
import { HardwareKeyRejectedError } from './hardware-auth.js';
import { VOICE_PROFILE_COUNT } from '../../lib/performance/model.js';
import { decodeSongChoices, decodeDeskBootstrap, decodeDeskPublication, decodeAudioDecision, decodeNativeOutcome, decodeInputAttachOutcome, decodeInputIntentStatus } from './remote-schema.js';
import { decodeSongPreview, MAX_DEMO_BYTES } from '../../lib/remote-performance/session-schema.js';
import { decodeRecordingArchive, type ArchivedRecording } from '../../lib/remote-performance/recording-archive-schema.js';
import type { DeskView, NativePerformance, NativeTarget, InputIntentStatus, InputAttachOutcome, NativeOutcome, InputLeaseReceipt } from '../../lib/remote-performance/session-schema.js';
import type { ChannelId, ChannelSettings, ChartMetadata, Control, PracticeEvent, PracticeState, StartOptions, LiveEffectDefinition, VoiceEffectConfiguration } from '../../lib/performance/model.js';
import type { InputAttachArgs, InputEventArgs, InputRevokeArgs } from './musical-input-policy.js';
import { decodeCrtCameraSnapshot, type CrtCameraId } from '../../lib/remote-performance/crt-camera-schema.js';
import { decodeBirdDogFailure, type BirdDogAction, type BirdDogRename } from '../../lib/remote-performance/birddog-schema.js';

async function readJson(response: Response): Promise<unknown> {
  const text = await response.text();
  if (text.length > 8 * 1024 * 1024) throw new Error('Remote response is too large');
  return JSON.parse(text);
}

export type RemoteConnection =
  | { readonly kind: 'connecting' }
  | { readonly kind: 'connected' }
  | { readonly kind: 'disconnected'; readonly error: string };

export class RemoteDesk {
  private readonly listeners = new Set<(view: DeskView) => void>();
  private readonly abort = new AbortController();
  private sequence = 0;
  private connectionState: RemoteConnection = { kind: 'connecting' };
  private disposed = false;
  private endpoint: RemoteSession | undefined;
  private constructor(private readonly token: string, private readonly sessionId: string, private readonly inputOwnerToken: string, private latest: DeskView) { this.updateEndpoint(); }
  static async connect(token: string, signal?: AbortSignal) {
    const response = await fetch('/api/session', { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store', signal });
    if (response.status === 401 || response.status === 403) throw new HardwareKeyRejectedError();
    if (!response.ok) throw new Error(`Remote desk failed (${response.status})`);
    const bootstrap = decodeDeskBootstrap(await readJson(response));
    return new RemoteDesk(token, bootstrap.sessionId, bootstrap.inputOwnerToken, bootstrap.view);
  }
  snapshot() { return this.latest; }
  get connection(): RemoteConnection { return this.connectionState; }
  subscribe(listener: (view: DeskView) => void) { this.listeners.add(listener); listener(this.latest); return () => this.listeners.delete(listener); }
  performance() {
    if (this.connectionState.kind !== 'connected' || !this.endpoint) throw new Error('Hardware audio is unavailable. Enable audio and wait for ready.');
    return this.endpoint;
  }
  private updateEndpoint(songChanged = false) {
    const audio = this.latest.audio;
    if (audio.kind !== 'ready') { this.endpoint?.invalidate(); this.endpoint = undefined; return; }
    if (!this.endpoint?.matches({ attempt: audio.attempt, hostEpoch: audio.performance.hostEpoch })) {
      this.endpoint?.invalidate();
      this.endpoint = new RemoteSession(this, { attempt: audio.attempt, hostEpoch: audio.performance.hostEpoch }, audio.performance, chartMetadata(this.latest.song.chart));
    } else this.endpoint.observe(audio.performance, songChanged ? chartMetadata(this.latest.song.chart) : undefined);
  }
  private observe(view: DeskView) {
    if (view.serverEpoch !== this.latest.serverEpoch) throw new Error('Desk server restarted. Reconnect to the desk.');
    if (BigInt(view.revision) < BigInt(this.latest.revision)) return;
    const songChanged = view.song.id !== this.latest.song.id;
    this.latest = view; this.updateEndpoint(songChanged);
    for (const listener of this.listeners) listener(view);
  }
  private disconnect(error: unknown) {
    this.connectionState = { kind: 'disconnected', error: error instanceof Error ? error.message : String(error) };
    this.endpoint?.invalidate(); this.endpoint = undefined; this.abort.abort();
    if (!this.disposed) for (const listener of this.listeners) listener(this.latest);
  }
  async listen() {
    try {
      const response = await fetch('/api/events', { headers: { Authorization: `Bearer ${this.token}`, 'X-Session-Id': this.sessionId }, signal: this.abort.signal, cache: 'no-store' });
      if (!response.ok || !response.body) throw new Error(`Remote events failed (${response.status})`);
      this.connectionState = { kind: 'connected' };
      this.observe(this.latest);
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let pending = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) throw new Error('Remote connection closed. Reconnect to the desk.');
        pending = (pending + value).replace(/\r\n/g, '\n');
        if (pending.length > 8 * 1024 * 1024) throw new Error('Remote event frame is too large.');
        let end: number;
        while ((end = pending.indexOf('\n\n')) >= 0) {
          const frame = pending.slice(0, end); pending = pending.slice(end + 2);
          const data = frame.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
          if (!data) continue;
          const publication = decodeDeskPublication(JSON.parse(data));
          if (publication.type === 'gap') throw new Error('Remote events were lost. Reconnect to the desk.');
          if (publication.type === 'desk') this.observe(publication.view);
          else if (publication.type === 'event') {
            if (this.latest.audio.kind === 'ready' && publication.attempt === this.latest.audio.attempt) this.endpoint?.event(publication.event);
          } else {
            if (publication.serverEpoch !== this.latest.serverEpoch) throw new Error('Desk server restarted. Reconnect to the desk.');
            const audio = this.latest.audio;
            if (audio.kind === 'ready' && audio.attempt === publication.attempt && audio.performance.hostEpoch === publication.performance.hostEpoch)
              this.observe({ ...this.latest, revision: publication.revision, audio: { ...audio, performance: publication.performance } });
          }
        }
      }
    } catch (error) { if (!this.disposed) this.disconnect(error); }
  }
  private async post(route: string, body: object) {
    if (this.connectionState.kind !== 'connected' || this.disposed) throw new Error('Remote desk is disconnected. Reconnect to the desk.');
    const response = await fetch(route, { method: 'POST', headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: this.sessionId, sequence: ++this.sequence, ...body }) });
    if (!response.ok) throw new Error(`Remote request failed (${response.status}); outcome unknown.`);
    return readJson(response);
  }
  private async setAudio(goal: 'on' | 'off') {
    const decision = decodeAudioDecision(await this.post('/api/audio', { goal }));
    this.observe(decision.view);
    if (decision.outcome === 'rejected') throw new Error(decision.error);
    return this.latest;
  }
  enableAudio() { return this.setAudio('on'); }
  terminateAudio() { return this.setAudio('off'); }
  async songs() {
    const response = await fetch('/api/songs', { headers: { Authorization: `Bearer ${this.token}` }, cache: 'no-store' });
    if (!response.ok) throw new Error(`Installed song list unavailable (${response.status})`);
    return decodeSongChoices(await readJson(response)).songs;
  }
  async previewSong(songId: string, signal?: AbortSignal) {
    const response = await fetch(`/api/songs/${encodeURIComponent(songId)}`, {
      headers: { Authorization: `Bearer ${this.token}` },
      cache: 'no-store',
      signal: signal ? AbortSignal.any([signal, this.abort.signal]) : this.abort.signal,
    });
    if (!response.ok) throw new Error(`Song preview unavailable (${response.status})`);
    return decodeSongPreview(await readJson(response));
  }
  private async crtCameraRequest(signal: AbortSignal, cut?: { cameraId: CrtCameraId }) {
    if (this.connectionState.kind !== 'connected') throw new Error('Connect to the hardware desk first.');
    const headers = new Headers({ Authorization: `Bearer ${this.token}` });
    if (cut) headers.set('Content-Type', 'application/json');
    const response = await fetch('/api/crt-cameras', {
      method: cut ? 'POST' : 'GET', headers, cache: 'no-store', mode: 'same-origin', redirect: 'error',
      signal: AbortSignal.any([signal, this.abort.signal]),
      body: cut ? JSON.stringify(cut) : undefined,
    });
    if (!response.ok) throw new Error(`CRT camera request failed (${response.status}).`);
    return decodeCrtCameraSnapshot(await readJson(response));
  }
  cameraSnapshot(signal: AbortSignal) { return this.crtCameraRequest(signal); }
  async cutCamera(cameraId: CrtCameraId, signal: AbortSignal) {
    const snapshot = await this.crtCameraRequest(signal, { cameraId });
    if (snapshot.kind !== 'ready' || snapshot.selectedId !== cameraId) throw new Error('CRT camera cut unconfirmed.');
    return snapshot;
  }
  async controlBirdDog(cameraId: CrtCameraId, action: BirdDogAction, signal: AbortSignal) {
    return this.birdDogRequest('/api/crt-cameras/ptz', { cameraId, action }, signal,
      'BirdDog action was not confirmed. Check framing before trying again.');
  }

  renameBirdDogPreset(command: BirdDogRename, signal: AbortSignal) {
    return this.birdDogRequest('/api/crt-cameras/ptz/preset-name', command, signal, 'Preset name was not confirmed.');
  }

  private async birdDogRequest(path: string, command: BirdDogRename | { cameraId: CrtCameraId; action: BirdDogAction },
    signal: AbortSignal, fallback: string) {
    if (this.connectionState.kind !== 'connected') throw new Error('Connect to the hardware desk first.');
    const response = await fetch(path, {
      method: 'POST', cache: 'no-store', mode: 'same-origin', redirect: 'error',
      headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(command),
      signal: AbortSignal.any([signal, this.abort.signal]),
    });
    if (response.status === 204) return;
    const failure = await readJson(response).then(decodeBirdDogFailure).catch(() => undefined);
    throw new Error(failure?.error ?? fallback);
  }
  async openCameraPreview(cameraId: CrtCameraId, offer: string, signal: AbortSignal) {
    if (this.connectionState.kind !== 'connected') throw new Error('Connect to the hardware desk first.');
    const path = `/api/crt-cameras/preview/${cameraId}`;
    const headers = { Authorization: `Bearer ${this.token}` };
    const response = await fetch(path, {
      method: 'POST', cache: 'no-store', mode: 'same-origin', redirect: 'error',
      headers: { ...headers, 'Content-Type': 'application/sdp' }, body: offer,
      signal: AbortSignal.any([signal, this.abort.signal]),
    });
    if (response.status !== 201) throw new Error(`Camera preview unavailable (${response.status}).`);
    const location = response.headers.get('Location');
    const prefix = path + '/';
    if (!location?.startsWith(prefix) || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(location.slice(prefix.length))) {
      throw new Error('Camera preview session location is invalid.');
    }
    const close = () => {
      void fetch(location, {
        method: 'DELETE', cache: 'no-store', mode: 'same-origin', redirect: 'error', headers,
        keepalive: true, signal: AbortSignal.timeout(5000),
      }).catch(() => {});
    };
    try {
      if (response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/sdp') {
        throw new Error('Camera preview answer is invalid.');
      }
      return { answer: await response.text(), close };
    } catch (error) {
      close();
      throw error;
    }
  }
  async waitForStandby(signal: AbortSignal) {
    if (this.latest.audio.kind !== 'stopping') return;
    const wait = AbortSignal.any([signal, this.abort.signal, AbortSignal.timeout(8000)]);
    wait.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      function cleanUp() {
        unsubscribe();
        wait.removeEventListener('abort', onAbort);
      }
      function onAbort() {
        cleanUp();
        reject(signal.aborted ? signal.reason : new Error('Check that the hardware Desk is connected and has reached Standby.'));
      }
      const unsubscribe = this.subscribe(({ audio }) => {
        if (audio.kind === 'stopping') return;
        cleanUp();
        if (audio.kind === 'off') resolve();
        else reject(new Error('The hardware Desk did not reach Standby.'));
      });
      wait.addEventListener('abort', onAbort, { once: true });
    });
  }
  async selectSong(songId: string) {
    const decision = decodeAudioDecision(await this.post('/api/song', { songId, expectedRevision: this.latest.revision }));
    this.observe(decision.view);
    if (decision.outcome === 'rejected') throw new Error(decision.error);
    return decision.view;
  }
  async publishChart(musicXml: string, expectedRevision: string) {
    const decision = decodeAudioDecision(await this.post('/api/chart', { musicXml, expectedRevision }));
    this.observe(decision.view);
    if (decision.outcome === 'rejected') throw new Error(decision.error);
    return decision.view;
  }
  async configureButtonBindings(input: InputBindings, expectedRevision: string) {
    const decision = decodeAudioDecision(await this.post('/api/button-bindings', { expectedRevision, bindings: decodeInputBindings(input) }));
    this.observe(decision.view);
    if (decision.outcome === 'rejected') throw new Error(decision.error);
    return { bindings: decodeInputBindings(decision.view.song.compiled?.inputBindings ?? []), revision: decision.view.revision };
  }
  async inputIntentStatus(intentId: string) {
    const response = await fetch('/api/input-intent-status', { method: 'POST', headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ inputOwnerToken: this.inputOwnerToken, intentId }), cache: 'no-store' });
    if (!response.ok) throw new Error('Input cleanup readback unavailable. Reconnect remains blocked.');
    return decodeInputIntentStatus(await readJson(response));
  }
  demoState() { return this.endpoint?.demoState(); }
  auditionProfile() { return this.endpoint?.auditionProfile(); }
  private async demoRequest(method: 'GET' | 'HEAD') {
    if (this.connectionState.kind !== 'connected') throw new Error('Connect to the hardware desk first.');
    return fetch('/api/demo-recording', { method, headers: { Authorization: `Bearer ${this.token}` },
      cache: 'no-store', signal: this.abort.signal });
  }
  async hasDemo() {
    const response = await this.demoRequest('HEAD');
    return response.ok;
  }
  async downloadDemo() {
    const response = await this.demoRequest('GET');
    if (!response.ok) throw new Error('No completed hardware demo is available.');
    const bytes = Number(response.headers.get('content-length'));
    if (!Number.isSafeInteger(bytes) || bytes <= 44 || bytes > MAX_DEMO_BYTES)
      throw new Error('Invalid hardware demo download size.');
    return response.blob();
  }
  private archiveRequest(path: string, method: 'GET' | 'POST' = 'GET') {
    if (this.connectionState.kind !== 'connected') throw new Error('Connect to the hardware desk first.');
    return fetch('/api/recording-archive' + path, { method, headers: { Authorization: 'Bearer ' + this.token },
      cache: 'no-store', signal: this.abort.signal });
  }
  async pendingRecordings(after?: string) {
    const response = await this.archiveRequest(after ? '?after=' + encodeURIComponent(after) : '');
    if (response.status === 404) return null;
    if (!response.ok) throw new Error('Recording archive is unavailable.');
    return decodeRecordingArchive(await readJson(response));
  }
  async readRecording(recording: ArchivedRecording) {
    const response = await this.archiveRequest('/' + recording.id);
    if (!response.ok || Number(response.headers.get('content-length')) !== recording.bytes) {
      await response.body?.cancel();
      throw new Error('Could not read the completed WAV.');
    }
    const wav = await response.blob();
    if (wav.size !== recording.bytes) throw new Error('The completed WAV was truncated.');
    return wav;
  }
  async acknowledgeRecording(recording: ArchivedRecording) {
    const response = await this.archiveRequest('/' + recording.id, 'POST');
    if (!response.ok) throw new Error('Could not confirm the saved recording.');
  }
  async takeAudio(endpoint: RemoteSession, target: NativeTarget, request: import('../../lib/performance/take-audio.js').TakeAudioRequest) {
    if (this.endpoint !== endpoint || this.connectionState.kind !== 'connected') throw new Error('Hardware audio session is stale');
    const response = await fetch('/api/take-audio', { method: 'POST', headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ target, ...request }), cache: 'no-store', signal: this.abort.signal });
    if (!response.ok) throw new Error('Sample unavailable or practice changed. Stop practice and retry.');
    if (Number(response.headers.get('content-length')) > 32780) throw new Error('Sample response is too large');
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (this.endpoint !== endpoint) throw new Error('Hardware audio session changed');
    return bytes;
  }
  async command(endpoint: RemoteSession, target: NativeTarget, command: string, args: object) {
    if (this.endpoint !== endpoint) throw new Error('Hardware audio session is stale.');
    let result: NativeOutcome | InputAttachOutcome;
    try {
      const response = await this.post('/api/command', { target, command, args });
      result = command === 'inputAttach' ? decodeInputAttachOutcome(response) : decodeNativeOutcome(response);
      endpoint.observeInputOutcome(command, args, result);
    }
    catch (error) { this.disconnect(error); throw new Error('Remote command outcome unknown. Input recovery is blocked. On the host, use ./show-tools session audio off to end the old engine.', { cause: error }); }
    if (result.outcome !== 'applied') {
      if (result.outcome === 'unknown') this.disconnect(new Error(result.error || 'Native input disposition unknown'));
      throw new Error(result.error || `Remote command ${result.outcome}`);
    }
    if (this.endpoint !== endpoint || result.hostEpoch !== target.hostEpoch) { endpoint.invalidate(); throw new Error('Hardware audio session is stale.'); }
    endpoint.observe(result);
    return endpoint.snapshot();
  }
  async dispose() { this.disposed = true; this.connectionState = { kind: 'disconnected', error: 'Detached from desk' }; this.abort.abort(); this.endpoint?.invalidate(); this.listeners.clear(); }
}

export class RemoteSession {
  get inputScope() { return JSON.stringify([this.target.attempt, this.target.hostEpoch]); }
  private readonly listeners = new Set<(state: PracticeState) => void>();
  private readonly tunerListeners = new Set<(state: TunerState) => void>();
  readonly tuner: TunerPort;
  private readonly eventListeners = new Set<(event: PracticeEvent) => void>();
  readonly outputStream = undefined;
  readonly monitoringRelationship = 'unknown' as const;
  readonly requiresInputRetirementProof = true;
  private readonly inputAttempts = new Map<InputAttachArgs['kind'], { intentId: string; args: InputAttachArgs; status: InputIntentStatus }>();
  private pendingStart?: { before: string; result: Promise<PracticeState> };
  private valid = true;
  private latest: NativePerformance;
  constructor(private readonly desk: RemoteDesk, private readonly target: NativeTarget, performance: NativePerformance, private chart: ChartMetadata) {
    this.latest = performance;
    this.tuner = {
      beginRequiredBank: async capture => { await this.command('beginRequiredTuning', capture); return this.tuner.snapshot(); },
      snapshot: () => { if (!this.valid) throw new Error('Hardware audio session is stale.'); return this.latest.tuner; },
      subscribe: listener => { if (!this.valid) throw new Error('Hardware audio session is stale.'); this.tunerListeners.add(listener); listener(this.latest.tuner); return () => { this.tunerListeners.delete(listener); }; },
      command: async command => { await this.command('tuner', command); if (!this.valid) throw new Error('Hardware audio session is stale.'); return this.latest.tuner; },
    };
  }
  takeAudioToken() { if (!this.valid) throw new Error('Hardware audio session is stale'); return this.latest.state.runId; }
  takeAudio(request: import('../../lib/performance/take-audio.js').TakeAudioRequest) { return this.desk.takeAudio(this, this.target, request); }
  matches(target: NativeTarget) { return this.valid && target.attempt === this.target.attempt && target.hostEpoch === this.target.hostEpoch; }
  invalidate() { this.valid = false; this.listeners.clear(); this.eventListeners.clear(); this.tunerListeners.clear(); }
  observe(performance: NativePerformance, chart?: ChartMetadata) {
    if (!this.valid || performance.hostEpoch !== this.target.hostEpoch) return;
    if (chart) this.chart = chart;
    if (BigInt(performance.revision) <= BigInt(this.latest.revision)) return;
    this.latest = performance; for (const listener of this.listeners) listener(this.snapshot());
    for (const listener of this.tunerListeners) listener(performance.tuner);
  }
  event(event: PracticeEvent) {
    const linked = { ...event, state: { ...event.state, chart: this.chart } };
    for (const listener of this.eventListeners) listener(linked);
  }
  get microphone() { return this.latest.state.microphone; }
  snapshot() { return { ...this.latest.state, chart: this.chart }; }
  subscribe(listener: (state: PracticeState) => void) { this.listeners.add(listener); listener(this.snapshot()); return () => this.listeners.delete(listener); }
  onEvent(listener: (event: PracticeEvent) => void) { this.eventListeners.add(listener); return () => this.eventListeners.delete(listener); }
  private command(command: string, args: object = {}) {
    if (!this.valid) return Promise.reject(new Error('Hardware audio session is stale.'));
    return this.desk.command(this, this.target, command, args);
  }
  async start(options: StartOptions = {}, expectedRunId = this.latest.state.runId) {
    const result = this.command('start', { ...options, expectedRunId, ...(this.demoState() === undefined ? {} : { recordDemo: true }) });
    const pending = { before: expectedRunId, result };
    this.pendingStart = pending;
    try { return await result; }
    finally { if (this.pendingStart === pending) this.pendingStart = undefined; }
  }
  async stop() {
    const pending = this.pendingStart;
    let expectedRunId = this.latest.state.runId;
    if (pending) {
      await pending.result;
      // A guarded Start advances its accepted run exactly once. Readback may already describe another desk's run.
      const prefix = this.target.hostEpoch + ':';
      const run = pending.before.slice(prefix.length);
      if (!pending.before.startsWith(prefix) || !/^(0|[1-9][0-9]{0,19})$/.test(run)) throw new Error('Hardware Start run is unknown.');
      expectedRunId = prefix + (BigInt(run) + 1n);
    }
    return this.command('stop', { expectedRunId });
  }
  demoState() { return this.latest.demo; }
  auditionProfile() { return this.latest.audition; }
  auditionTambourine(velocity: number, slot?: number) { return this.command('auditionTambourine', { velocity, slot }); }
  audition(profile: number | null) { return this.command('audition', { profile }); }
  recordDemo(recording: boolean) { return this.command('recordDemo', { recording }); }
  control(control: Control, options: { commandId?: string; expectedRunId?: string } | string = {}) {
    const { commandId, expectedRunId } = typeof options === 'string' ? { commandId: options, expectedRunId: undefined } : options;
    return this.command('control', { control, commandId, expectedRunId });
  }
  private receiptMatches(receipt: InputLeaseReceipt, args: InputAttachArgs) {
    return receipt.target.attempt === this.target.attempt && receipt.target.hostEpoch === this.target.hostEpoch
      && receipt.kind === args.kind && receipt.bindingGeneration === args.bindingGeneration;
  }
  observeInputOutcome(command: string, args: object, result: NativeOutcome | InputAttachOutcome) {
    if (command !== 'inputAttach' && command !== 'inputRevoke') return;
    const attempt = [...this.inputAttempts.values()].find(value => 'kind' in args && value.args.kind === args.kind);
    if (!attempt) return;
    const kind = attempt.args.kind;
    if (command === 'inputAttach') {
      if (result.outcome === 'applied') {
        const routing = result.state.inputRouting;
        if (!('receipt' in result) || !this.receiptMatches(result.receipt, attempt.args)
          || result.hostEpoch !== this.target.hostEpoch || result.revision !== result.receipt.admissionRevision
          || routing?.bindingGeneration !== attempt.args.bindingGeneration
          || !routing.producers.some(value => value.producer === result.receipt.producer && value.session === result.receipt.session && value.kind === kind)) {
          attempt.status = { kind: 'unknown' };
          throw new Error('Native input admission receipt is inconsistent');
        }
        attempt.status = { kind: 'admitted', receipt: result.receipt };
      }
      else if (result.outcome === 'rejected') attempt.status = { kind: 'retired', proof: {
        kind: 'rejected-before-admission', target: this.target, kindOfProducer: kind, bindingGeneration: attempt.args.bindingGeneration } };
      else attempt.status = { kind: 'unknown' };
    } else if (result.outcome === 'applied' && attempt.status.kind === 'admitted') {
      const receipt = attempt.status.receipt;
      if (result.hostEpoch === this.target.hostEpoch && BigInt(result.revision) > BigInt(receipt.admissionRevision)
        && result.state.inputRouting && !result.state.inputRouting.producers.some(value => value.producer === receipt.producer && value.session === receipt.session))
        attempt.status = { kind: 'retired', proof: { kind: 'exact-revoke-applied', receipt, revocationRevision: result.revision } };
    }
  }
  async inputAttach(args: InputAttachArgs) {
    if (this.inputAttempts.has(args.kind)) throw new Error('Prior input cleanup is unconfirmed. Reconnect remains blocked.');
    const attempt: { intentId: string; args: InputAttachArgs; status: InputIntentStatus } = { intentId: crypto.randomUUID(), args, status: { kind: 'pending' } };
    this.inputAttempts.set(args.kind, attempt);
    try { return await this.command('inputAttach', { ...args, intentId: attempt.intentId }); }
    catch (error) { if (attempt.status.kind === 'pending') attempt.status = { kind: 'unknown' }; throw error; }
  }
  inputEvent(args: InputEventArgs) { return this.command('inputEvent', args); }
  async inputRevoke(args: InputRevokeArgs) {
    const attempt = this.inputAttempts.get(args.kind);
    if (!attempt) return this.command('inputRevoke', args);
    let cleanupError: unknown;
    if (this.valid && attempt.status.kind === 'admitted') {
      try { await this.command('inputRevoke', args); } catch (error) { cleanupError = error; }
    }
    if (attempt.status.kind !== 'retired') {
      const status = await this.desk.inputIntentStatus(attempt.intentId);
      if (status.kind === 'admitted' && this.receiptMatches(status.receipt, attempt.args)
        && (attempt.status.kind !== 'admitted' || status.receipt.producer === attempt.status.receipt.producer && status.receipt.session === attempt.status.receipt.session
          && status.receipt.admissionRevision === attempt.status.receipt.admissionRevision)) attempt.status = status;
      if (status.kind === 'retired') {
        const proof = status.proof;
        let matches: boolean;
        switch (proof.kind) {
          case 'rejected-before-admission':
            matches = attempt.status.kind !== 'admitted' && proof.target.attempt === this.target.attempt && proof.target.hostEpoch === this.target.hostEpoch
              && proof.kindOfProducer === args.kind && proof.bindingGeneration === attempt.args.bindingGeneration;
            break;
          case 'old-engine-ended':
            matches = proof.target.attempt === this.target.attempt && proof.target.hostEpoch === this.target.hostEpoch
              && proof.serverEpoch === this.desk.snapshot().serverEpoch && proof.kindOfProducer === args.kind && proof.bindingGeneration === attempt.args.bindingGeneration;
            break;
          case 'binding-generation-retired':
            matches = proof.target.attempt === this.target.attempt && proof.target.hostEpoch === this.target.hostEpoch
              && proof.serverEpoch === this.desk.snapshot().serverEpoch && proof.kindOfProducer === args.kind && proof.bindingGeneration === attempt.args.bindingGeneration
              && proof.currentBindingGeneration > proof.bindingGeneration
              && (attempt.status.kind !== 'admitted' || BigInt(proof.replacementRevision) > BigInt(attempt.status.receipt.admissionRevision));
            break;
          case 'exact-revoke-applied':
            matches = this.receiptMatches(proof.receipt, attempt.args) && BigInt(proof.revocationRevision) > BigInt(proof.receipt.admissionRevision)
              && (attempt.status.kind !== 'admitted' || proof.receipt.producer === attempt.status.receipt.producer && proof.receipt.session === attempt.status.receipt.session && proof.receipt.admissionRevision === attempt.status.receipt.admissionRevision);
            break;
        }
        if (matches) attempt.status = status;
      }
    }
    if (attempt.status.kind !== 'retired') throw cleanupError ?? new Error('Hardware audio session is stale or input cleanup is unconfirmed. Reconnect remains blocked. On the host, use ./show-tools session audio off to end the old engine.');
    this.inputAttempts.delete(args.kind);
    return this.snapshot();
  }
  selectChannel(channelId: ChannelId) { return this.command('selectChannel', { channelId }); }
  setChannel(channelId: ChannelId, settings: ChannelSettings) { return this.command('setChannel', { channelId, settings }); }
  setClick(enabled: boolean) { return this.command('setClick', { enabled }); }
  configureVoiceEffects(_configurations: readonly VoiceEffectConfiguration[]): Promise<PracticeState> { throw new Error('Select a voice profile to edit.'); }
  configureVoiceProfile(profile: number, effects: readonly LiveEffectDefinition[]) {
    const voices = this.latest.state.voiceEffects;
    if (!voices || voices.length !== VOICE_PROFILE_COUNT || voices.some(voice => !voice.prepared)) throw new Error('Host effect profiles are not ready. Refresh to reconnect.');
    const selected = voices.find(voice => voice.profile === profile);
    if (!selected) throw new Error('Voice profile is unavailable.');
    return this.command('configureVoiceProfile', { profile, effects, expectedRevision: selected.revision });
  }
  async disableMicrophone(_generation?: number) {}
  async enableMicrophone(): Promise<number> { throw new Error('Microphone belongs to the remote host'); }
  setMonitoringRelationship() { throw new Error('Monitoring belongs to the remote host'); }
  async dispose() { this.invalidate(); }
}
