import { Schema } from 'effect';
import type { StudioSnapshot } from '../../lib/remote-performance/crt-camera-schema.js';
import { mountCrtCameras } from '../practice/crt-cameras.js';
import { createHardwareAuth } from '../practice/hardware-auth.js';
import { RemoteDesk } from '../practice/remote-session.js';

const connectButton = document.querySelector<HTMLButtonElement>('#studio-connect');
const connectionStatus = document.getElementById('studio-connection-status');
const program = document.getElementById('studio-program');
const cameraPanel = document.getElementById('studio-cameras');
const cameraPads = document.getElementById('studio-camera-pads');
const cameraStatus = document.getElementById('studio-camera-status');
const cueSelect = document.querySelector<HTMLSelectElement>('#studio-cue');
const confirmation = document.getElementById('studio-confirmation');
const confirmationLabel = document.getElementById('studio-confirmation-label');
const cancel = document.querySelector<HTMLButtonElement>('#studio-cancel');
const confirm = document.querySelector<HTMLButtonElement>('#studio-confirm');
const cueStatus = document.getElementById('studio-cue-status');
if (!connectButton || !connectionStatus || !program || !cameraPanel || !cameraPads || !cameraStatus
  || !cueSelect || !confirmation || !confirmationLabel || !cancel || !confirm || !cueStatus) {
  throw new Error('Studio page is incomplete.');
}

const elements = { connectButton, connectionStatus, program, cueSelect, confirmation, confirmationLabel, cueStatus };

const cue = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,47}$/)).pipe(Schema.brand('StudioCueId')),
  label: Schema.NonEmptyString,
});
const cues = Schema.Array(cue).check(Schema.makeFilter(cues => new Set(cues.map(cue => cue.id)).size === cues.length));
const readSnapshot = Schema.decodeUnknownSync(Schema.Union([
  Schema.Struct({ kind: Schema.Literal('ready'), cues, programLabel: Schema.NullOr(Schema.NonEmptyString) }),
  Schema.Struct({ kind: Schema.Literal('offline'), cues, programLabel: Schema.Null }),
  Schema.Struct({ kind: Schema.Literal('disabled') }),
])) satisfies (input: unknown) => StudioSnapshot;
const readFailure = Schema.decodeUnknownOption(Schema.Struct({ error: Schema.NonEmptyString }));
type Cue = typeof cue.Type;
type Connection = { desk: RemoteDesk; key: string; lifetime: AbortController };

const auth = createHardwareAuth({ endpoint: new URL('/api/session', location.href).href });
const page = new AbortController();
const setCameraDesk = mountCrtCameras({ panel: cameraPanel, pads: cameraPads, status: cameraStatus }, page.signal, { requireLiveCamera: true });

let connection: Connection | undefined;
let attempt: AbortController | undefined;
let connectionMessage = '';
let snapshot: StudioSnapshot | undefined;
let programUnavailable = false;
let loadedCues: readonly Cue[] = [];
let pending: Cue | undefined;
let taking: Cue | undefined;
let cueMessage = '';
let poll: AbortController | undefined;
let nextPoll: ReturnType<typeof setTimeout> | undefined;

function status(element: HTMLElement, message: string) {
  if (element.textContent !== message) element.textContent = message;
  element.hidden = !message;
}

function render() {
  const { connectButton, connectionStatus, program, cueSelect, confirmation, confirmationLabel, cueStatus } = elements;
  const connected = connection?.desk.connection.kind === 'connected';
  const connecting = Boolean(attempt) || connection?.desk.connection.kind === 'connecting';
  connectButton.hidden = connected;
  connectButton.disabled = connecting;
  connectButton.textContent = connecting ? 'Connecting…' : connectionMessage ? 'Reconnect' : 'Connect to Desk';
  status(connectionStatus, connectionMessage);

  const programLabel = !connected ? connecting ? 'Connecting…' : 'Disconnected'
    : snapshot?.kind === 'ready' ? snapshot.programLabel ?? 'Unknown'
    : snapshot || programUnavailable ? 'Unavailable' : 'Checking…';
  if (program.textContent !== programLabel) program.textContent = programLabel;

  const cues = snapshot && snapshot.kind !== 'disabled' ? snapshot.cues : [];
  if (cues.length !== loadedCues.length || cues.some((cue, index) =>
    cue.id !== loadedCues[index].id || cue.label !== loadedCues[index].label)) {
    loadedCues = cues;
    cueSelect.replaceChildren(new Option('Choose a cue', ''), ...cues.map(cue => new Option(cue.label, cue.id)));
  }
  cueSelect.value = (pending ?? taking)?.id ?? '';
  cueSelect.disabled = !connected || snapshot?.kind !== 'ready' || !cues.length || Boolean(taking);
  confirmation.hidden = !pending;
  if (pending) confirmationLabel.textContent = `Take ${pending.label} to Program?`;
  status(cueStatus, taking ? `Taking ${taking.label}…` : cueMessage
    || (snapshot?.kind === 'offline' ? 'OBS unavailable.' : snapshot?.kind === 'disabled' ? 'Show cues unavailable.' : ''));
}

async function requestStudio(current: Connection, signal: AbortSignal, selection?: Cue): Promise<StudioSnapshot> {
  const headers = new Headers({ Authorization: `Bearer ${current.key}` });
  if (selection) headers.set('Content-Type', 'application/json');
  const response = await fetch('/api/crt-cameras/studio', {
    method: selection ? 'POST' : 'GET',
    headers,
    body: selection ? JSON.stringify({ cueId: selection.id }) : undefined,
    cache: 'no-store',
    mode: 'same-origin',
    redirect: 'error',
    signal: AbortSignal.any([current.lifetime.signal, signal, AbortSignal.timeout(selection ? 10000 : 5000)]),
  });
  if (!response.ok) {
    const failure = await response.json().then(readFailure).catch(() => undefined);
    if (failure?._tag === 'Some') throw new Error(failure.value.error);
    throw new Error(selection ? 'Cue take unconfirmed. Check Program.' : 'Could not read Program.');
  }
  return readSnapshot(await response.json());
}

