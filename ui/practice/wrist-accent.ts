import type { TambourineTrace } from './phone-motion.js';

export const DEFAULT_WRIST_ACCENT = .8;
const ACCENT_KEY = 'show-tools.tambourine-accent.v1';

export function fitWristAccent(strength: number): number | undefined {
  if (Number.isFinite(strength) && strength >= .5) return Math.min(3, Math.max(.35, strength * .72));
}

export function readSavedWristAccent(): number | undefined {
  try {
    const stored = Number(localStorage.getItem(ACCENT_KEY));
    if (Number.isFinite(stored) && stored >= .35 && stored <= 3) return stored;
  } catch { /* The trace-based default is still available. */ }
}

export function createWristAccent(openAudition?: () => Promise<boolean>) {
  let savedAccent = readSavedWristAccent();
  let accent = savedAccent ?? DEFAULT_WRIST_ACCENT;

  const root = document.createElement('div');
  root.className = 'tambourine-calibration';
  root.hidden = !openAudition;
  const arm = document.createElement('button');
  arm.type = 'button';
  arm.className = 'secondary';
  arm.textContent = 'Calibrate accent';
  const status = document.createElement('small');
  status.setAttribute('role', 'status');
  root.append(arm, status);
  let armed: ReturnType<typeof setTimeout> | undefined;
  let auditionActive = false;

  function finish(message = '') {
    if (armed !== undefined) clearTimeout(armed);
    armed = undefined;
    arm.textContent = 'Calibrate accent';
    status.textContent = message;
  }
  arm.addEventListener('click', async () => {
    if (root.hidden) return;
    if (armed !== undefined) { finish(); return; }
    if (!auditionActive && openAudition) {
      arm.disabled = true;
      try { if (!await openAudition()) return; }
      finally { arm.disabled = false; }
    }
    arm.textContent = 'Cancel calibration';
    status.textContent = 'Hold still, then play one sharp downstroke.';
    armed = setTimeout(() => finish('No downstroke captured. Try again.'), 6000);
  });

  return {
    root,
    accentThreshold: () => accent,
    observeAccent(entry: TambourineTrace) {
      if (armed === undefined || entry.downstrokeStrength === undefined) return;
      const fitted = fitWristAccent(entry.downstrokeStrength);
      if (fitted === undefined) {
        finish('That stroke was too soft. Try again with your main-beat snap.');
        return;
      }
      accent = fitted;
      try {
        localStorage.setItem(ACCENT_KEY, String(accent));
        savedAccent = accent;
        finish('Accent calibration saved.');
      } catch {
        finish('Accent calibrated for this page. Safari blocked saving it.');
      }
    },
    setAuditionActive(active: boolean) {
      auditionActive = active;
      root.hidden = !active && !openAudition;
      finish(active ? (savedAccent === accent ? 'Using saved accent calibration.' : 'Hold still briefly, then make a clear downstroke.') : '');
    },
  };
}
