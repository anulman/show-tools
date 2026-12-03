import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { requireReleaseMain } from '../require-release-main.js';

test('release source must match the current canonical main revision', t => {
  const root = mkdtempSync(join(tmpdir(), 'release-main-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const upstream = join(root, 'upstream.git');
  const checkout = join(root, 'checkout');
  const git = (...args: string[]) => execFileSync('git', args, {
    cwd: checkout, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

  execFileSync('git', ['init', '--quiet', '--bare', upstream]);
  execFileSync('git', ['init', '--quiet', checkout]);
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Release test');
  git('config', `url.${pathToFileURL(upstream).href}.insteadOf`, 'https://github.com/anulman/show-tools.git');
  git('-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'main');
  const first = git('rev-parse', 'HEAD');
  git('push', upstream, 'HEAD:refs/heads/main');
  assert.equal(requireReleaseMain({ root: checkout, sourceRevision: first }), first);

  git('-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'Unmerged');
  const second = git('rev-parse', 'HEAD');
  assert.throws(() => requireReleaseMain({ root: checkout, sourceRevision: second }), /Merge the work/);

  git('push', upstream, 'HEAD:refs/heads/main');
  assert.equal(requireReleaseMain({ root: checkout, sourceRevision: second }), second);
  assert.throws(() => requireReleaseMain({ root: checkout, sourceRevision: first }), /build the current main commit/);

  rmSync(upstream, { recursive: true });
  assert.throws(() => requireReleaseMain({ root: checkout, sourceRevision: second }), /Cannot verify GitHub main/);
});
