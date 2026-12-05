import type { BirdDogAction } from '../../lib/remote-performance/birddog-schema.js';

export type BirdDogNudge = { pan: -1 | 0 | 1; tilt: -1 | 0 | 1; zoom: -1 | 0 | 1 };
type GestureAction = Extract<BirdDogAction, { kind: 'aim' | 'zoom' }>;
type Point = { x: number; y: number };
type Gesture =
  | { kind: 'drag'; start: Point }
  | { kind: 'pinch'; separation: number; scale: number };

const ZOOM_PER_STEP = 1.18;
const WHEEL_PAUSE_MS = 65;
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(value, max));

export function mountBirdDogGestures(video: HTMLVideoElement, options: {
  enabled: () => boolean;
  move: (action: GestureAction) => void;
  signal: AbortSignal;
}): void {
  const { enabled, move, signal } = options;
  const document = video.ownerDocument;
  const parent = video.parentElement;
  if (!parent) throw new Error('BirdDog video requires a preview frame');
  const frame = parent;
  const surface = document.createElement('span');
  surface.className = 'birddog-gesture-surface';
  surface.setAttribute('aria-hidden', 'true');
  frame.append(surface);

  let picture = { left: 0, top: 0, width: 0, height: 0 };
  let gesture: Gesture | undefined;
  const pointers = new Map<number, Point>();
  let suppressPointerClick = false;
  let wheelSteps = 0;
  let wheelTimer: ReturnType<typeof setTimeout> | undefined;

  function sizeSurface() {
    const { clientWidth: width, clientHeight: height } = frame;
    const scale = video.videoWidth && video.videoHeight
      ? Math.min(width / video.videoWidth, height / video.videoHeight) : 0;
    const pictureWidth = video.videoWidth * scale;
    const pictureHeight = video.videoHeight * scale;
    picture = { left: (width - pictureWidth) / 2, top: (height - pictureHeight) / 2,
      width: pictureWidth, height: pictureHeight };
    Object.assign(surface.style, {
      left: picture.left + 'px', top: picture.top + 'px',
      width: picture.width + 'px', height: picture.height + 'px',
    });
  }

  function within(point: Point) {
    const { left, top, right, bottom } = surface.getBoundingClientRect();
    return picture.width > 0 && picture.height > 0
      && point.x >= left && point.x <= right && point.y >= top && point.y <= bottom;
  }

  function draw(dx = 0, dy = 0, scale = 1) {
    const aiming = Boolean(dx || dy || scale !== 1);
    surface.classList.toggle('birddog-aiming', aiming);
    video.style.transform = aiming ? `translate(${dx}px, ${dy}px) scale(${scale})` : '';
  }

  function distance() {
    const [first, second] = pointers.values();
    return first && second ? Math.hypot(first.x - second.x, first.y - second.y) : 0;
  }

  function clearWheel() {
    clearTimeout(wheelTimer);
    wheelTimer = undefined;
    wheelSteps = 0;
  }

  function cancel() {
    gesture = undefined;
    pointers.clear();
    clearWheel();
    draw();
  }

  function abortGesture() {
    if (gesture) suppressPointerClick = true;
    cancel();
  }

  const observe = new ResizeObserver(sizeSurface);
  observe.observe(frame);
  for (const event of ['loadedmetadata', 'resize', 'emptied']) {
    video.addEventListener(event, sizeSurface, { signal });
  }
  signal.addEventListener('abort', () => { observe.disconnect(); cancel(); surface.remove(); }, { once: true });
  sizeSurface();

  const point = (event: PointerEvent): Point => ({ x: event.clientX, y: event.clientY });

  document.addEventListener('pointerdown', event => {
    if (event.pointerType === 'touch' && pointers.size && event.target !== surface) abortGesture();
  }, { capture: true, signal });

  surface.addEventListener('pointerdown', event => {
    if (pointers.size === 0) suppressPointerClick = false;
    if (event.button !== 0 || !enabled() || !within(point(event))) return;
    clearWheel();
    pointers.set(event.pointerId, point(event));
    surface.setPointerCapture(event.pointerId);
    if (pointers.size === 1) gesture = { kind: 'drag', start: point(event) };
    else if (event.pointerType === 'touch' && pointers.size === 2) {
      suppressPointerClick = true;
      gesture = { kind: 'pinch', separation: Math.max(1, distance()), scale: 1 };
      draw();
    } else {
      suppressPointerClick = true;
      cancel();
    }
  }, { signal });

  surface.addEventListener('pointermove', event => {
    if (!gesture || !pointers.has(event.pointerId)) return;
    const current = point(event);
    if (!enabled() || !within(current)) {
      suppressPointerClick = true;
      cancel();
      return;
    }
    pointers.set(event.pointerId, current);
    if (gesture.kind === 'pinch') {
      gesture.scale = distance() / gesture.separation;
      draw(0, 0, clamp(gesture.scale, .6, 2.2));
      return;
    }
    const dx = current.x - gesture.start.x;
    const dy = current.y - gesture.start.y;
    if (Math.hypot(dx, dy) < (event.pointerType === 'touch' ? 7 : 4) && !suppressPointerClick) return;
    suppressPointerClick = true;
    draw(dx, dy);
  }, { signal });

  surface.addEventListener('pointerup', event => {
    if (!gesture || !pointers.has(event.pointerId)) return;
    const current = point(event);
    const finished = gesture;
    const apply = suppressPointerClick && enabled() && within(current);
    pointers.set(event.pointerId, current);
    const zoomScale = finished.kind === 'pinch' ? distance() / finished.separation : 1;
    cancel();
    if (!apply) return;
    if (finished.kind === 'pinch') {
      const steps = clamp(Math.log(zoomScale) / Math.log(ZOOM_PER_STEP), -8, 8);
      if (Math.abs(steps) >= .12) move({ kind: 'zoom', steps });
      return;
    }
    const across = clamp((current.x - finished.start.x) / picture.width, -1, 1);
    const down = clamp((current.y - finished.start.y) / picture.height, -1, 1);
    if (across || down) move({ kind: 'aim', across, down });
  }, { signal });

  surface.addEventListener('lostpointercapture', event => {
    if (pointers.has(event.pointerId)) {
      suppressPointerClick = true;
      cancel();
    }
  }, { signal });

  frame.addEventListener('click', event => {
    if (event.detail > 0 && suppressPointerClick) {
      event.preventDefault();
      event.stopPropagation();
      suppressPointerClick = false;
    }
  }, { capture: true, signal });

  surface.addEventListener('wheel', event => {
    if (!within({ x: event.clientX, y: event.clientY })) return;
    event.preventDefault();
    event.stopPropagation();
    if (!enabled() || gesture || !event.deltaY) return;
    const pixels = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? picture.height : 1);
    wheelSteps = clamp(wheelSteps - pixels / (event.ctrlKey ? 26 : 90), -8, 8);
    draw(0, 0, clamp(ZOOM_PER_STEP ** wheelSteps, .6, 2.2));
    clearTimeout(wheelTimer);
    wheelTimer = setTimeout(() => {
      const steps = wheelSteps;
      clearWheel();
      draw();
      if (enabled() && Math.abs(steps) >= .05) move({ kind: 'zoom', steps });
    }, WHEEL_PAUSE_MS);
  }, { passive: false, signal });

  for (const event of ['gesturestart', 'gesturechange', 'gestureend']) {
    surface.addEventListener(event, gestureEvent => gestureEvent.preventDefault(), { passive: false, signal });
  }
  surface.addEventListener('pointercancel', abortGesture, { signal });
  surface.addEventListener('pointerleave', () => { if (!gesture) cancel(); }, { signal });
  document.addEventListener('visibilitychange', abortGesture, { signal });
  document.defaultView?.addEventListener('blur', abortGesture, { signal });
}
