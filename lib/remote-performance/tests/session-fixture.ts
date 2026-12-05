import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import song from '../../../songs/dance-yrself-clean.js';
import { compiledProgramBytes } from '../../performance/compiled-native.js';
import type { VoiceEffectConfiguration } from '../../performance/model.js';
import { encodeInitialProfiles } from '../commands.js';
import { validateInstalledPackage } from '../prepare.js';
import { decodeSessionProfile } from '../session-profile.js';
import { NativeTargetSchema, DeskViewSchema, type DeskController, type NativeTarget } from '../session-schema.js';
import { Schema } from 'effect';
import { PF } from '../../performance/wasm-abi.js';

export function plainTransportChart() {
  const compiled = song.compiled;
  if (!compiled || compiled.preflight?.cues.length !== 0) return compiled;
  const { preflight, ...withoutReference } = compiled;
  return withoutReference;
}

export function installedPackage(compiled = plainTransportChart(),
  configurations: readonly VoiceEffectConfiguration[] = Array.from({ length: 6 }, (_, profile) => ({ profile, effects: [] }))) {
  if (!compiled) throw new Error('Missing compiled song');
  const packet = Buffer.from(compiledProgramBytes(compiled));
  const hash = (value: Uint8Array) => createHash('sha256').update(value).digest('hex');
  const manifest = Buffer.from(JSON.stringify({ id: compiled.id, description: song.description, compiled, practice: { startBar: 1, endBar: compiled.chart.bars.length },
    takeCount: compiled.takes.length, packetSha256: hash(packet), profilesSha256: hash(encodeInitialProfiles(configurations)) }));
  return { manifest, packet, configurations, installed: validateInstalledPackage(manifest, packet, configurations) };
}
export function sessionProfile(directory: string) {
  return decodeSessionProfile({ schemaVersion: 2, restartPolicy: 'on-failure', serviceName: 'show-tools-test.service', host: '127.0.0.1', port: 9999,
    origin: 'http://127.0.0.1:9999', tokenFile: `${directory}/token`, staticRoot: `${directory}/static`, runtimeRoot: `${directory}/runtime`,
    server: { nodeExecutable: process.execPath, entrypoint: resolve('scripts/serve-hardware-desk.ts') },
    native: { executable: resolve(process.env.NATIVE_FAKE_HOST ?? 'build/native-host/native_fake_host'), sampleRate: 8000, blockFrames: 127, maxVoices: 32, maxSeconds: 30, driver: { kind: 'fake', inputLevel: .25 } },
    catalog: { entries: [{ id: 'dance-yrself-clean', path: `${directory}/song` }], initialSongId: 'dance-yrself-clean' }, authoringDatabase: `${directory}/authoring.sqlite` });
}
export const target = Schema.decodeUnknownSync(NativeTargetSchema)({ attempt: 'test-attempt', hostEpoch: 'test-native' });
export function deskFixture(overrides: Partial<DeskController> = {}): DeskController {
  const view = Schema.decodeUnknownSync(DeskViewSchema)({ serverEpoch: 'test-server', revision: '0', song: installedPackage().installed.song, audio: { kind: 'off' } });
  return { snapshot: () => view, command: async () => ({ outcome: 'unknown' }), subscribe: () => () => {},
    setAudio: () => ({ outcome: 'accepted', view }), close: async () => {}, ...overrides };
}
export async function until<T>(read: () => T | undefined, message: string | (() => string) = 'condition timed out'): Promise<T> {
  for (let count = 0; count < 800; count++) { const value = read(); if (value !== undefined) return value; await new Promise(resolve => setTimeout(resolve, 10)); }
  throw new Error(typeof message === 'string' ? message : message());
}

export async function finishChartReference(controller: DeskController, target: NativeTarget) {
  const state = () => {
    const audio = controller.snapshot().audio;
    return audio.kind === 'ready' ? audio.performance.state : undefined;
  };
  const routing = (await until(() => state()?.preflightStage === 1 ? state() : undefined)).inputRouting;
  assert(routing);
  const input = { producer: 3, session: routing.sessionHighWatermark + 1, bindingGeneration: routing.bindingGeneration };
  assert.equal((await controller.command(target, { command: 'inputAttach',
    args: { ...input, kind: 'pointer', releasedMask: 16, heldMask: 0 } })).outcome, 'applied');
  let sequence = 0;
  const press = async () => {
    for (const value of [1, 0])
      assert.equal((await controller.command(target, { command: 'inputEvent',
        args: { ...input, sequence: ++sequence, input: 4, value } })).outcome, 'applied');
  };
  await press();
  await until(() => state()?.preflightStage === PF.PREFLIGHT_AWAITING_START ? true : undefined);
  await press();
  assert.equal((await controller.command(target, { command: 'inputRevoke',
    args: { producer: input.producer, session: input.session } })).outcome, 'applied');
}
