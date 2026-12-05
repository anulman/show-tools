import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { DESK_PERIPHERAL_WIRE_VERSION } from '../../lib/peripherals/desk-protocol.js';
import { buildSessionBundles } from '../session-bundles.js';

test('peripheral preflight checks the exact installed Node bundle and candidate Desk contract', async t => {
  const root = resolve('.');
  const directory = await mkdtemp(join(tmpdir(), 'peripheral-preflight-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const candidate = join(directory, 'candidate');
  const bridge = join(directory, 'bridge');
  const bundlePath = 'gateway/peripheral-cli.mjs';
  const candidateRevision = 'a'.repeat(40);
  const bridgeRevision = 'b'.repeat(40);
  const manifest = async (release: string, sourceRevision: string, peripheralDeskWireVersion?: number) => {
    const sha256 = createHash('sha256').update(await readFile(join(release, bundlePath))).digest('hex');
    const contents = JSON.stringify({ sourceRevision, peripheralDeskWireVersion, files: [{ path: bundlePath, sha256 }] });
    await writeFile(join(release, 'release.json'), contents);
    return { sha256, manifestSha256: createHash('sha256').update(contents).digest('hex') };
  };
  await Promise.all([
    mkdir(join(candidate, 'gateway'), { recursive: true }), mkdir(join(candidate, 'provenance'), { recursive: true }),
    mkdir(join(bridge, 'gateway'), { recursive: true }),
  ]);
  await buildSessionBundles(root, candidate);
  const candidateDigest = await manifest(candidate, candidateRevision, DESK_PERIPHERAL_WIRE_VERSION);
  const bundledProbe = spawnSync(process.execPath, [join(candidate, bundlePath), 'desk-wire-version'], { encoding: 'utf8' });
  assert.equal(bundledProbe.status, 0, bundledProbe.stderr);
  assert.equal(bundledProbe.stdout, `${DESK_PERIPHERAL_WIRE_VERSION}\n`);
  await writeFile(join(bridge, bundlePath), 'throw new Error("Preflight must never execute this bundle");\n');
  const bridgeDigest = await manifest(bridge, bridgeRevision, DESK_PERIPHERAL_WIRE_VERSION);

  const check = ({ sha256, manifestSha256 }: typeof bridgeDigest) => spawnSync(process.execPath,
    ['--import', 'tsx', resolve('scripts/preflight-peripheral-release.ts'), '--candidate-release', candidate,
      '--bridge-release', bridge, '--bridge-sha256', sha256, '--bridge-manifest-sha256', manifestSha256], { encoding: 'utf8' });
  const matched = check(bridgeDigest);
  assert.equal(matched.status, 0, matched.stderr);
  const report = JSON.parse(matched.stdout);
  assert.equal(report.candidate.sourceRevision, candidateRevision);
  assert.equal(report.candidate.sha256, candidateDigest.sha256);
  assert.equal(report.bridge.sourceRevision, bridgeRevision);
  assert.equal(report.bridge.sha256, bridgeDigest.sha256);
  assert.equal(report.bridge.manifestSha256, bridgeDigest.manifestSha256);
  assert.equal(report.bridge.deskWireVersion, report.candidate.deskWireVersion);

  const unknownBytes = check({ ...bridgeDigest, sha256: 'c'.repeat(64) });
  assert.equal(unknownBytes.status, 2);
  assert.match(unknownBytes.stderr, /bundle SHA-256 mismatch/);

  const legacy = check(await manifest(bridge, bridgeRevision));
  assert.equal(legacy.status, 2);
  assert.match(legacy.stderr, /does not declare a peripheral Desk wire version/);
  const changedManifest = check(bridgeDigest);
  assert.equal(changedManifest.status, 2);
  assert.match(changedManifest.stderr, /manifest SHA-256 mismatch/);

  const incompatibleDigest = await manifest(bridge, bridgeRevision, DESK_PERIPHERAL_WIRE_VERSION + 1);
  const incompatible = check(incompatibleDigest);
  assert.equal(incompatible.status, 2);
  assert.match(incompatible.stderr, /differs from peripheral bridge version/);

  await unlink(join(bridge, bundlePath));
  const unavailable = check(incompatibleDigest);
  assert.equal(unavailable.status, 3);
  assert.match(unavailable.stderr, /PERIPHERAL_RELEASE_UNAVAILABLE/);

  const missingEvidence = spawnSync(process.execPath, ['--import', 'tsx', resolve('scripts/preflight-peripheral-release.ts')], { encoding: 'utf8' });
  assert.equal(missingEvidence.status, 3);
  assert.match(missingEvidence.stderr, /PERIPHERAL_RELEASE_UNAVAILABLE/);
});
