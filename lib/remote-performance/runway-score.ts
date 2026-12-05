import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { prepareRunwaySong } from './prepare-chart.js';
import type { ChartSource } from './chart-overrides.js';

type ScoreSong = { id: number; live?: unknown };
type ScoreArtifact = { bytes: Buffer; etag: string };

function isScoreSong(value: unknown): value is ScoreSong {
  return value !== null && typeof value === 'object' && 'id' in value
    && typeof value.id === 'number' && Number.isSafeInteger(value.id);
}

function scoreArtifact(bytes: Buffer): ScoreArtifact {
  return { bytes, etag: '"' + createHash('sha256').update(bytes).digest('hex') + '"' };
}

async function readPackagedScore(root: string) {
  const bytes = await readFile(resolve(await realpath(root), '..', 'runway-score.json')).catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!bytes) return;
  const score: unknown = JSON.parse(bytes.toString('utf8'));
  if (score === null || typeof score !== 'object' || !('songs' in score)
      || !Array.isArray(score.songs) || !score.songs.every(isScoreSong)) throw new Error('Invalid packaged Runway score');
  return { songs: score.songs, artifact: scoreArtifact(bytes) };
}

export class RunwayScores {
  private packaged?: Promise<Awaited<ReturnType<typeof readPackagedScore>>>;
  private readonly loaded = new WeakMap<ChartSource, Promise<ScoreArtifact | undefined>>();

  constructor(private readonly staticRoot: string) {}

  read(chart: ChartSource) {
    const existing = this.loaded.get(chart);
    if (existing) return existing;
    const current = this.resolve(chart).catch((error: unknown) => {
      this.loaded.delete(chart);
      throw error;
    });
    this.loaded.set(chart, current);
    return current;
  }

  private async resolve(chart: ChartSource) {
    const packaged = await (this.packaged ??= readPackagedScore(this.staticRoot));
    if (!packaged) return;
    if (packaged.songs.some(({ live }) => live !== null && typeof live === 'object'
        && 'songId' in live && live.songId === chart.songId && 'chartVersion' in live && live.chartVersion === chart.chartVersion))
      return packaged.artifact;
    const song = await prepareRunwaySong(chart);
    const songs = packaged.songs.filter(entry => entry.id !== song.id);
    songs.push(song);
    songs.sort((left, right) => left.id - right.id);
    return scoreArtifact(Buffer.from(JSON.stringify({ songs }) + '\n'));
  }
}
