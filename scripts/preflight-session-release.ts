import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { compiledProgramBytes } from '../lib/performance/compiled-native.js';
import { readMusicXmlSong } from '../lib/performance/musicxml-song.js';
import { createSessionClient } from '../lib/remote-performance/session-client.js';
import { readSongCatalog } from './build-song-catalog.js';
import { chiefHandoff, commandFailureExitCode, formatCommandFailure, productFailure } from './lib/command-diagnostics.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const usage = `Usage: node --import tsx scripts/preflight-session-release.ts
  --target ORIGIN --candidate FULL_COMMIT_SHA --catalog DIR --preserve-installed
  [--promote SONG=SOURCE_SHA256 ...] [--ca-file FILE] [--json]
  [--installed-catalog DIR --installed-catalog-sha256 SHA256]

Target defaults to SHOW_TOOLS_DESK_ORIGIN. Authentication reads the private file
at SHOW_TOOLS_DESK_TOKEN_FILE or ~/.config/show-tools/desk-token.
`;

class PreflightFailure extends Error {
  constructor(readonly status: 'blocked' | 'needs-chief', readonly code: string,
    message: string, readonly nextStep: string) { super(message); }
}

function options(args: string[]) {
  const { values } = parseArgs({ args, options: {
    target: { type: 'string' }, candidate: { type: 'string' }, catalog: { type: 'string' },
    'preserve-installed': { type: 'boolean' }, promote: { type: 'string', multiple: true },
    'installed-catalog': { type: 'string' }, 'installed-catalog-sha256': { type: 'string' },
    'ca-file': { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean' },
  } });
  if (values.help) return { kind: 'help' } as const;
  const origin = values.target ?? process.env.SHOW_TOOLS_DESK_ORIGIN;
  const candidate = values.candidate;
  if (!origin || !candidate || !/^[a-f0-9]{40}$/.test(candidate) || !values.catalog || !values['preserve-installed'])
    throw new Error('Supply a confirmed target, a full candidate commit SHA, a catalog, and --preserve-installed.');
  const installedPath = values['installed-catalog'];
  const installedSha256 = values['installed-catalog-sha256'];
  if ((installedPath !== undefined || installedSha256 !== undefined) &&
      (!installedPath || !installedSha256 || !/^[a-f0-9]{64}$/.test(installedSha256)))
    throw new Error('Use --installed-catalog with --installed-catalog-sha256 from the confirmed active host.');
  const promotions = new Map<string, string>();
  for (const value of values.promote ?? []) {
    const match = /^([a-z0-9]+(?:-[a-z0-9]+)*)=([a-f0-9]{64})$/.exec(value);
    if (!match || promotions.has(match[1])) throw new Error('Use --promote SONG=SOURCE_SHA256 once per named song.');
    promotions.set(match[1], match[2]);
  }
  return { kind: 'preflight', origin, candidate, promotions, candidateCatalog: resolve(values.catalog),
    installedCatalog: installedPath && installedSha256 ? { path: resolve(installedPath), sha256: installedSha256 } : undefined,
    caFile: values['ca-file'] } as const;
}

async function catalogAt(path: string) {
  try { return await readSongCatalog(path); }
  catch (error) {
    const message = error instanceof Error ? error.message : 'Catalog validation failed.';
    throw new PreflightFailure('blocked', 'INVALID_CATALOG', message, 'Supply the complete validated song catalog.');
  }
}

async function confirmedCatalog(options: { path: string; sha256: string }) {
  const installed = await catalogAt(options.path);
  const manifest = installed.files.get('catalog.json');
  if (manifest === undefined) throw new Error('Validated installed catalog is missing its manifest.');
  const actual = hash(manifest);
  if (actual !== options.sha256) throw new PreflightFailure('blocked', 'INSTALLED_CATALOG_MISMATCH',
    `Supplied installed catalog is ${actual}, confirmed host catalog is ${options.sha256}.`,
    'Use a copy of the confirmed active host catalog and its independently read catalog.json SHA-256.');
  return installed;
}

const git = (args: string[]) => execFileSync('git', ['--no-replace-objects', ...args], { cwd: root, maxBuffer: 8 * 1024 * 1024,
  stdio: ['ignore', 'pipe', 'pipe'] });

async function canonicalChart(revision: string, id: string, expected: string) {
  let source: Buffer;
  try { source = git(['cat-file', 'blob', `${revision}:songs/${id}.musicxml`]); }
  catch { return { code: 'CANONICAL_CHART_MISSING', message: `${id} has no committed MusicXML at ${revision}.` }; }
  const actual = hash(source);
  if (actual !== expected)
    return { code: 'CANONICAL_CHART_MISMATCH', message: `${id} canonical source is ${actual}, requested ${expected}.` };
  try {
    const { song } = await readMusicXmlSong(source.toString('utf8'));
    if (song.id !== id) throw new Error('The MusicXML names another song.');
    compiledProgramBytes(song);
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'MusicXML compilation failed.';
    return { code: 'CHART_NOT_EXECUTABLE', message: `${id} canonical source ${actual} cannot be encoded for native playback. ${detail}` };
  }
}

type TargetChart = { sourceSha256: string; packageDigest: string };

async function targetReadback(input: { origin: string; caFile?: string }) {
  try {
    const client = await createSessionClient({
      ...input, tokenFile: process.env.SHOW_TOOLS_DESK_TOKEN_FILE ?? join(homedir(), '.config', 'show-tools', 'desk-token'),
    });
    const [status, choices, servedBuild] = await Promise.all([client.releaseStatus(), client.songs(), client.servedBuild()]);
    const charts = new Map<string, TargetChart>();
    for (const { id, packageDigest } of choices) {
      if (charts.has(id)) throw new Error(`Desk returned duplicate song ID ${id}.`);
      const chart = await client.readChart(id);
      if (chart.songId !== id || hash(chart.musicXml) !== chart.chartVersion)
        throw new Error(`Desk chart identity for ${id} differs from its MusicXML bytes.`);
      charts.set(id, { sourceSha256: chart.chartVersion, packageDigest });
    }
    const observed = status.chartVersion === undefined ? await client.observeLoadedChart() : null;
    const [after, finalChoices] = await Promise.all([client.releaseStatus(), client.songs()]);
    if (status.serverEpoch !== after.serverEpoch || JSON.stringify(choices) !== JSON.stringify(finalChoices))
      throw new Error('Desk restarted or chart choices changed during readback.');
    if (!charts.has(after.song.id)) throw new Error('Loaded song is absent from the installed song list.');
    const sameSong = observed?.view.serverEpoch === after.serverEpoch && observed.view.song.id === after.song.id
      && observed.view.song.compiled?.source.digest === after.song.compiled?.source.digest;
    return { status: after, charts, servedBuild, loadedSha256: after.chartVersion ?? (sameSong ? observed.chartVersion : undefined) };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Desk readback failed.';
    throw new PreflightFailure('needs-chief', 'DESK_READBACK_FAILED', message,
      'Verify the confirmed Desk origin, TLS trust, private token file, and readback availability. Rerun the preflight.');
  }
}

type Finding = { status: 'blocked' | 'needs-chief'; code: string; message: string };

async function preflight(input: Extract<ReturnType<typeof options>, { kind: 'preflight' }>) {
  let candidateTree: string;
  try {
    if (git(['cat-file', '-t', input.candidate]).toString('utf8').trim() !== 'commit')
      throw new Error('Candidate must be a commit');
    candidateTree = git(['rev-parse', `${input.candidate}^{tree}`]).toString('utf8').trim();
  }
  catch {
    throw new PreflightFailure('needs-chief', 'CANDIDATE_UNAVAILABLE', `Cannot read candidate commit ${input.candidate}.`,
      'Fetch the exact candidate commit into the checkout and rerun preflight.');
  }
  const [candidate, target, installed] = await Promise.all([
    catalogAt(input.candidateCatalog), targetReadback(input),
    input.installedCatalog === undefined ? undefined : confirmedCatalog(input.installedCatalog),
  ]);
  const candidateById = new Map(candidate.catalog.entries.map(entry => [entry.id, entry]));
  const installedById = new Map(installed?.catalog.entries.map(entry => [entry.id, entry]));
  const ids = [...new Set([...target.charts.keys(), ...candidateById.keys(), ...input.promotions.keys()])].sort();
  const findings: Finding[] = [];
  const songs = [];
  for (const id of ids) {
    const current = target.charts.get(id);
    const candidateSha256 = candidateById.get(id)?.files['source.musicxml'] ?? null;
    const requestedSha256 = input.promotions.get(id);
    const installedRow = installedById.get(id);
    const installedSha256 = installedRow?.files['source.musicxml'] ?? null;
    const override = current === undefined || installedRow === undefined ? 'unknown'
      : current.sourceSha256 !== installedSha256 ? 'present'
      : current.packageDigest === installedRow.packageDigest ? 'absent' : 'unknown';

    if (!current || !candidateSha256) {
      findings.push({ status: 'blocked', code: 'SONG_MISSING', message: `${id} installed source is ${current?.sourceSha256 ?? 'missing'}, candidate source is ${candidateSha256 ?? 'missing'}.` });
    }
    if (requestedSha256 !== undefined) {
      const canonical = await canonicalChart(input.candidate, id, requestedSha256);
      if (canonical) findings.push({ status: 'blocked', ...canonical });
      if (candidateSha256 && candidateSha256 !== requestedSha256)
        findings.push({ status: 'blocked', code: 'PROMOTION_MISMATCH', message: `${id} candidate source is ${candidateSha256}, requested ${requestedSha256}.` });
      if (current && current.sourceSha256 !== requestedSha256 && override !== 'absent') {
        findings.push({ status: override === 'present' ? 'blocked' : 'needs-chief',
          code: override === 'present' ? 'PROMOTION_SHADOWED' : 'OVERRIDE_READBACK_REQUIRED',
          message: `${id} effective source is ${current.sourceSha256}, requested ${requestedSha256}. ` +
            (override === 'present' ? 'A persisted override would shadow the candidate.' : 'Desk readback has not established whether a persisted override would shadow the candidate.') });
      }
    } else if (current && candidateSha256 && current.sourceSha256 !== candidateSha256) {
      findings.push({ status: 'blocked', code: 'PRESERVE_MISMATCH',
        message: `${id} effective installed source is ${current.sourceSha256}, candidate source is ${candidateSha256}.` });
    }
    const candidateNextLoadSha256 = override === 'present' ? current?.sourceSha256 ?? null
      : override === 'absent' || current?.sourceSha256 === candidateSha256 ? candidateSha256 : null;
    songs.push({ id, intent: requestedSha256 === undefined ? 'preserve' : 'promote', requestedSha256: requestedSha256 ?? null,
      installedSha256, effectiveSha256: current?.sourceSha256 ?? null, candidateSha256, candidateNextLoadSha256, override,
      candidateExecutable: candidate.sources.get(id)?.executable ?? null });
  }
  const { status } = target;
  const nextLoadSha256 = target.charts.get(status.song.id)?.sourceSha256 ?? null;
  const loaded = { songId: status.song.id, sourceSha256: target.loadedSha256 ?? null,
    compiledSourceDigest: status.song.compiled?.source.digest ?? null, nextLoadSha256,
    comparison: target.loadedSha256 === undefined || nextLoadSha256 === null ? 'unavailable'
      : target.loadedSha256 === nextLoadSha256 ? 'match' : 'different' };
  const catalogBytes = candidate.files.get('catalog.json');
  if (catalogBytes === undefined) throw new Error('Validated catalog is missing its manifest');
  return { schemaVersion: 1, scope: 'catalog-preflight', candidateBuildProvenance: 'unchecked',
    target: input.origin, serverEpoch: status.serverEpoch, audio: status.audio.kind,
    confirmedInstalledCatalogSha256: input.installedCatalog?.sha256 ?? null,
    servedBuild: target.servedBuild, candidate: input.candidate, candidateTree, catalogSha256: hash(catalogBytes), loaded, songs, findings };
}

async function run(args: string[]) {
  const json = args.includes('--json');
  let input: ReturnType<typeof options>;
  try { input = options(args); }
  catch (error) {
    const failure = productFailure({ code: 'PREFLIGHT_ARGUMENTS', message: error instanceof Error ? error.message : 'Invalid arguments.',
      nextSteps: ['Run the preflight with --help for its required inputs.'], locations: [] });
    (json ? process.stdout : process.stderr).write(formatCommandFailure(failure, json ? 'json' : 'human'));
    return commandFailureExitCode(failure);
  }
  if (input.kind === 'help') { process.stdout.write(usage); return 0; }
  try {
    const report = await preflight(input);
    if (report.findings.length) {
      const first = report.findings.find(finding => finding.status === 'blocked') ?? report.findings[0];
      const failure = (first.status === 'blocked' ? productFailure : chiefHandoff)({
        code: first.code, message: report.findings.map(finding => finding.message).join(' '), locations: [],
        nextSteps: [first.status === 'blocked'
          ? 'Correct the candidate catalog or supply the approved canonical promotion. Resolve override conflicts separately.'
          : 'Read the active host catalog.json SHA-256 and compare its catalog with --installed-catalog and --installed-catalog-sha256.'],
      });
      if (json) process.stdout.write(JSON.stringify({ ...report, ...failure }) + '\n');
      else process.stderr.write(formatCommandFailure(failure, 'human'));
      return commandFailureExitCode(failure);
    }
    if (json) process.stdout.write(JSON.stringify({ status: 'passed', ...report }) + '\n');
    else {
      process.stdout.write(`Catalog preflight passed for ${report.target}, candidate ${report.candidate}. Candidate build provenance is unchecked.\n`);
      process.stdout.write(`Served build ${report.servedBuild?.revision ?? 'unavailable'}.\n`);
      process.stdout.write(`Loaded ${report.loaded.songId}, MusicXML SHA-256 ${report.loaded.sourceSha256 ?? 'unavailable'}, compiled source digest ${report.loaded.compiledSourceDigest ?? 'unavailable'}. Effective next load ${report.loaded.nextLoadSha256 ?? 'unavailable'}. Comparison ${report.loaded.comparison}.\n`);
      for (const song of report.songs)
        process.stdout.write(`${song.id} ${song.intent} | effective ${song.effectiveSha256} | candidate ${song.candidateSha256} | override ${song.override}\n`);
    }
    return 0;
  } catch (error) {
    const known = error instanceof PreflightFailure ? error : new PreflightFailure('needs-chief', 'PREFLIGHT_FAILED',
      'The release preflight could not complete.', 'Review the preflight inputs and runtime, then rerun.');
    const failure = (known.status === 'blocked' ? productFailure : chiefHandoff)({
      code: known.code, message: known.message, nextSteps: [known.nextStep], locations: [],
    });
    (json ? process.stdout : process.stderr).write(formatCommandFailure(failure, json ? 'json' : 'human'));
    return commandFailureExitCode(failure);
  }
}

process.exitCode = await run(process.argv.slice(2));
