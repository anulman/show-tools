export type BirdDogNudge = { pan: -1 | 0 | 1; tilt: -1 | 0 | 1; zoom: -1 | 0 | 1 };

type Point = Pick<PointerEvent, 'clientX' | 'clientY'>;
type Gesture =
  | { kind: 'drag'; pointerId: number; start: Point }
  | { kind: 'pinch'; startDistance: number };

const NUDGE_THRESHOLD_PX = 12;

function direction(distance: number): -1 | 0 | 1 {
  if (distance <= -NUDGE_THRESHOLD_PX) return -1;
  return distance >= NUDGE_THRESHOLD_PX ? 1 : 0;
}

function separation(first: Point, second: Point): number {
  return Math.hypot(first.clientX - second.clientX, first.clientY - second.clientY);
}

export function mountBirdDogGestures(video: HTMLVideoElement, options: {
  enabled: () => boolean;
  move: (delta: BirdDogNudge) => void;
  signal: AbortSignal;
}): void {
  const { enabled, move, signal } = options;
  const document = video.ownerDocument;
  const pictureTouches = new Set<number>();
  let gesture: Gesture | undefined;

  function cancel(): void {
    gesture = undefined;
    pictureTouches.clear();
  }

  function canMove(): boolean {
    return !document.hidden && enabled();
  }

  function onPicture({ clientX, clientY }: Point): boolean {
    if (!video.videoWidth || !video.videoHeight || document.elementFromPoint(clientX, clientY) !== video) {
      return false;
    }
    // The preview video fills its box with centered object-fit: contain.
    const { x, y, width, height } = video.getBoundingClientRect();
    const scale = Math.min(width / video.videoWidth, height / video.videoHeight);
    return Math.abs(clientX - x - width / 2) < video.videoWidth * scale / 2
      && Math.abs(clientY - y - height / 2) < video.videoHeight * scale / 2;
  }

  function pinchDistance(touches: readonly Touch[]): number | undefined {
    const [first, second] = touches;
    if (touches.length !== 2 || !first || !second || !canMove()) return;
    if (!pictureTouches.has(first.identifier) || !pictureTouches.has(second.identifier)) return;
    if (!onPicture(first) || !onPicture(second)) return;
    return separation(first, second);
  }

  video.addEventListener('pointerdown', event => {
    if (event.pointerType === 'touch' || !event.isPrimary || event.button !== 0 || gesture) return;
    if (!canMove() || !onPicture(event)) return;
    if (video.hasPointerCapture(event.pointerId)) video.releasePointerCapture(event.pointerId);
    gesture = {
      kind: 'drag',
      pointerId: event.pointerId,
      start: { clientX: event.clientX, clientY: event.clientY },
    };
  }, { signal });

  video.addEventListener('pointermove', event => {
    if (gesture?.kind !== 'drag' || gesture.pointerId !== event.pointerId) return;
    if ((event.buttons & 1) === 0 || !canMove() || !onPicture(event)) cancel();
  }, { signal });

  video.addEventListener('pointerup', event => {
    if (gesture?.kind !== 'drag' || gesture.pointerId !== event.pointerId || event.button !== 0) return;
    const { start } = gesture;
    cancel();
    if (!canMove() || !onPicture(event)) return;
    const pan = direction(event.clientX - start.clientX);
    const tilt = direction(start.clientY - event.clientY);
    if (pan || tilt) move({ pan, tilt, zoom: 0 });
  }, { signal });

  function cancelDrag(event: PointerEvent): void {
    if (gesture?.kind === 'drag' && gesture.pointerId === event.pointerId) cancel();
  }
  video.addEventListener('pointerleave', cancelDrag, { signal });
  video.addEventListener('pointercancel', cancelDrag, { signal });

  video.addEventListener('wheel', event => {
    if (!event.deltaY || !event.cancelable || !canMove() || !onPicture(event)) return;
    event.preventDefault();
    move({ pan: 0, tilt: 0, zoom: event.deltaY < 0 ? 1 : -1 });
  }, { passive: false, signal });

  document.addEventListener('touchstart', event => {
    if (event.target !== video) cancel();
  }, { capture: true, passive: true, signal });

  video.addEventListener('touchstart', event => {
    if (gesture || !canMove()) {
      cancel();
      return;
    }
    for (const touch of Array.from(event.changedTouches)) {
      if (onPicture(touch)) pictureTouches.add(touch.identifier);
    }
    const distance = pinchDistance(Array.from(event.touches));
    if (distance !== undefined && event.cancelable) {
      event.preventDefault();
      gesture = { kind: 'pinch', startDistance: distance };
    }
  }, { passive: false, signal });

  video.addEventListener('touchmove', event => {
    if (gesture?.kind !== 'pinch') return;
    if (!event.cancelable || pinchDistance(Array.from(event.touches)) === undefined) {
      cancel();
      return;
    }
    event.preventDefault();
  }, { passive: false, signal });

  video.addEventListener('touchend', event => {
    if (gesture?.kind !== 'pinch') {
      for (const touch of Array.from(event.changedTouches)) pictureTouches.delete(touch.identifier);
      return;
    }
    const distance = pinchDistance([...Array.from(event.touches), ...Array.from(event.changedTouches)]);
    const { startDistance } = gesture;
    cancel();
    if (distance === undefined) return;
    const zoom = direction(distance - startDistance);
    if (zoom) move({ pan: 0, tilt: 0, zoom });
  }, { signal });

  video.addEventListener('touchcancel', cancel, { signal });
  video.addEventListener('emptied', cancel, { signal });
  document.addEventListener('visibilitychange', cancel, { signal });
  document.defaultView?.addEventListener('blur', cancel, { signal });
}
