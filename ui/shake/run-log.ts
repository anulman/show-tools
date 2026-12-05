import type { TambourineTrace } from '../practice/phone-motion.js';
import { formatTambourineTrace } from '../practice/tambourine-trace.js';

const rowLimit = 8000;
const quietIntervalMs = 60;
const key = 'show-tools.phone-shake.last-run-log';

export class ShakeRunLog {
  private readonly rows: string[] = [];
  private next = 0;
  private discarded = 0;
  private lastQuiet = -Infinity;

  constructor(readonly id: string, instrument: string) {
    this.note(`Run ${id} · ${instrument} · ${new Date().toISOString()}`);
  }

  private append(row: string) {
    if (this.rows.length === rowLimit) this.discarded++;
    this.rows[this.next] = row.replace(/[\r\n]+/g, ' ').slice(0, 500);
    this.next = (this.next + 1) % rowLimit;
  }

  note(row: string) { this.append(`t=${performance.now().toFixed(2)}ms ${row}`); }

  motion(entry: TambourineTrace) {
    if (!entry.slots.length) {
      if (entry.reading.time - this.lastQuiet < quietIntervalMs) return;
      this.lastQuiet = entry.reading.time;
    }
    this.append(formatTambourineTrace(entry));
  }

  text() {
    const rows = this.discarded ? [...this.rows.slice(this.next), ...this.rows.slice(0, this.next)] : this.rows;
    return ['Phone Shake · motion and Desk replies', `Quiet samples shown every ${quietIntervalMs} ms · older entries discarded: ${this.discarded}`, ...rows].join('\n');
  }

  save() {
    try { sessionStorage.setItem(key, this.text()); }
    catch { /* Keep in-memory access if browser storage is unavailable. */ }
  }
}

export function savedShakeRunLog(): string | undefined {
  try { return sessionStorage.getItem(key) ?? undefined; }
  catch { return undefined; }
}
