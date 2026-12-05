import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm, symlink } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HELP } from '../show-tools.js';
import { SONGS } from '../../songs/index.js';

const execute = promisify(execFile);

test('executable help and song list finish without service configuration', async () => {
  const executableEnv = { ...process.env, SHOW_TOOLS_CDP_PORT: 'invalid', SHOW_TOOLS_CHROMIUM_APP: '/missing-browser' };
  for (const args of [[], ['--help'], ['-h']]) {
    const result = await execute('./show-tools', args, { env: executableEnv, timeout: 10000 });
    assert.equal(result.stdout, HELP);
    assert.equal(result.stderr, '');
  }
  const result = await execute('./show-tools', ['songs'], { env: executableEnv, timeout: 10000 });
  for (const [index, song] of SONGS.entries()) assert(result.stdout.includes(`${index + 1}  ${song.id}  `));
  assert.equal(result.stderr, '');
  for (const args of [['songs', '1'], ['sheets']]) {
    await assert.rejects(execute('./show-tools', args, { timeout: 10000 }), { code: 2, stderr: /Unknown command/ });
  }
});

test('direct launcher invocation through a symlink executes instead of silently succeeding', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'show-tools-entry-'));
  try {
    const alias = join(directory, 'show-tools.ts');
    await symlink(fileURLToPath(new URL('../show-tools.ts', import.meta.url)), alias);
    const help = await execute(process.execPath, ['--import', 'tsx', alias, 'chart', '--help']);
    assert.match(help.stdout, /chart encode --song SONG.json/);
    assert.equal(help.stderr, '');
    await assert.rejects(execute(process.execPath, ['--import', 'tsx', alias, 'chart', 'encode', '--json']), error => {
      assert(error instanceof Error && 'code' in error && 'stdout' in error);
      assert.equal(error.code, 2);
      assert.match(String(error.stdout), /"status":"blocked"/);
      return true;
    });
  } finally { await rm(directory, { recursive: true, force: true }); }
});
