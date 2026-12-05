import type { BirdDogAction } from '../../lib/remote-performance/birddog-schema.js';
import type { CrtCamera } from '../../lib/remote-performance/crt-camera-schema.js';
import { mountBirdDogGestures, type BirdDogNudge } from './birddog-gestures.js';

type Preset = NonNullable<CrtCamera['ptz']>['presets'][number];
type GestureAction = Extract<BirdDogAction, { kind: 'aim' | 'zoom' }>;
const limit = (value: number, maximum: number) => Math.max(-maximum, Math.min(value, maximum));

export function mountBirdDogPanel(options: {
  video: HTMLVideoElement;
  signal: AbortSignal;
  control: (action: BirdDogAction) => Promise<void>;
}) {
  const { video, signal, control } = options;
  const controls = document.createElement('div');
  controls.className = 'birddog-controls';

  const presetRow = document.createElement('div');
  presetRow.className = 'birddog-presets';
  presetRow.setAttribute('role', 'group');
  presetRow.setAttribute('aria-label', 'Recall framing preset');

  const confirmation = document.createElement('div');
  confirmation.className = 'birddog-confirmation';
  const confirmLabel = document.createElement('span');
  const select = document.createElement('select');
  select.setAttribute('aria-label', 'Preset to overwrite');
  confirmation.append(select, confirmLabel);
  const confirm = button(confirmation, 'Overwrite preset', () => {
    if (!choosingDestination || !preset() || !canMove()) return;
    save.focus();
    void run({ kind: 'save', preset: select.value });
  });
  button(confirmation, 'Cancel', () => {
    choosingDestination = false;
    render();
    save.focus();
  });

  const trim = document.createElement('details');
  trim.className = 'birddog-trim';
  const summary = document.createElement('summary');
  summary.textContent = 'Trim controls';
  const nudges = document.createElement('div');
  nudges.className = 'birddog-nudges';
  trim.append(summary, nudges);
  const directions: readonly { label: string; text: string; delta: BirdDogNudge }[] = [
    { label: 'Pan left', text: '←', delta: { pan: -1, tilt: 0, zoom: 0 } },
    { label: 'Tilt up', text: '↑', delta: { pan: 0, tilt: 1, zoom: 0 } },
    { label: 'Tilt down', text: '↓', delta: { pan: 0, tilt: -1, zoom: 0 } },
    { label: 'Pan right', text: '→', delta: { pan: 1, tilt: 0, zoom: 0 } },
    { label: 'Zoom out', text: '−', delta: { pan: 0, tilt: 0, zoom: -1 } },
    { label: 'Zoom in', text: '+', delta: { pan: 0, tilt: 0, zoom: 1 } },
  ];
  const nudgeButtons = directions.map(({ label, text, delta }) => {
    const element = button(nudges, text, () => move(delta));
    element.setAttribute('aria-label', label);
    return element;
  });
  const status = document.createElement('p');
  status.className = 'birddog-status';
  status.setAttribute('role', 'status');
  const saveRow = document.createElement('div');
  saveRow.className = 'birddog-save';
  const dirty = document.createElement('span');
  dirty.className = 'birddog-dirty';
  dirty.textContent = 'Unsaved framing';
  const save = button(saveRow, 'Save…', () => {
    if (!canMove() || !adjusted || choosingDestination) return;
    select.value = '';
    choosingDestination = true;
    render();
    select.focus();
  });
  saveRow.append(dirty);
  controls.append(presetRow, trim, saveRow, confirmation, status);

  let presets: readonly Preset[] = [];
  let recallButtons: HTMLButtonElement[] = [];
  let adjusted = false;
  let choosingDestination = false;
  let pending: BirdDogAction['kind'] | undefined;
  let result = '';
  let failed = false;
  let available = false;
  let playing = false;
  const queuedGestures: GestureAction[] = [];

  function button(parent: HTMLElement, label: string, click: () => void) {
    const element = document.createElement('button');
    element.type = 'button';
    element.textContent = label;
    element.addEventListener('click', click, { signal });
    parent.append(element);
    return element;
  }

  function preset() {
    return presets.find(option => option.id === select.value);
  }

  function canAim() {
    return !signal.aborted && !document.hidden && available && playing
      && !video.paused && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA;
  }

  function canMove() {
    return canAim() && !pending;
  }

  function move(delta: BirdDogNudge) {
    void run({ kind: 'nudge', ...delta });
  }

  function frame(action: GestureAction) {
    if (!canAim()) return;
    if (!pending) { void run(action); return; }
    const last = queuedGestures.at(-1);
    if (action.kind === 'aim' && last?.kind === 'aim') {
      queuedGestures[queuedGestures.length - 1] = {
        kind: 'aim', across: limit(last.across + action.across, 1), down: limit(last.down + action.down, 1),
      };
    } else if (action.kind === 'zoom' && last?.kind === 'zoom') {
      queuedGestures[queuedGestures.length - 1] = { kind: 'zoom', steps: limit(last.steps + action.steps, 8) };
    } else if (queuedGestures.length < 2) queuedGestures.push(action);
    const latest = queuedGestures.at(-1);
    if (latest?.kind === 'aim' && !latest.across && !latest.down || latest?.kind === 'zoom' && !latest.steps)
      queuedGestures.pop();
  }

  async function run(action: BirdDogAction) {
    if (!canMove()) return;
    pending = action.kind;
    choosingDestination = false;
    result = '';
    failed = false;
    render();
    try {
      await control(action);
      if (signal.aborted) return;
      adjusted = action.kind !== 'recall' && action.kind !== 'save';
      const label = (action.kind === 'recall' || action.kind === 'save') &&
        presets.find(option => option.id === action.preset)?.label;
      if (label) result = action.kind === 'save' ? `Saved ${label}.` : `Recalled ${label}.`;
    } catch (error) {
      if (signal.aborted) return;
      failed = true;
      queuedGestures.length = 0;
      result = action.kind === 'save' ? 'Preset save unconfirmed.'
        : action.kind === 'recall' ? 'Preset recall unconfirmed.' : 'Camera adjustment unconfirmed.';
      if (error instanceof Error && error.message) result += ` ${error.message}`;
    } finally {
      pending = undefined;
      if (!canAim()) queuedGestures.length = 0;
      const next = queuedGestures.shift();
      if (next) void run(next);
      else if (!signal.aborted) render();
    }
  }

  function render() {
    const enabled = canMove();
    const selected = preset();
    if (!enabled) choosingDestination = false;
    confirmation.hidden = !choosingDestination;
    confirmLabel.hidden = !selected;
    confirmLabel.textContent = selected ? `Replace the framing saved in ${selected.label}?` : '';
    save.setAttribute('aria-expanded', String(choosingDestination));
    save.setAttribute('aria-disabled', String(!enabled || !adjusted || choosingDestination));
    confirm.setAttribute('aria-disabled', String(!enabled || !selected));
    for (const element of recallButtons) element.setAttribute('aria-disabled', String(!enabled));
    for (const element of nudgeButtons) element.setAttribute('aria-disabled', String(!enabled));
    dirty.hidden = !adjusted;
    status.classList.toggle('birddog-status-error', failed);
    const message = pending === 'save' ? 'Saving preset…'
      : pending === 'recall' ? 'Recalling preset…'
      : pending ? 'Adjusting framing…'
      : failed ? result
      : !playing ? 'Waiting for camera preview.'
        : !available ? 'Camera controls unavailable.'
        : result || 'Drag to aim. Scroll or pinch to zoom.';
    if (status.textContent !== message) status.textContent = message;
  }

  select.addEventListener('change', render, { signal });
  document.addEventListener('visibilitychange', render, { signal });
  mountBirdDogGestures(video, { enabled: canAim, move: frame, signal });

  return {
    controls,
    update(configured: readonly Preset[], connected: boolean) {
      available = connected;
      if (configured.length !== presets.length || configured.some((option, index) =>
        option.id !== presets[index].id || option.label !== presets[index].label)) {
        presets = configured;
        const previous = select.value;
        const placeholder = new Option('Choose preset', '');
        select.replaceChildren(placeholder, ...presets.map(option => new Option(option.label, option.id)));
        select.value = presets.some(option => option.id === previous) ? previous : '';
        presetRow.replaceChildren();
        recallButtons = presets.map(option => {
          const element = button(presetRow, option.label, () => void run({ kind: 'recall', preset: option.id }));
          element.setAttribute('aria-label', `Recall ${option.label}`);
          return element;
        });
      }
      render();
    },
    setPlaying(value: boolean) {
      playing = value;
      render();
    },
  };
}
