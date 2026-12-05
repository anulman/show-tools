import type { BirdDogAction, BirdDogRename } from '../../lib/remote-performance/birddog-schema.js';
import type { CrtCamera } from '../../lib/remote-performance/crt-camera-schema.js';
import { mountBirdDogGestures, type BirdDogNudge } from './birddog-gestures.js';

type Preset = NonNullable<CrtCamera['ptz']>['presets'][number];
type GestureAction = Extract<BirdDogAction, { kind: 'aim' | 'zoom' }>;
const limit = (value: number, maximum: number) => Math.max(-maximum, Math.min(value, maximum));

export function mountBirdDogPanel(options: {
  video: HTMLVideoElement;
  signal: AbortSignal;
  control: (action: BirdDogAction) => Promise<void>;
  rename: (command: Omit<BirdDogRename, 'cameraId'>) => Promise<void>;
}) {
  const { video, signal, control, rename } = options;
  const controls = document.createElement('div');
  controls.className = 'birddog-controls';

  const presetRow = document.createElement('div');
  presetRow.className = 'birddog-presets';
  presetRow.setAttribute('role', 'group');
  presetRow.setAttribute('aria-label', 'Recall framing preset');

  const nameStatus = document.createElement('p');
  nameStatus.className = 'birddog-status';
  nameStatus.setAttribute('role', 'status');
  nameStatus.hidden = true;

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
  controls.append(presetRow, nameStatus, trim, saveRow, confirmation, status);

  let presets: readonly Preset[] = [];
  const rows = new Map<string, { recall: HTMLButtonElement; editor: HTMLSpanElement }>();
  let editing: { id: string; expected: string } | undefined;
  let naming = false;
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
    for (const { recall } of rows.values()) recall.setAttribute('aria-disabled', String(!enabled));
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

  function reportName(message: string, error = false) {
    nameStatus.textContent = message;
    nameStatus.hidden = message.length === 0;
    nameStatus.classList.toggle('birddog-status-error', error);
  }

  function setPresets(configured: readonly Preset[]) {
    if (configured.length === presets.length && configured.every((option, index) =>
      option.id === presets[index].id && option.label === presets[index].label)) return;
    presets = configured;
    const previous = select.value;
    select.replaceChildren(new Option('Choose preset', ''), ...presets.map(option => new Option(option.label, option.id)));
    select.value = presets.some(option => option.id === previous) ? previous : '';
    for (const [id, row] of rows) {
      if (presets.some(option => option.id === id)) continue;
      if (editing?.id === id) editing = undefined;
      row.recall.remove();
      row.editor.remove();
      rows.delete(id);
    }
    for (const { id, label } of presets) {
      const row = rows.get(id) ?? addPreset(id);
      row.recall.textContent = label;
      row.recall.setAttribute('aria-label', `Recall ${label}`);
    }
  }

  function addPreset(id: string) {
    const recall = button(presetRow, '', () => void run({ kind: 'recall', preset: id }));
    recall.title = 'Right-click or press F2 to rename';
    recall.setAttribute('aria-keyshortcuts', 'F2');
    const editor = document.createElement('span');
    editor.className = 'birddog-name-editor';
    editor.setAttribute('role', 'textbox');
    editor.setAttribute('aria-label', 'Preset name');
    editor.setAttribute('tabindex', '-1');
    editor.hidden = true;
    recall.after(editor);
    const row = { recall, editor };
    rows.set(id, row);

    function startEditing() {
      const option = presets.find(preset => preset.id === id);
      if (!option || editing || naming || signal.aborted) return;
      editing = { id, expected: option.label };
      reportName('');
      editor.contentEditable = 'plaintext-only';
      editor.textContent = option.label;
      recall.hidden = true;
      editor.hidden = false;
      editor.focus();
      window.getSelection()?.selectAllChildren(editor);
    }

    recall.addEventListener('contextmenu', event => {
      event.preventDefault();
      startEditing();
    }, { signal });
    recall.addEventListener('keydown', event => {
      if (event.key !== 'F2') return;
      event.preventDefault();
      startEditing();
    }, { signal });
    editor.addEventListener('keydown', event => {
      if (event.isComposing || (event.key !== 'Enter' && event.key !== 'Escape')) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.key === 'Escape') editing = undefined;
      editor.blur();
      recall.focus();
    }, { signal });
    editor.addEventListener('blur', async () => {
      const draft = editing;
      const label = editor.innerText.trim();
      editing = undefined;
      editor.contentEditable = 'false';
      editor.hidden = true;
      recall.hidden = false;
      if (draft?.id !== id || draft.expected === label || signal.aborted) return;
      if (!label || label.length > 64 || /[\x00-\x1f\x7f]/.test(label)) {
        reportName('Use a single-line preset name of 1–64 characters.', true);
        return;
      }
      naming = true;
      reportName('Saving preset name…');
      try {
        await rename({ presetId: id, expected: draft.expected, label });
        if (signal.aborted) return;
        setPresets(presets.map(option => option.id === id ? { id, label } : option));
        render();
        reportName(`Renamed preset to ${label}.`);
      } catch (error) {
        if (!signal.aborted) reportName(error instanceof Error ? error.message : 'Preset name was not confirmed.', true);
      } finally {
        naming = false;
      }
    }, { signal });
    return row;
  }

  select.addEventListener('change', render, { signal });
  document.addEventListener('visibilitychange', render, { signal });
  mountBirdDogGestures(video, { enabled: canAim, move: frame, signal });

  return {
    controls,
    update(configured: readonly Preset[], connected: boolean) {
      available = connected;
      setPresets(configured);
      render();
    },
    setPlaying(value: boolean) {
      playing = value;
      render();
    },
  };
}
