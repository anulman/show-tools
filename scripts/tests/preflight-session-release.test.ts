import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { buildSongCatalog, readSongCatalog } from '../build-song-catalog.js';
import { parseCommandFailure } from '../lib/command-diagnostics.js';

const id = 'drunk-girls';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const token = 'test-only-8abf1d621f758b91cc5e6f29ee2d';

test('release preflight compares exact Drunk Girls sources using only authenticated GET', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'release-preflight-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const tokenFile = join(directory, 'desk-token');
  await writeFile(tokenFile, token, { mode: 0o600 });
  const revision = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const tree = execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { encoding: 'utf8' }).trim();
  const canonical = execFileSync('git', ['show', `${revision}:songs/${id}.musicxml`], {
    encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
  });
  const older = '\uFEFF' + canonical;
  const sourceFiles = [join(directory, 'canonical.musicxml'), join(directory, 'older.musicxml')];
  await Promise.all([writeFile(sourceFiles[0], canonical), writeFile(sourceFiles[1], older)]);
  const [canonicalCatalog, olderCatalog] = [join(directory, 'canonical'), join(directory, 'older')];
  const build = (source: string, output: string) => buildSongCatalog({ schemaVersion: 1, initialSongId: id,
    songs: [{ id, musicXml: source }] }, output);
  await build(sourceFiles[0], canonicalCatalog);
  await build(sourceFiles[1], olderCatalog);
  const installed = (await readSongCatalog(olderCatalog)).catalog.entries[0];
  const canonicalSha = hash(canonical), olderSha = hash(older);
  const catalogBefore = await readFile(join(canonicalCatalog, 'catalog.json'));
  const installedCatalogSha = hash((await readFile(join(olderCatalog, 'catalog.json'))).toString());
  const installedEvidence = ['--installed-catalog', olderCatalog, '--installed-catalog-sha256', installedCatalogSha];
  let source = older;
  let overridden = false;
  let wrongHash = false;
  let lastStatusEpoch = 'fixture-epoch';
  let statusReads = 0;
  let closedObserver = false;
  const view = { serverEpoch: 'fixture-epoch', audio: { kind: 'off' }, song: { id, compiled: { source: { digest: 'loaded-compiled-digest' } } } };
  const sessionId = 'a'.repeat(64);
  const servedBuild = { revision, tree, dirty: false };
  const methods = new Set<string | undefined>();
  const server = createServer((request, response) => {
    methods.add(request.method);
    if (request.headers.authorization !== `Bearer ${token}` || request.headers.origin !== origin) {
      response.writeHead(401).end(); return;
    }
    if (request.method !== 'GET') { response.writeHead(405).end(); return; }
    const path = request.url?.split('?')[0];
    if (request.url === '/api/events?runway=1' && request.headers['x-session-id'] === sessionId) {
      response.on('close', () => { closedObserver = true; });
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write('data: ');
      response.write(JSON.stringify({ type: 'desk', view, chartVersion: canonicalSha }) + '\n\n');
      return;
    }
    const data = path === '/api/status' ? { ...view, serverEpoch: ++statusReads % 2 ? 'fixture-epoch' : lastStatusEpoch }
      : path === '/api/session' ? { sessionId }
      : path === '/build-info.json' ? { source: servedBuild }
      : path === '/api/songs' ? { songs: [{ id, title: installed.title,
        packageDigest: overridden ? 'e'.repeat(64) : installed.packageDigest }] }
      : path === `/api/charts/${id}` ? { songId: id, musicXml: source,
        chartVersion: wrongHash ? 'f'.repeat(64) : hash(source) } : undefined;
    response.writeHead(data === undefined ? 404 : 200, { 'content-type': 'application/json' }).end(JSON.stringify(data));
  });
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const address = server.address();
  assert(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const script = resolve('scripts/preflight-session-release.ts');
  const check = (catalog: string, ...args: string[]) => new Promise<{ code: number; report: unknown }>((resolve, reject) => {
    execFile(process.execPath, ['--import', 'tsx', script, '--target', origin, '--candidate', revision,
      '--catalog', catalog, '--preserve-installed', '--json', ...args], {
      env: { ...process.env, SHOW_TOOLS_DESK_TOKEN_FILE: tokenFile },
    }, (error, stdout, stderr) => {
      if (!stdout || stderr || error?.signal) { reject(error ?? new Error(stderr)); return; }
      resolve({ code: Number(error?.code ?? 0), report: JSON.parse(stdout) });
    });
  });
  const promotion = ['--promote', `${id}=${canonicalSha}`];

  await t.test('reports the loaded revision separately from the effective next load', async () => {
    assert.deepEqual(await check(olderCatalog), { code: 0, report: {
      schemaVersion: 1, status: 'passed', scope: 'catalog-preflight', candidateBuildProvenance: 'unchecked',
      target: origin, serverEpoch: 'fixture-epoch', audio: 'off', confirmedInstalledCatalogSha256: null,
      servedBuild, candidate: revision, candidateTree: tree, catalogSha256: installedCatalogSha,
      loaded: { songId: id, sourceSha256: canonicalSha, compiledSourceDigest: 'loaded-compiled-digest',
        nextLoadSha256: olderSha, comparison: 'different' },
      songs: [{ id, intent: 'preserve', requestedSha256: null, installedSha256: null, effectiveSha256: olderSha,
        candidateSha256: olderSha, candidateNextLoadSha256: olderSha, override: 'unknown', candidateExecutable: true }],
      findings: [],
    } });
    assert.equal(closedObserver, true);
  });

  await t.test('blocks an accidental preserved-chart substitution and names both hashes', async () => {
    const { code, report } = await check(canonicalCatalog);
    assert.equal(code, 2);
    const failure = parseCommandFailure(report);
    assert.equal(failure.code, 'PRESERVE_MISMATCH');
    for (const value of [id, olderSha, canonicalSha]) assert.ok(failure.message.includes(value));
  });

  await t.test('requires override evidence for a promotion that changes effective bytes', async () => {
    const { code, report } = await check(canonicalCatalog, ...promotion);
    assert.equal(code, 3);
    assert.equal(parseCommandFailure(report).code, 'OVERRIDE_READBACK_REQUIRED');
    assert.equal((await check(canonicalCatalog, ...promotion, ...installedEvidence)).code, 0);
    const wrongEvidence = await check(canonicalCatalog, ...promotion,
      '--installed-catalog', olderCatalog, '--installed-catalog-sha256', 'a'.repeat(64));
    assert.equal(wrongEvidence.code, 2);
    assert.equal(parseCommandFailure(wrongEvidence.report).code, 'INSTALLED_CATALOG_MISMATCH');
  });

  await t.test('blocks a persisted override and declines to infer absence from matching bytes alone', async () => {
    overridden = true;
    const sameBytes = await check(canonicalCatalog, ...promotion, ...installedEvidence);
    assert.equal(sameBytes.code, 3);
    assert.equal(parseCommandFailure(sameBytes.report).code, 'OVERRIDE_READBACK_REQUIRED');
    source = older + '\n';
    const { code, report } = await check(canonicalCatalog, ...promotion, ...installedEvidence);
    assert.equal(code, 2);
    assert.equal(parseCommandFailure(report).code, 'PROMOTION_SHADOWED');
    source = older;
    overridden = false;
  });

  await t.test('blocks an unrelated requested source and detects readback mismatch or restart', async () => {
    const mismatch = await check(olderCatalog, '--promote', `${id}=${olderSha}`, ...installedEvidence);
    assert.equal(mismatch.code, 2);
    assert.equal(parseCommandFailure(mismatch.report).code, 'CANONICAL_CHART_MISMATCH');
    wrongHash = true;
    const badHash = await check(olderCatalog);
    assert.equal(badHash.code, 3);
    assert.match(parseCommandFailure(badHash.report).message, /MusicXML bytes/);
    wrongHash = false;
    statusReads = 0;
    lastStatusEpoch = 'restarted';
    const restart = await check(olderCatalog);
    assert.equal(restart.code, 3);
    assert.match(parseCommandFailure(restart.report).message, /restarted/);
  });

  assert.deepEqual(methods, new Set(['GET']));
  assert.deepEqual(await readFile(join(canonicalCatalog, 'catalog.json')), catalogBefore);
});
