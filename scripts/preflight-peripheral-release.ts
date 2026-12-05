import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, lstat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { Schema } from 'effect';
import { formatCommandFailure, productFailure } from './lib/command-diagnostics.js';

const bundlePath = 'gateway/peripheral-cli.mjs';
const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const releaseManifest = Schema.Struct({
  sourceRevision: Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/)),
  files: Schema.Array(Schema.Struct({ path: Schema.String, sha256: digest })),
});
const decodeManifest = Schema.decodeUnknownSync(releaseManifest);
const decodeOptions = Schema.decodeUnknownSync(Schema.Struct({
  'candidate-release': Schema.NonEmptyString,
  'bridge-release': Schema.NonEmptyString,
  'bridge-sha256': digest,
}));

async function verifyBundle(directory: string, observedSha256?: string) {
  const path = join(directory, bundlePath);
  const manifest = decodeManifest(JSON.parse(await readFile(join(directory, 'release.json'), 'utf8')));
  const matching = manifest.files.filter(file => file.path === bundlePath);
  const metadata = await lstat(path);
  if (!metadata.isFile() || metadata.size > 16 * 1024 * 1024 || matching.length !== 1)
    throw new Error(`Invalid peripheral bundle in ${directory}`);
  const bytes = await readFile(path);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (sha256 !== matching[0].sha256 || observedSha256 !== undefined && sha256 !== observedSha256)
    throw new Error(`Peripheral bundle SHA-256 mismatch in ${directory}`);
  const probe = spawnSync(process.execPath, ['--input-type=module', '-', 'desk-wire-version'], {
    input: bytes, encoding: 'utf8', env: {}, timeout: 5000, maxBuffer: 16384,
  });
  if (probe.status !== 0 || !/^[1-9][0-9]*\n$/.test(probe.stdout))
    throw new Error(`Peripheral bundle in ${directory} cannot establish Desk wire compatibility`);
  return { path, sourceRevision: manifest.sourceRevision, sha256, deskWireVersion: probe.stdout.trim() };
}

try {
  const { values } = parseArgs({ options: {
    'candidate-release': { type: 'string' }, 'bridge-release': { type: 'string' }, 'bridge-sha256': { type: 'string' },
  } });
  const options = decodeOptions(values);
  const candidate = await verifyBundle(resolve(options['candidate-release']));
  const bridge = await verifyBundle(resolve(options['bridge-release']), options['bridge-sha256']);
  if (candidate.deskWireVersion !== bridge.deskWireVersion)
    throw new Error(`Candidate Desk wire version ${candidate.deskWireVersion} differs from peripheral bridge version ${bridge.deskWireVersion}`);
  process.stdout.write(JSON.stringify({ status: 'passed', candidate, bridge }) + '\n');
} catch (error) {
  const failure = productFailure({ code: 'PERIPHERAL_RELEASE_INCOMPATIBLE',
    message: error instanceof Error ? error.message : String(error), locations: [],
    nextSteps: ['Supply the verified candidate release and the peripheral release and bundle SHA-256 observed for the effective service. Stage the candidate peripheral bundle too if the installed bridge is incompatible.'],
  });
  process.stderr.write(formatCommandFailure(failure, 'human'));
  process.exitCode = 2;
}
