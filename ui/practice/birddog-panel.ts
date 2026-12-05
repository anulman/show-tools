import type { BirdDogAction, BirdDogRename } from '../../lib/remote-performance/birddog-schema.js';
import type { CrtCamera } from '../../lib/remote-performance/crt-camera-schema.js';
import { mountBirdDogGestures } from './birddog-gestures.js';

type Preset = NonNullable<CrtCamera['ptz']>['presets'][number];
type GestureAction = Extract<BirdDogAction, { kind: 'aim' | 'zoom' }>;
type PanelAction = GestureAction | Extract<BirdDogAction, { kind: 'recall' | 'save' }>;
type Feedback = { label: string; detail: string; error?: true };
const SUCCESS_FEEDBACK_MS = 1200;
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
    showResult();
    render();
    if (choosingDestination && event.detail === 0) rows.get(presets[0].id)?.button.focus();
  });
  save.className = 'birddog-save-framing';
  const saveLabel = document.createElement('span');
  saveLabel.textContent = 'Save framing…';
  const feedbackLabel = document.createElement('span');
  save.append(saveLabel, feedbackLabel);

  const status = document.createElement('span');
  status.className = 'birddog-announcement';
  status.setAttribute('role', 'status');
  controls.append(presetRow, status);

  let presets: readonly Preset[] = [];
  const rows = new Map<string, { button: HTMLButtonElement; editor: HTMLSpanElement }>();
  let editing: { id: string; expected: string } | undefined;
  let naming = false;
  let choosingDestination = false;
  let pending: PanelAction['kind'] | undefined;
  let result: Feedback | undefined;
  let resultTimer: ReturnType<typeof setTimeout> | undefined;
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
    showResult();
    render();
    try {
      await control(action);
      if (signal.aborted) return;
      const label = (action.kind === 'recall' || action.kind === 'save') &&
        presets.find(option => option.id === action.preset)?.label;
      if (label) {
        const verb = action.kind === 'save' ? 'Saved' : 'Recalled';
        showResult({ label: verb, detail: `${verb} ${label}.` });
      }
    } catch (error) {
      if (signal.aborted) return;
      queuedGestures.length = 0;
      const label = action.kind === 'save' ? 'Save failed'
        : action.kind === 'recall' ? 'Recall failed' : 'PTZ failed';
      const detail = error instanceof Error && error.message ? error.message : 'Camera action unconfirmed.';
      showResult({ label, detail, error: true });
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
    save.setAttribute('aria-disabled', String(!enabled || !presets.length));
    for (const { button } of rows.values()) {
      button.setAttribute('aria-disabled', String(!enabled));
      button.setAttribute('aria-label', `${choosingDestination ? 'Save to' : 'Recall'} ${button.textContent}`);
      button.title = choosingDestination ? '' : 'Right-click or press F2 to rename';
    }
    const feedback = choosingDestination ? { label: 'Cancel', detail: 'Select a preset to save.' }
      : pending === 'save' ? { label: 'Saving…', detail: 'Saving preset.' }
      : pending === 'recall' ? { label: 'Recalling…', detail: 'Recalling preset.' }
      : naming ? { label: 'Renaming…', detail: 'Saving preset name.' } : result;
    const detail = feedback?.detail ?? (!playing ? 'Waiting for camera preview.'
      : !available ? 'Camera controls unavailable.' : '');
    save.toggleAttribute('data-feedback', Boolean(feedback));
    save.classList.toggle('birddog-feedback-error', Boolean(result?.error && feedback === result));
    feedbackLabel.textContent = feedback?.label ?? '';
    save.title = detail;
    if (status.textContent !== detail) status.textContent = detail;
  }

  function showResult(feedback?: Feedback) {
    clearTimeout(resultTimer);
    result = feedback;
    if (feedback && !feedback.error) resultTimer = setTimeout(() => {
      result = undefined;
      render();
    }, SUCCESS_FEEDBACK_MS);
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
      showResult();
      render();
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
        showResult({ label: 'Rename failed', detail: 'Use a single-line preset name of 1–64 characters.', error: true });
        render();
        return;
      }
      naming = true;
      render();
      try {
        await rename({ presetId: id, expected: draft.expected, label });
        if (signal.aborted) return;
        setPresets(presets.map(option => option.id === id ? { id, label } : option));
        showResult({ label: 'Renamed', detail: `Renamed preset to ${label}.` });
      } catch (error) {
        if (!signal.aborted) showResult({ label: 'Rename failed',
          detail: error instanceof Error ? error.message : 'Preset name was not confirmed.', error: true });
      } finally {
        naming = false;
        if (!signal.aborted) render();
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
  signal.addEventListener('abort', () => clearTimeout(resultTimer), { once: true });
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
