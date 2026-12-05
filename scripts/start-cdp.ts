import { spawn } from 'node:child_process';
import { basename, join, resolve } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { Schema } from 'effect';

const decodeCDPSettings = Schema.decodeUnknownSync(Schema.Struct({
  chromiumApp: Schema.optionalKey(Schema.String.check(Schema.isPattern(/\S/))),
  cdpPort: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(65535)),
  profile: Schema.String.check(Schema.isPattern(/\S/)),
}));

export function chromiumCommand(env: NodeJS.ProcessEnv = process.env) {
  const settings = decodeCDPSettings({
    ...(env.SHOW_TOOLS_CHROMIUM_APP ? { chromiumApp: env.SHOW_TOOLS_CHROMIUM_APP } : {}),
    cdpPort: Number(env.SHOW_TOOLS_CDP_PORT ?? '9222'),
    profile: env.SHOW_TOOLS_CDP_PROFILE ?? join(tmpdir(), 'show-tools-sheets-cdp'),
  });
  if (!settings.chromiumApp) throw new Error('No Chromium browser found. Set SHOW_TOOLS_CHROMIUM_APP in .envrc, then run direnv allow.');
  const app = settings.chromiumApp.replace(/\/+$/, '');
  const executable = app.endsWith('.app') ? join(app, 'Contents', 'MacOS', basename(app, '.app')) : app;
  const profile = resolve(settings.profile);
  return { executable, profile, args: [`--remote-debugging-port=${settings.cdpPort}`, '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check'] };
}

export async function spawnCDP(env: NodeJS.ProcessEnv = process.env) {
  const command = chromiumCommand(env);
  await mkdir(command.profile, { recursive: true });
  const child = spawn(command.executable, command.args, { stdio: 'inherit' });
  const exited = new Promise<Error>(done => {
    child.once('error', error => {
      if ('code' in error && error.code === 'ENOENT') {
        const quoting = command.executable.includes('\\ ') ? ' In .envrc, quote the path without backslashes before spaces, for example SHOW_TOOLS_CHROMIUM_APP="/Applications/Google Chrome.app".' : '';
        done(new Error(`${error.message}. Check SHOW_TOOLS_CHROMIUM_APP points to an installed browser.${quoting}`, { cause: error }));
      } else done(error);
    });
    child.once('exit', (code, signal) => done(new Error(`Chromium exited with ${signal || code}.`)));
  });
  return { child, exited };
}

export async function startCDP(env: NodeJS.ProcessEnv = process.env) {
  const { child, exited } = await spawnCDP(env);
  const interrupt = () => { child.kill('SIGINT'); };
  const terminate = () => { child.kill('SIGTERM'); };
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', terminate);
  try {
    const error = await exited;
    if (child.exitCode !== 0 && child.signalCode !== 'SIGINT' && child.signalCode !== 'SIGTERM') throw error;
  } finally {
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', terminate);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await startCDP(); }
  catch (error) { process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`); process.exitCode = 1; }
}
