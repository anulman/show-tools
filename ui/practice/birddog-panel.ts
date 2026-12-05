import type { BirdDogAction, BirdDogRename } from '../../lib/remote-performance/birddog-schema.js';
import type { CrtCamera } from '../../lib/remote-performance/crt-camera-schema.js';
import { mountBirdDogGestures } from './birddog-gestures.js';

type Preset = NonNullable<CrtCamera['ptz']>['presets'][number];
type GestureAction = Extract<BirdDogAction, { kind: 'aim' | 'zoom' }>;
type PanelAction = GestureAction | Extract<BirdDogAction, { kind: 'recall' | 'save' }>;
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
  presetRow.setAttribute('aria-label', 'Framing presets');

  const save = button(presetRow, '', event => {
    if (!canMove() || !presets.length) return;
    choosingDestination = !choosingDestination;
    render();
    if (choosingDestination && event.detail === 0) rows.get(presets[0].id)?.button.focus();
  });
  save.className = 'birddog-save-framing';
  const saveLabel = document.createElement('span');
  saveLabel.textContent = 'Save framing…';
  const cancelLabel = document.createElement('span');
  cancelLabel.textContent = 'Cancel';
  save.append(saveLabel, cancelLabel);

  const nameStatus = document.createElement('p');
  nameStatus.className = 'birddog-status';
  nameStatus.setAttribute('role', 'status');
  nameStatus.hidden = true;

  const status = document.createElement('p');
  status.className = 'birddog-status';
  status.setAttribute('role', 'status');
  status.hidden = true;
  controls.append(presetRow, nameStatus, status);

  let presets: readonly Preset[] = [];
  const rows = new Map<string, { button: HTMLButtonElement; editor: HTMLSpanElement }>();
  let editing: { id: string; expected: string } | undefined;
  let naming = false;
  let choosingDestination = false;
  let pending: PanelAction['kind'] | undefined;
  let result = '';
  let failed = false;
  let available = false;
  let playing = false;
  const queuedGestures: GestureAction[] = [];

  function button(parent: HTMLElement, label: string, click: (event: MouseEvent) => void) {
    const element = document.createElement('button');
    element.type = 'button';
    element.textContent = label;
    element.addEventListener('click', click, { signal });
    parent.append(element);
    return element;
  }

  function canAim() {
    return !signal.aborted && !document.hidden && available && playing
      && !video.paused && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA;
  }

  function canMove() {
    return canAim() && !pending;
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

  async function run(action: PanelAction) {
    if (!canMove()) return;
    pending = action.kind;
    choosingDestination = false;
    result = '';
    failed = false;
    render();
    try {
      await control(action);
      if (signal.aborted) return;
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
    if (!enabled || !presets.length) choosingDestination = false;
    save.toggleAttribute('data-choosing', choosingDestination);
    save.setAttribute('aria-disabled', String(!enabled || !presets.length));
    for (const { button } of rows.values()) {
      button.setAttribute('aria-disabled', String(!enabled));
      button.setAttribute('aria-label', `${choosingDestination ? 'Save to' : 'Recall'} ${button.textContent}`);
      button.title = choosingDestination ? '' : 'Right-click or press F2 to rename';
    }
    status.classList.toggle('birddog-status-error', failed && !choosingDestination);
    const message = pending === 'save' ? 'Saving preset…'
      : pending === 'recall' ? 'Recalling preset…'
      : choosingDestination ? 'Select a preset to save.'
      : failed ? result
      : !playing ? 'Waiting for camera preview.'
      : !available ? 'Camera controls unavailable.'
      : result;
    if (status.textContent !== message) status.textContent = message;
    status.hidden = message.length === 0;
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
    for (const [id, row] of rows) {
      if (presets.some(option => option.id === id)) continue;
      if (editing?.id === id) editing = undefined;
      row.button.remove();
      row.editor.remove();
      rows.delete(id);
    }
    for (const { id, label } of presets) {
      const row = rows.get(id) ?? addPreset(id);
      row.button.textContent = label;
    }
  }

  function addPreset(id: string) {
    const presetButton = button(presetRow, '', event => {
      if (event.detail > 1) return;
      void run({ kind: choosingDestination ? 'save' : 'recall', preset: id });
    });
    save.before(presetButton);
    presetButton.setAttribute('aria-keyshortcuts', 'F2');
    const editor = document.createElement('span');
    editor.className = 'birddog-name-editor';
    editor.setAttribute('role', 'textbox');
    editor.setAttribute('aria-label', 'Preset name');
    editor.setAttribute('tabindex', '-1');
    editor.hidden = true;
    presetButton.after(editor);
    const row = { button: presetButton, editor };
    rows.set(id, row);

    function startEditing() {
      const option = presets.find(preset => preset.id === id);
      if (!option || choosingDestination || editing || naming || signal.aborted) return;
      editing = { id, expected: option.label };
      reportName('');
      editor.contentEditable = 'plaintext-only';
      editor.textContent = option.label;
      presetButton.hidden = true;
      editor.hidden = false;
      editor.focus();
      window.getSelection()?.selectAllChildren(editor);
    }

    presetButton.addEventListener('contextmenu', event => {
      event.preventDefault();
      startEditing();
    }, { signal });
    presetButton.addEventListener('keydown', event => {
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
      presetButton.focus();
    }, { signal });
    editor.addEventListener('blur', async () => {
      const draft = editing;
      const label = editor.innerText.trim();
      editing = undefined;
      editor.contentEditable = 'false';
      editor.hidden = true;
      presetButton.hidden = false;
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

  presetRow.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !choosingDestination) return;
    event.preventDefault();
    event.stopPropagation();
    choosingDestination = false;
    render();
    save.focus();
  }, { signal });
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
