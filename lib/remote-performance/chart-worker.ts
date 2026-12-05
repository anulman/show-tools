import { parentPort, workerData } from 'node:worker_threads';
import { buildRunwaySong } from '../../ui/runway/projection/build.js';
import type { ChartWorkerRequest, ChartPreparationResult } from './prepare-chart.js';
import { prepareSongBindings } from './song-bindings.js';

const request: ChartWorkerRequest = workerData;
if (request.kind === 'project-runway') {
  parentPort?.postMessage(await buildRunwaySong(request.songId, request.musicXml));
} else {
  const result = await prepareSongBindings(request.entry, request.bindings, request.musicXml);
  parentPort?.postMessage({
    song: result.installed.song, defaultVoiceEffects: result.installed.defaultVoiceEffects,
    packageDigest: result.packageDigest, chartVersion: result.chart.chartVersion,
  } satisfies ChartPreparationResult);
}
