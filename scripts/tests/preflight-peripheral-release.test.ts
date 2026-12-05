import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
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
  const manifest = async (release: string, sourceRevision: string) => {
    const sha256 = createHash('sha256').update(await readFile(join(release, bundlePath))).digest('hex');
    await writeFile(join(release, 'release.json'), JSON.stringify({ sourceRevision, files: [{ path: bundlePath, sha256 }] }));
    return sha256;
  };
  await Promise.all([
    mkdir(join(candidate, 'gateway'), { recursive: true }), mkdir(join(candidate, 'provenance'), { recursive: true }),
    mkdir(join(bridge, 'gateway'), { recursive: true }),
  ]);
  await buildSessionBundles(root, candidate);
  const candidateSha = await manifest(candidate, candidateRevision);
  const bytes = await readFile(join(candidate, bundlePath));
  await writeFile(join(bridge, bundlePath), bytes);
  const bridgeSha = await manifest(bridge, bridgeRevision);

  const check = (sha256: string) => spawnSync(process.execPath, ['--import', 'tsx', resolve('scripts/preflight-peripheral-release.ts'),
    '--candidate-release', candidate, '--bridge-release', bridge, '--bridge-sha256', sha256], { encoding: 'utf8' });
  const matched = check(bridgeSha);
  assert.equal(matched.status, 0, matched.stderr);
  const report = JSON.parse(matched.stdout);
  assert.equal(report.candidate.sourceRevision, candidateRevision);
  assert.equal(report.candidate.sha256, candidateSha);
  assert.equal(report.bridge.sourceRevision, bridgeRevision);
  assert.equal(report.bridge.sha256, bridgeSha);
  assert.equal(report.bridge.deskWireVersion, report.candidate.deskWireVersion);

  const unknownBytes = check('c'.repeat(64));
  assert.equal(unknownBytes.status, 2);
  assert.match(unknownBytes.stderr, /SHA-256 mismatch/);

  await writeFile(join(bridge, bundlePath), 'process.exitCode = 1;\n');
  const legacy = check(await manifest(bridge, bridgeRevision));
  assert.equal(legacy.status, 2);
  assert.match(legacy.stderr, /cannot establish Desk wire compatibility/);

  await writeFile(join(bridge, bundlePath), `process.stdout.write('${Number(report.candidate.deskWireVersion) + 1}\\n');\n`);
  const incompatible = check(await manifest(bridge, bridgeRevision));
  assert.equal(incompatible.status, 2);
  assert.match(incompatible.stderr, /differs from peripheral bridge version/);
});
