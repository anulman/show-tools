import { execFileSync } from 'node:child_process';

const repository = 'https://github.com/anulman/show-tools.git';
const main = 'refs/heads/main';

export function requireReleaseMain({ root, sourceRevision }: { root: string; sourceRevision: string }): string {
  let advertisedRef: string;
  try {
    advertisedRef = execFileSync('git', ['ls-remote', '--exit-code', repository, main], {
      cwd: root, encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    }).trim();
  } catch (cause) {
    throw new Error('Cannot verify GitHub main. Connect to GitHub before building a deployable release.', { cause });
  }
  const [mainRevision, ref] = advertisedRef.split('\t');
  if (ref !== main || !/^[a-f0-9]{40}$/.test(mainRevision))
    throw new Error('GitHub returned an invalid main branch revision.');
  if (sourceRevision !== mainRevision)
    throw new Error(`Release source ${sourceRevision} differs from GitHub main ${mainRevision}. Merge the work and build the current main commit.`);
  return mainRevision;
}
