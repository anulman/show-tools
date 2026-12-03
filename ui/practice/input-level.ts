const floorDb = -60;
const peakHoldMs = 1000;
const nearClipPeak = 0.999;
const upperTargetDb = -6;
const flashDurationMs = 1200;
const flashIntervalMs = 2000;

function dbfs(peak: number): number {
  return Math.max(floorDb, Math.min(0, 20 * Math.log10(peak)));
}

function position(db: number): string {
  return `${(db - floorDb) / -floorDb * 100}%`;
}

export function mountInputLevel(root: HTMLElement, signal: AbortSignal): (peak: number | undefined) => void {
  const meter = root.querySelector('#input-level-meter');
  const reading = root.querySelector('#input-level-reading');
  if (!meter || !reading) throw new Error('Missing mic input meter');
  root.style.setProperty('--input-target-high', position(upperTargetDb));

  let held = 0;
  let holdUntil = 0;
  let clearTimer: ReturnType<typeof setTimeout> | undefined;
  let flashTimer: ReturnType<typeof setTimeout> | undefined;
  let nextFlashAt = 0;

  const render = (peak: number | undefined) => {
    if (signal.aborted) peak = undefined;
    clearTimeout(clearTimer);
    const now = performance.now();
    if (peak === undefined || peak >= held || now >= holdUntil) {
      held = peak ?? 0;
      holdUntil = now + peakHoldMs;
    }
    const liveDb = dbfs(peak ?? 0);
    const hot = liveDb > upperTargetDb;
    root.toggleAttribute('data-input-hot', hot);
    if (peak === undefined) {
      clearTimeout(flashTimer);
      flashTimer = undefined;
      root.removeAttribute('data-peak-flash');
    } else if (hot && flashTimer === undefined && now >= nextFlashAt) {
      nextFlashAt = now + flashIntervalMs;
      root.setAttribute('data-peak-flash', '');
      flashTimer = setTimeout(() => {
        flashTimer = undefined;
        root.removeAttribute('data-peak-flash');
      }, flashDurationMs);
    }

    const heldDb = dbfs(held);
    const clipped = held >= 1;
    const label = peak === undefined ? 'Waiting for audio' : clipped ? 'Clip · 0 dBFS'
      : held >= nearClipPeak ? 'Near clip'
      : held === 0 || 20 * Math.log10(held) < floorDb ? 'Below −60 dBFS'
      : `${(Math.min(-0.1, heldDb)).toFixed(1).replace('-', '−')} dBFS peak`;
    root.toggleAttribute('data-active', peak !== undefined);
    root.toggleAttribute('data-clip', held >= nearClipPeak);
    root.style.setProperty('--input-level', position(liveDb));
    root.style.setProperty('--input-hold', position(heldDb));
    meter.setAttribute('aria-valuenow', String(heldDb));
    meter.setAttribute('aria-valuetext', label);
    if (reading.textContent !== label) reading.textContent = label;
    if (peak !== undefined) clearTimer = setTimeout(() => render(undefined), 1500);
  };

  signal.addEventListener('abort', () => render(undefined), { once: true });
  return render;
}
