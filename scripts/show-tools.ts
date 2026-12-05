import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { SONGS } from '../songs/index.js';
import { chiefHandoff, commandFailureExitCode, formatCommandFailure, parseCommandFailure } from './lib/command-diagnostics.js';

export const HELP = `Usage: show-tools chart COMMAND
       show-tools ui <preview|live|status|stop|shutdown|gc>
       show-tools songs
       show-tools scenes COMMAND --database ABSOLUTE_SQLITE_PATH
       show-tools session <install|start|stop|status|audio> [--profile FILE]
       show-tools peripheral connect --config FILE

Commands:
  chart          Fetch, compile, and inspect mapped performance charts
  ui             Manage stable live and worktree preview origins
  session        Manage the persistent web desk and optional native audio
  peripheral     Connect the local I-PAC to the enabled hardware instrument
  scenes         Save and inspect shared scene timelines without starting services
  songs          List song slugs and 1-indexed set-list numbers

Options:
  -h, --help     Show help without starting services
`;

class UsageError extends Error {}

export async function main(args = process.argv.slice(2)) {
  try {
    if (args[0] === 'scenes') {
      process.exitCode = await (await import('./scene-authoring.js')).runSceneAuthoringCli(args.slice(1));
      return;
    }
    if (args[0] === 'ui') {
      await (await import('../lib/ui-host/cli.js')).runUiCli(args.slice(1));
      return;
    }
    if (args[0] === 'peripheral') {
      await (await import('../lib/peripherals/bridge-cli.js')).runPeripheralCli(args.slice(1));
      return;
    }
    if (args[0] === 'session') {
      await (await import('../lib/remote-performance/session-cli.js')).runSessionCli(args.slice(1));
      return;
    }
    if (args[0] === 'chart') {
      const json = args.includes('--json'), output: string[] = [];
      try {
        await (await import('./chart-compiler.js')).runChartCompiler(args.slice(1).filter(argument => argument !== '--json'), message => { output.push(message); });
        process.stdout.write(output.join(''));
      } catch (error) {
        let failure;
        try { failure = parseCommandFailure(error); }
        catch {
          failure = chiefHandoff({ code: 'CHART_COMMAND_FAILED', message: 'The chart command encountered an unexpected tooling failure.',
            nextSteps: ['Hand the command and its inputs to Chief to diagnose the tooling failure. Keep the product gate blocked until verification succeeds.'], locations: [] });
        }
        (json ? process.stdout : process.stderr).write(formatCommandFailure(failure, json ? 'json' : 'human'));
        process.exitCode = commandFailureExitCode(failure);
      }
      return;
    }
    if (args.length === 0 || args.includes('--help') || args.includes('-h')) { process.stdout.write(HELP); return; }
    if (args[0] === 'songs' && args.length === 1) { process.stdout.write(SONGS.map((song, index) => `${index + 1}  ${song.id}  ${song.title.replace(/^\d+ · /, '')}`).join('\n') + '\n'); return; }
    throw new UsageError(`Unknown command: ${args[0]}. Run show-tools --help.`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = error instanceof UsageError ? 2 : 1;
  }
}

if (process.argv[1] && realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url))) await main();
