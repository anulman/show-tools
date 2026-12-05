import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { Schema } from 'effect';
import { chiefHandoff, commandFailureExitCode, formatCommandFailure, productFailure } from './lib/command-diagnostics.js';

const bundlePath = 'gateway/peripheral-cli.mjs';
const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const releaseManifest = Schema.Struct({
  sourceRevision: Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/)),
  peripheralDeskWireVersion: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  files: Schema.Array(Schema.Struct({ path: Schema.String, sha256: digest })),
});
const decodeManifest = Schema.decodeUnknownSync(releaseManifest);
const decodeOptions = Schema.decodeUnknownSync(Schema.Struct({
  'candidate-release': Schema.NonEmptyString,
  'bridge-release': Schema.NonEmptyString,
  'bridge-manifest-sha256': digest,
  'bridge-sha256': digest,
}));
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

async function verifyBundle(directory: string, observed?: { sha256: string; manifestSha256: string }) {
  const path = join(directory, bundlePath);
  const manifestBytes = await readFile(join(directory, 'release.json'));
  const manifestSha256 = hash(manifestBytes);
  if (observed && manifestSha256 !== observed.manifestSha256) throw new Error(`Release manifest SHA-256 mismatch in ${directory}`);
  const manifest = decodeManifest(JSON.parse(manifestBytes.toString('utf8')));
  const matching = manifest.files.filter(file => file.path === bundlePath);
  const metadata = await lstat(path);
  if (!metadata.isFile() || metadata.size > 16 * 1024 * 1024 || matching.length !== 1)
    throw new Error(`Invalid peripheral bundle in ${directory}`);
  const sha256 = hash(await readFile(path));
  if (sha256 !== matching[0].sha256 || (observed && sha256 !== observed.sha256))
    throw new Error(`Peripheral bundle SHA-256 mismatch in ${directory}`);
  if (manifest.peripheralDeskWireVersion === undefined)
    throw new Error(`Release manifest in ${directory} does not declare a peripheral Desk wire version`);
  return { path, sourceRevision: manifest.sourceRevision, manifestSha256, sha256, deskWireVersion: manifest.peripheralDeskWireVersion };
}

let hasInputs = false;
try {
  const { values } = parseArgs({ options: {
    'candidate-release': { type: 'string' }, 'bridge-release': { type: 'string' },
    'bridge-manifest-sha256': { type: 'string' }, 'bridge-sha256': { type: 'string' },
  } });
  const options = decodeOptions(values);
  hasInputs = true;
  const candidate = await verifyBundle(resolve(options['candidate-release']));
  const bridge = await verifyBundle(resolve(options['bridge-release']), {
    manifestSha256: options['bridge-manifest-sha256'], sha256: options['bridge-sha256'],
  });
  if (candidate.deskWireVersion !== bridge.deskWireVersion)
    throw new Error(`Candidate Desk wire version ${candidate.deskWireVersion} differs from peripheral bridge version ${bridge.deskWireVersion}`);
  process.stdout.write(JSON.stringify({ status: 'passed', candidate, bridge }) + '\n');
} catch (error) {
  const unavailable = !hasInputs || (error instanceof Error && 'syscall' in error);
  const failure = (unavailable ? chiefHandoff : productFailure)({
    code: unavailable ? 'PERIPHERAL_RELEASE_UNAVAILABLE' : 'PERIPHERAL_RELEASE_INCOMPATIBLE',
    message: error instanceof Error ? error.message : String(error), locations: [],
    nextSteps: [unavailable ? 'Supply readable release files and the SHA-256 values from the confirmed peripheral service.'
      : 'Check the confirmed release identities. Stage the candidate peripheral bundle too if the installed bridge is incompatible.'],
  });
  process.stderr.write(formatCommandFailure(failure, 'human'));
  process.exitCode = commandFailureExitCode(failure);
}
