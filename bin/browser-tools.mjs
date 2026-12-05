#!/usr/bin/env node
/**
 * `browser-tools` CLI dispatcher.
 *
 * This is packaging only: it does not reimplement browser lifecycle, profile, or safety
 * logic. It resolves a subcommand to the matching script under scripts/ and runs it exactly
 * as it would run from the skill (`scripts/<name>.mjs [args]`), forwarding argv and exit code.
 *
 * Usage:
 *   browser-tools start [--task <task>] [--profile <name>] [--headless] [--sync]
 *   browser-tools status [--session <id>] [--json]
 *   browser-tools stop [--session <id> | --all] [--clean]
 *   browser-tools gc
 *   browser-tools nav <url> [--new] [--viewport <w>x<h> [--mobile] [--scale <n>]] [--port <n>]
 *   browser-tools eval '<javascript>' [--viewport <w>x<h> [--mobile] [--scale <n>]] [--port <n>]
 *   browser-tools screenshot [--full | --selector <css>] [--viewport <w>x<h> [--mobile] [--scale <n>]] [--port <n>]
 *   browser-tools record-gif start|status|stop [options]
 *   browser-tools review-gif <meaningful.gif> [options]
 *   browser-tools record-har start|status|stop [options]
 *   browser-tools extract-har <capture.har> [options]
 *   browser-tools record-cdp start|status|stop [options]
 *   browser-tools cdp call <Domain.method> [options]
 *   browser-tools pick "<instruction>" [--port <n>]
 *   browser-tools scrape-page [--port <n>]
 *   browser-tools extract-article [--chars <n>] [--port <n>]
 *   browser-tools extensions load|update <trusted-unpacked-directory> [--port <n>]
 *   browser-tools config profiles|active-profiles|task-profile ...
 *   browser-tools daemon run|start|status|stop
 *   browser-tools session start|stop
 *   browser-tools serve [--max-tabs <n>] [--tab-seconds <n>] [--headless] [--proxy-server <url>] [--no-sandbox] [--until-stdin-closes]
 */

import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPTS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts');

// Maps each CLI subcommand to the existing script it dispatches to unchanged.
const COMMANDS = {
  start: 'session-cli.mjs',
  status: 'session-cli.mjs',
  stop: 'session-cli.mjs',
  nav: 'nav.mjs',
  eval: 'eval.mjs',
  screenshot: 'screenshot.mjs',
  'record-gif': 'supervisor-recorders.mjs',
  'review-gif': 'review-gif.mjs',
  'record-har': 'supervisor-recorders.mjs',
  'extract-har': 'extract-har.mjs',
  'record-cdp': 'supervisor-recorders.mjs',
  cdp: 'cdp.mjs',
  pick: 'pick.mjs',
  'scrape-page': 'scrape-page.mjs',
  'extract-article': 'extract-article.mjs',
  extensions: 'extensions.mjs',
  config: 'config.mjs',
  serve: 'serve.mjs',
  daemon: 'daemon.mjs',
  session: 'session-cli.mjs',
  gc: 'session-cli.mjs',
  endpoint: 'session-cli.mjs',
};

function printUsage() {
  console.error(`Usage: browser-tools <command> [args]

Commands:
${Object.keys(COMMANDS).map((name) => `  ${name}`).join('\n')}

Each command forwards its arguments to the matching browser-tools script.
See the package README or SKILL.md for the full flag reference per command.`);
}

const [, , command, ...commandArgs] = process.argv;
let rest = commandArgs;

if (!command || command === '--help' || command === '-h') {
  printUsage();
  process.exit(command ? 0 : 1);
}

const scriptFile = COMMANDS[command];
if (!scriptFile) {
  console.error(`✗ Unknown command: ${command}`);
  printUsage();
  process.exit(1);
}

