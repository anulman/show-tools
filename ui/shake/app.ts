import type { DeskView } from '../../lib/remote-performance/session-schema.js';
import { createHardwareAuth } from '../practice/hardware-auth.js';
import { RemoteDesk } from '../practice/remote-session.js';
import { createShakeMotion, shakeInstrument, type ShakeMotionStatus } from './shake-motion.js';

const songTitle = document.getElementById('shake-song');
const instrumentName = document.getElementById('shake-instrument');
const statusText = document.getElementById('shake-status');
const action = document.getElementById('shake-action');
if (!songTitle || !instrumentName || !statusText || !(action instanceof HTMLButtonElement)) throw new Error('Phone shake page is incomplete.');

const recalibrate = document.querySelector<HTMLButtonElement>('#shake-recalibrate');
const copy = document.querySelector<HTMLButtonElement>('#shake-copy-log');
const copyStatus = document.getElementById('shake-copy-status');
const logOutput = document.querySelector<HTMLTextAreaElement>('#shake-log');
if (!recalibrate || !copy || !copyStatus || !logOutput) throw new Error('Phone shake diagnostics are incomplete.');

const auth = createHardwareAuth({ endpoint: new URL('/api/session', location.href).href });
const elements = { songTitle, instrumentName, statusText, action, copy, recalibrate };
let desk: RemoteDesk | undefined;
let view: DeskView | undefined;
let instrument: ReturnType<typeof shakeInstrument>;
let connection: AbortController | undefined;
let connectionError: string | undefined;
let motionStatus: ShakeMotionStatus = { kind: 'paused', resume: false };
const motion = createShakeMotion({ changed(status) { motionStatus = status; render(); } });

function showStatus(message: string, label: string, disabled = false) {
  if (elements.statusText.textContent !== message) elements.statusText.textContent = message;
  if (elements.action.textContent !== label) elements.action.textContent = label;
  elements.action.disabled = disabled;
}

function render() {
  elements.copy.disabled = !motion.hasLog();
  elements.recalibrate.disabled = desk?.connection.kind !== 'connected' || !instrument
    || view?.audio.kind !== 'ready' || motionStatus.kind === 'enabling';
  const title = view?.song.chart.title ?? '';
  const name = instrument?.name ?? '';
  if (elements.songTitle.textContent !== title) elements.songTitle.textContent = title;
  if (elements.instrumentName.textContent !== name) elements.instrumentName.textContent = name;
  if (desk?.connection.kind !== 'connected') {
    if (desk?.connection.kind === 'disconnected') return showStatus('Connection lost. Reconnect to the Performance Desk.', 'Reconnect');
    if (connection || desk?.connection.kind === 'connecting') return showStatus('Connecting to the Performance Desk…', 'Connecting…', true);
    return showStatus(connectionError ?? 'Connect to the Performance Desk.', 'Connect to Desk');
  }
  if (!instrument) return showStatus('This song has no phone shake part.', 'Shake unavailable', true);
  const audio = view?.audio;
  if (audio?.kind !== 'ready') {
    if (audio?.kind === 'starting') return showStatus('Waiting for hardware audio…', 'Shake unavailable', true);
    return showStatus('Enable hardware audio on the Performance Desk.', 'Shake unavailable', true);
  }
  if (motionStatus.kind === 'enabling') return showStatus(motionStatus.message, 'Enabling shake…', true);
  if (motionStatus.kind === 'enabled') {
    const { phase, preflightStage } = audio.performance.state;
    const ready = preflightStage ? 'Waiting for the song to start.'
      : phase === 'playing' ? 'Play when your part comes in.'
      : phase === 'count-in' ? 'Count-in. Get ready to play.' : 'Waiting for the song to start.';
    return showStatus(motionStatus.message ?? ready, 'Shake enabled', true);
  }
  showStatus(motionStatus.message ?? 'Allow motion access to play.', motionStatus.resume ? 'Resume shake' : 'Enable shake');
}

function observe(currentDesk: RemoteDesk, next: DeskView) {
  if (currentDesk !== desk) return;
  if (next.song !== view?.song) instrument = shakeInstrument(next.song);
  view = next;
  if (currentDesk.connection.kind === 'connected' && instrument && next.audio.kind === 'ready') {
    const session = currentDesk.performance();
    const { phase, runId, preflightStage, bar, beat } = next.audio.performance.state;
    motion.observe({
      scope: session.inputScope,
      instrument,
      runId: !preflightStage && (phase === 'playing' || phase === 'count-in') ? runId : undefined,
      position: { bar, beat, playing: phase === 'playing' },
      send: (slot, ids) => session.control({ id: 'external', slot }, ids),
    });
  } else motion.observe(undefined);
  render();
}

async function connect(allowPrompt: boolean) {
  if (connection || desk?.connection.kind === 'connecting' || (!allowPrompt && !auth.hasKey())) return;
  const attempt = new AbortController();
  connection = attempt;
  connectionError = undefined;
  void desk?.dispose();
  desk = undefined;
  view = undefined;
  instrument = undefined;
  motion.observe(undefined);
  render();
  try {
    const attached = await auth.connect(key => RemoteDesk.connect(key, attempt.signal), reason => allowPrompt
      ? window.prompt(reason === 'rejected' ? 'Saved key was rejected. Enter the hardware session key.' : 'Enter the hardware session key.')
      : null);
    if (attempt.signal.aborted) {
      void attached.dispose();
      return;
    }
    desk = attached;
    attached.subscribe(next => observe(attached, next));
    void attached.listen();
  } catch (error) {
    if (!attempt.signal.aborted) connectionError = error instanceof Error ? error.message : 'Could not connect to the Performance Desk.';
  } finally {
    if (connection === attempt) connection = undefined;
    render();
  }
}

elements.action.addEventListener('click', () => {
  if (desk?.connection.kind === 'connected') void motion.enable();
  else void connect(true);
});
recalibrate.addEventListener('click', () => { void motion.enable(true); });
copy.addEventListener('click', async () => {
  const text = motion.logText();
  if (!text) return;
  logOutput.hidden = true;
  try {
    await navigator.clipboard.writeText(text);
    copyStatus.textContent = 'Copied.';
  } catch {
    logOutput.value = text;
    logOutput.hidden = false;
    logOutput.focus();
    logOutput.select();
    logOutput.setSelectionRange(0, text.length);
    copyStatus.textContent = 'Log selected. Use your phone’s Copy command.';
  }
});
// Safari can dispatch native pinch gestures even with a fixed viewport.
for (const gesture of ['gesturestart', 'gesturechange']) {
  document.addEventListener(gesture, event => event.preventDefault(), { passive: false });
}
document.addEventListener('wheel', event => {
  if (event.ctrlKey) event.preventDefault();
}, { passive: false });
document.addEventListener('visibilitychange', () => { if (document.hidden) motion.suspend(); });
window.addEventListener('pagehide', () => {
  motion.suspend();
  connection?.abort();
  connection = undefined;
  void desk?.dispose();
  desk = undefined;
  motion.observe(undefined);
});
window.addEventListener('pageshow', event => { if (event.persisted) { render(); void connect(false); } });
render();
void connect(false);
