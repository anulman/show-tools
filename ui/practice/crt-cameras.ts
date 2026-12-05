import type { CrtCamera, CrtCameraSnapshot } from '../../lib/remote-performance/crt-camera-schema.js';
import type { BirdDogAction } from '../../lib/remote-performance/birddog-schema.js';
import type { RemoteDesk } from './remote-session.js';
import { mountBirdDogPanel } from './birddog-panel.js';
import { mountCameraPreview } from './crt-camera-preview.js';

type CameraDesk = Pick<RemoteDesk, 'cameraSnapshot' | 'cutCamera' | 'openCameraPreview' | 'controlBirdDog'>;
type Connection = { desk: CameraDesk; lifetime: AbortController };
type CameraPad = {
  camera: CrtCamera;
  element: HTMLElement;
  take: HTMLButtonElement;
  live: HTMLElement;
  framing?: ReturnType<typeof mountBirdDogPanel>;
};
const hasPreview = (camera: CrtCamera) => 'previewEnabled' in camera && camera.previewEnabled === true;
type CameraView = CrtCameraSnapshot | { kind: 'unavailable'; cameras: readonly CrtCamera[] };
const POLL_INTERVAL_MS = 1500;
const CAMERA_SHORTCUTS = ['1', '2', '3'];

export function mountCrtCameras(elements: {
  panel: HTMLElement;
  pads: HTMLElement;
  status: HTMLElement;
  header: HTMLElement;
}, lifetime: AbortSignal) {
  const { panel, pads, status, header } = elements;
  const desktopParent = panel.parentNode;
  const desktopNext = panel.nextSibling;
  const restorePanel = () => desktopParent?.insertBefore(panel, desktopNext);
  const phone = matchMedia('(max-width: 700px)');
  const placePanel = () => phone.matches ? header.after(panel) : restorePanel();
  phone.addEventListener('change', placePanel, { signal: lifetime });
  placePanel();

  let connection: Connection | undefined;
  let view: CameraView = { kind: 'disabled' };
  let poll: AbortController | undefined;
  let nextPoll: ReturnType<typeof setTimeout> | undefined;
  let pendingCut: CrtCamera | undefined;
  let failedCut: CrtCamera | undefined;
  let pendingFraming = false;
  let previewLifetime = new AbortController();
  let buttons: CameraPad[] = [];

  function render() {
    panel.hidden = lifetime.aborted || view.kind === 'disabled';
    const cameras = view.kind === 'disabled' ? [] : view.cameras;
    if (cameras.length !== buttons.length || cameras.some((camera, index) =>
      camera.id !== buttons[index].camera.id || camera.label !== buttons[index].camera.label
      || hasPreview(camera) !== hasPreview(buttons[index].camera)
      || Boolean(camera.ptz) !== Boolean(buttons[index].camera.ptz))) {
      previewLifetime.abort();
      previewLifetime = new AbortController();
      const current = connection;
      buttons = cameras.map((camera, index): CameraPad => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'crt-camera-pad';
        const heading = document.createElement('span');
        heading.className = 'crt-camera-pad-label';
        const shortcut = CAMERA_SHORTCUTS[index];
        if (shortcut) {
          const key = document.createElement('kbd');
          key.className = 'crt-camera-key';
          key.textContent = shortcut;
          key.setAttribute('aria-hidden', 'true');
          button.setAttribute('aria-keyshortcuts', shortcut);
          heading.append(key);
        }
        const label = document.createElement('span');
        label.textContent = camera.ptz ? `Take ${camera.label}` : camera.label;
        const live = document.createElement('span');
        live.className = 'crt-camera-live';
        live.textContent = 'LIVE';
        live.setAttribute('aria-hidden', 'true');
        heading.append(label, live);
        button.append(heading);
        button.addEventListener('click', () => void cut(camera), { signal: previewLifetime.signal });
        if (current && hasPreview(camera)) {
          const signal = AbortSignal.any([current.lifetime.signal, previewLifetime.signal]);
          if (camera.ptz) {
            let framing: ReturnType<typeof mountBirdDogPanel> | undefined;
            const preview = mountCameraPreview(current.desk, camera.id, signal, playing => framing?.setPlaying(playing));
            framing = mountBirdDogPanel({
              video: preview.video,
              signal,
              control: action => controlFraming(current, camera, action, signal),
            });
            const card = document.createElement('div');
            card.className = 'birddog-camera';
            card.append(preview.frame, button, framing.controls);
            return { camera, element: card, take: button, live, framing };
          }
          const preview = mountCameraPreview(current.desk, camera.id, signal);
          button.append(preview.frame);
          button.classList.add('crt-camera-pad-preview');
          button.setAttribute('aria-describedby', preview.description);
        }
        return { camera, element: button, take: button, live };
      });
      pads.replaceChildren(...buttons.map(({ element }) => element));
    }
    const selectedId = connection && view.kind === 'ready' ? view.selectedId : null;
    const canCut = connection && view.kind === 'ready' && !pendingCut && !pendingFraming;
    for (const [index, { take, live, framing }] of buttons.entries()) {
      const camera = cameras[index];
      const selected = selectedId === camera.id;
      take.setAttribute('aria-pressed', String(selected));
      take.setAttribute('aria-disabled', String(!canCut));
      live.hidden = !selected;
      if (framing && camera.ptz) {
        const offAir = connection && view.kind === 'ready' && !selected && camera.ptz.offAir;
        framing.update(camera.ptz.presets, pendingCut ? 'cutting' : offAir ? 'off-air' : 'unconfirmed');
      }
    }

    const selectedCamera = cameras.find(camera => camera.id === selectedId);
    const cameraStatus = panel.hidden ? ''
      : !connection ? 'Hardware desk disconnected.'
      : view.kind === 'offline' ? 'Configured OBS cameras unavailable.'
      : view.kind === 'unavailable' ? 'Cameras unavailable.'
      : selectedCamera ? `${selectedCamera.label} is live.`
      : 'No confirmed CRT camera.';
    const message = pendingCut ? `Cutting to ${pendingCut.label}…`
      : failedCut ? `Cut to ${failedCut.label} unconfirmed. ${cameraStatus}`
      : cameraStatus;
    const recording = view.kind === 'ready'
      ? view.recording === true ? ' · OBS recording' : view.recording === false ? ' · OBS not recording' : ' · OBS recording unconfirmed'
      : '';
    if (status.textContent !== message + recording) status.textContent = message + recording;
  }

  function cancelPoll() {
    clearTimeout(nextPoll);
    poll?.abort();
    poll = undefined;
  }

  async function refresh(current: Connection) {
    const request = new AbortController();
    poll = request;
    try {
      const snapshot = await current.desk.cameraSnapshot(request.signal);
      if (poll === request) {
        view = snapshot;
        if (snapshot.kind === 'ready' && snapshot.selectedId === failedCut?.id) failedCut = undefined;
      }
    } catch {
      if (poll === request) view = { kind: 'unavailable', cameras: view.kind === 'disabled' ? [] : view.cameras };
    } finally {
      if (poll === request) {
        poll = undefined;
        render();
        if (view.kind !== 'disabled') nextPoll = setTimeout(() => void refresh(current), POLL_INTERVAL_MS);
      }
    }
  }

  async function cut(camera: CrtCamera) {
    const current = connection;
    if (!current || view.kind !== 'ready' || pendingCut || pendingFraming) return;
    const cameras = view.cameras;
    cancelPoll();
    pendingCut = camera;
    failedCut = undefined;
    render();
    try {
      const snapshot = await current.desk.cutCamera(camera.id, current.lifetime.signal);
      if (connection === current) view = snapshot;
    } catch {
      if (connection === current) {
        failedCut = camera;
        view = { kind: 'unavailable', cameras };
      }
    } finally {
      if (connection === current) {
        pendingCut = undefined;
        render();
        if (failedCut) void refresh(current);
        else nextPoll = setTimeout(() => void refresh(current), POLL_INTERVAL_MS);
      }
    }
  }

  async function controlFraming(current: Connection, camera: CrtCamera, action: BirdDogAction, signal: AbortSignal) {
    if (signal.aborted || connection !== current || view.kind !== 'ready' || pendingCut || pendingFraming
      || view.selectedId === camera.id || !view.cameras.find(candidate => candidate.id === camera.id)?.ptz?.offAir) {
      throw new Error('Camera framing is unavailable.');
    }
    cancelPoll();
    pendingFraming = true;
    render();
    try {
      await current.desk.controlBirdDog(camera.id, action, signal);
    } finally {
      if (connection === current) {
        await refresh(current);
        if (connection === current) {
          pendingFraming = false;
          render();
        }
      }
    }
  }

  function setDesk(desk: CameraDesk | undefined) {
    if (lifetime.aborted) desk = undefined;
    if (connection?.desk === desk) return;
    connection?.lifetime.abort();
    cancelPoll();
    pendingCut = undefined;
    failedCut = undefined;
    pendingFraming = false;
    connection = desk ? { desk, lifetime: new AbortController() } : undefined;
    if (connection) {
      view = { kind: 'disabled' };
      void refresh(connection);
    }
    render();
  }

  window.addEventListener('keydown', event => {
    if (!connection || view.kind !== 'ready' || pendingCut || pendingFraming || event.defaultPrevented
      || event.repeat || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const camera = view.cameras[CAMERA_SHORTCUTS.indexOf(event.key)];
    if (!camera || document.querySelector('dialog[open]')) return;
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest('input,select,textarea,[contenteditable]:not([contenteditable="false"]),[role="textbox"]')) return;
    event.preventDefault();
    void cut(camera);
  }, { signal: lifetime });

  lifetime.addEventListener('abort', () => {
    setDesk(undefined);
    panel.hidden = true;
    restorePanel();
  }, { once: true });
  return setDesk;
}
