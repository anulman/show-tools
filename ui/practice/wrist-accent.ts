import type { TambourineTrace } from './phone-motion.js';

const DEFAULT_ACCENT_THRESHOLD = .8;
const ACCENT_KEY = 'show-tools.tambourine-accent.v1';

export function createWristAccent() {
  let savedAccent: number | undefined;
  let accent = DEFAULT_ACCENT_THRESHOLD;
  try {
    const stored = Number(localStorage.getItem(ACCENT_KEY));
    if (Number.isFinite(stored) && stored >= .35 && stored <= 3) savedAccent = accent = stored;
  } catch { /* The trace-based default is still available. */ }

  const root = document.createElement('div');
  root.className = 'tambourine-calibration';
  root.hidden = true;
  const arm = document.createElement('button');
  arm.type = 'button';
  arm.className = 'secondary';
  arm.textContent = 'Calibrate accent';
  const status = document.createElement('small');
  status.setAttribute('role', 'status');
  root.append(arm, status);
  let armed: ReturnType<typeof setTimeout> | undefined;

  function finish(message = '') {
    if (armed !== undefined) clearTimeout(armed);
    armed = undefined;
    arm.textContent = 'Calibrate accent';
    status.textContent = message;
  }
  arm.addEventListener('click', () => {
    if (root.hidden) return;
    if (armed !== undefined) { finish(); return; }
    arm.textContent = 'Cancel calibration';
    status.textContent = 'Hold still, then play one sharp downstroke.';
    armed = setTimeout(() => finish('No downstroke captured. Try again.'), 6000);
  });

  return {
    root,
    accentThreshold: () => accent,
    observeAccent(entry: TambourineTrace) {
      if (armed === undefined || entry.downstrokeStrength === undefined) return;
      if (entry.downstrokeStrength < .5) {
        finish('That stroke was too soft. Try again with your main-beat snap.');
        return;
      }
      accent = Math.min(3, Math.max(.35, entry.downstrokeStrength * .72));
      try {
        localStorage.setItem(ACCENT_KEY, String(accent));
        savedAccent = accent;
        finish('Accent calibration saved.');
      } catch {
        finish('Accent calibrated for this page. Safari blocked saving it.');
      }
    },
    setAuditionActive(active: boolean) {
      root.hidden = !active;
      finish(active ? (savedAccent === accent ? 'Using saved accent calibration.' : 'Hold still briefly, then make a clear downstroke.') : '');
    },
  };
}