function applySnapshot(next: StudioSnapshot) {
  const selection = pending;
  if (selection && (next.kind !== 'ready' || snapshot?.kind !== 'ready'
    || next.programLabel !== snapshot.programLabel
    || !next.cues.some(cue => cue.id === selection.id && cue.label === selection.label))) {
    pending = undefined;
  }
  snapshot = next;
  programUnavailable = false;
}

function stopPolling() {
  clearTimeout(nextPoll);
  poll?.abort();
  poll = undefined;
}

async function refresh(current: Connection) {
  if (current !== connection || current.desk.connection.kind !== 'connected' || taking || document.hidden) return;
  stopPolling();
  const request = new AbortController();
  poll = request;
  try {
    const next = await requestStudio(current, request.signal);
    if (poll === request) applySnapshot(next);
  } catch {
    if (poll === request) {
      pending = undefined;
      snapshot = undefined;
      programUnavailable = true;
    }
  } finally {
    if (poll === request) {
      poll = undefined;
      render();
      nextPoll = setTimeout(() => void refresh(current), 1500);
    }
  }
}

async function takeCue() {
  const current = connection;
  const selection = pending;
  if (current?.desk.connection.kind !== 'connected' || !selection || taking || document.hidden
    || snapshot?.kind !== 'ready' || elements.cueSelect.value !== selection.id
    || !snapshot.cues.some(cue => cue.id === selection.id && cue.label === selection.label)) return;
  pending = undefined;
  taking = selection;
  cueMessage = '';
  stopPolling();
  render();
  try {
    const next = await requestStudio(current, current.lifetime.signal, selection);
    if (connection === current && !current.lifetime.signal.aborted) {
      applySnapshot(next);
      if (next.kind !== 'ready') cueMessage = 'Cue take unconfirmed. Check Program.';
    }
  } catch (error) {
    if (connection === current && !current.lifetime.signal.aborted) {
      snapshot = undefined;
      programUnavailable = true;
      cueMessage = error instanceof Error && error.name === 'Error' ? error.message : 'Cue take unconfirmed. Check Program.';
    }
  } finally {
    if (connection === current && !current.lifetime.signal.aborted) {
      taking = undefined;
      render();
      void refresh(current);
    }
  }
}

function disconnect() {
  const current = connection;
  connection = undefined;
  stopPolling();
  current?.lifetime.abort();
  void current?.desk.dispose();
  setCameraDesk(undefined);
  pending = undefined;
  taking = undefined;
  snapshot = undefined;
  programUnavailable = false;
  cueMessage = '';
}

async function connect(allowPrompt: boolean) {
  if (attempt || connection || (!allowPrompt && !auth.hasKey())) return;
  const lifetime = new AbortController();
  attempt = lifetime;
  connectionMessage = '';
  render();
  try {
    const attached = await auth.connect(async key => ({ desk: await RemoteDesk.connect(key, lifetime.signal), key }), reason =>
      allowPrompt ? window.prompt(reason === 'rejected' ? 'Saved key was rejected. Enter the hardware session key.' : 'Enter the hardware session key.') : null);
    if (lifetime.signal.aborted) {
      void attached.desk.dispose();
      return;
    }
    const current = { ...attached, lifetime };
    connection = current;
    let camerasAttached = false;
    current.desk.subscribe(() => {
      if (connection !== current) return;
      const state = current.desk.connection;
      if (state.kind === 'connected' && !camerasAttached) {
        camerasAttached = true;
        const desk = current.desk;
        setCameraDesk({
          cameraSnapshot: desk.cameraSnapshot.bind(desk),
          openCameraPreview: desk.openCameraPreview.bind(desk),
          controlBirdDog: desk.controlBirdDog.bind(desk),
          renameBirdDogPreset: desk.renameBirdDogPreset.bind(desk),
          async cutCamera(cameraId, signal) {
            pending = undefined;
            cueMessage = '';
            render();
            try { return await desk.cutCamera(cameraId, signal); }
            finally { void refresh(current); }
          },
        });
        void refresh(current);
      } else if (state.kind === 'disconnected') {
        disconnect();
        connectionMessage = state.error;
      }
      render();
    });
    void current.desk.listen();
  } catch (error) {
    if (!lifetime.signal.aborted) connectionMessage = error instanceof Error ? error.message : 'Could not connect to Desk.';
  } finally {
    if (attempt === lifetime) attempt = undefined;
    render();
  }
}

cueSelect.addEventListener('change', () => {
  if (snapshot?.kind !== 'ready' || taking) return;
  pending = snapshot.cues.find(cue => cue.id === cueSelect.value);
  cueMessage = '';
  render();
});

function cancelCue() {
  pending = undefined;
  render();
  elements.cueSelect.blur();
}

cancel.addEventListener('click', cancelCue);
confirm.addEventListener('click', () => void takeCue());
connectButton.addEventListener('click', () => void connect(true));
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && pending) cancelCue();
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    pending = undefined;
    stopPolling();
    render();
  } else if (connection) void refresh(connection);
});
window.addEventListener('pagehide', event => {
  attempt?.abort();
  attempt = undefined;
  disconnect();
  if (!event.persisted) page.abort();
});
window.addEventListener('pageshow', event => {
  if (event.persisted) void connect(false);
});

render();
void connect(false);