const recording = ['record-har', 'record-cdp', 'record-gif'].includes(command);
const pageCommand = ['nav', 'eval', 'screenshot', 'pick', 'cdp', 'scrape-page', 'extract-article', 'extensions'].includes(command);
const supervisedLifecycle = ['gc', 'endpoint', 'start', 'status', 'stop'].includes(command);
let explicitSession = false;
if (recording && (!['start', 'stop', 'status'].includes(rest[0]) || rest.includes('--help') || rest.includes('-h'))) {
  console.error(`Usage: browser-tools ${command} start --output <path> [options] | status [--json] | stop\nSelect a supervised browser with --session <id> and optionally --browser <id>.`);
  process.exit(rest.includes('--help') || rest.includes('-h') ? 0 : 1);
}
if (recording || supervisedLifecycle || pageCommand) {
  const end = rest.indexOf('--');
  const boundary = end < 0 ? rest.length : end;
  const filtered = [];
  let deprecated = Boolean(process.env.BROWSER_TOOLS_OWNER_TOKEN);
  for (let i = 0; i < boundary; i++) {
    const arg = rest[i];
    if (/^--(?:session|browser|port|owner-token|owner-id|agent-id)(?:=|$)/.test(arg)) {
      const equals = arg.indexOf('=');
      const flag = equals < 0 ? arg : arg.slice(0, equals);
      const value = equals < 0 ? (i + 1 < boundary ? rest[++i] : '') : arg.slice(equals + 1);
      if (!value || value.startsWith('--')) {
        console.error(`Missing value for ${flag}`);
        process.exit(1);
      }
      if (flag === '--session') {
        process.env.BROWSER_TOOLS_SESSION = value;
        explicitSession = true;
      } else if (flag === '--browser') process.env.BROWSER_TOOLS_BROWSER = value;
      else deprecated = true;
    } else filtered.push(arg);
  }
  rest = [...filtered, ...rest.slice(boundary)];
  if (deprecated) console.error('Deprecated port and owner options are ignored by the supervisor. Use a session ID.');
  const pageHelp = ['cdp', 'extensions'].includes(command) && (!rest.length || ['--help', '-h'].includes(rest[0]));
  if (!process.env.BROWSER_TOOLS_SESSION && (recording || (pageCommand && !pageHelp))) {
    try {
      process.env.BROWSER_TOOLS_SESSION = await (await import('../scripts/session-cli.mjs')).resolveCliSession();
    } catch (error) {
      console.error(error.message);
      process.exit(1);
    }
  }
}
if (recording) {
  try {
    const { supervisorSocketPath } = await import('../scripts/supervisor-ipc.mjs');
    const { recoverSupervisorRequest } = await import('../scripts/supervisor-startup.mjs');
    const [action, ...args] = rest;
    const report = await recoverSupervisorRequest(supervisorSocketPath(), `recording.${action}`, {
      id: process.env.BROWSER_TOOLS_SESSION, browserId: process.env.BROWSER_TOOLS_BROWSER || undefined, kind: command.slice(7), args, cwd: process.cwd(),
    }, { timeoutMs: 65_000 });
    console.log(action === 'stop' ? report.output : JSON.stringify(report, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
} else if (supervisedLifecycle || ['daemon', 'session', 'serve'].includes(command)) {
  try {
    if (command === 'daemon') await (await import('../scripts/daemon.mjs')).runDaemonCommand(rest);
    else if (command === 'session' || supervisedLifecycle) {
      await (await import('../scripts/session-cli.mjs')).runSessionCommand(supervisedLifecycle ? [command, ...rest] : rest, { explicitSession });
    }
    else await (await import('../scripts/serve.mjs')).runServe(rest);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
} else {
  const result = spawnSync(process.execPath, [join(SCRIPTS_DIR, scriptFile), ...rest], { stdio: 'inherit' });
  if (result.error) {
    console.error(`✗ Failed to run ${command}: ${result.error.message}`);
    process.exit(1);
  }
  process.exit(result.status ?? 1);
}
