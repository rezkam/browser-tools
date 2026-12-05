import { parseArgs } from 'node:util';
import { startSession, stopSession } from './session.mjs';
import { supervisorSocketPath } from './supervisor-ipc.mjs';
import { recoverStreamSupervisorRequest, recoverSupervisorRequest } from './supervisor-startup.mjs';

export async function resolveCliSession() {
  const { id } = await recoverSupervisorRequest(supervisorSocketPath(), 'browser.resolve', { cliPid: process.pid }).catch((error) => {
    if (['ENOENT', 'ECONNREFUSED'].includes(error.code)) return { id: null };
    throw error;
  });
  if (!id) throw new Error('No browser for this process anchor. Run browser-tools start or select one with --session or BROWSER_TOOLS_SESSION.');
  return id;
}

export async function runSessionCommand([command, ...args], { explicitSession = false } = {}) {
  const usage = 'Usage: browser-tools session start [--headless] [--anchor-pid <pid>] [--idle <seconds>] [--profile <name> | --task <name>] [--sync] [--include-google] [--extension-debugging] [--extension <directory>] | status [<id> | --stream] | stop [<id> | --all] [--clean] | gc | endpoint';
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) { console.log(usage); return; }
  if (command === 'stop') {
    const flag = args.indexOf('--status');
    const separator = args.indexOf('--');
    if (flag >= 0 && (separator < 0 || flag < separator)) {
      // The status parser rejects destructive flags rather than dispatching a stop.
      return runSessionCommand(['status', ...args.slice(0, flag), ...args.slice(flag + 1)], { explicitSession });
    }
  }
  const browserId = process.env.BROWSER_TOOLS_BROWSER || undefined;
  const sessionId = process.env.BROWSER_TOOLS_SESSION || undefined;
  function sessionSelector(positionals) {
    if (positionals.length > 1) throw new Error(usage);
    if (explicitSession && positionals.length && positionals[0] !== sessionId) {
      throw new Error('Conflicting positional session ID and --session');
    }
    return positionals[0] ?? sessionId;
  }
  if (browserId && !['status', 'endpoint', 'stop'].includes(command)) throw new Error('--browser is not supported for this command');
  if (command === 'status') {
    const { values, positionals } = parseArgs({ args, allowPositionals: true,
      options: { json: { type: 'boolean' }, stream: { type: 'boolean' } } });
    const selected = sessionSelector(positionals);
    if (values.stream) {
      if (positionals.length || browserId || process.env.BROWSER_TOOLS_SESSION || values.json) {
        throw new Error('Use --stream for global status without a session, --browser or --json');
      }
      const write = (value) => new Promise((resolve, reject) => {
        process.stdout.write(`${JSON.stringify(value)}\n`, (error) => error ? reject(error) : resolve());
      });
      let seen = 0;
      const { count } = await recoverStreamSupervisorRequest(supervisorSocketPath(), 'daemon.statusStream', {}, {
        async onItem(session) { await write({ session }); seen++; },
      }).catch((error) => {
        if (seen === 0 && ['ENOENT', 'ECONNREFUSED'].includes(error.code)) return { count: 0 };
        throw error;
      });
      if (count !== seen) throw new Error('Incomplete supervisor status stream');
      await write({ count });
      return;
    }
    const id = selected ?? (browserId ? await resolveCliSession() : undefined);
    const path = supervisorSocketPath();
    if (id !== undefined) {
      console.log(JSON.stringify(await recoverSupervisorRequest(path, 'browser.status', { id, browserId }), null, 2));
    } else {
      const { sessions } = await recoverSupervisorRequest(path, 'daemon.status').catch((error) => {
        if (['ENOENT', 'ECONNREFUSED'].includes(error.code)) return { sessions: [] };
        throw error;
      });
      console.log(JSON.stringify(sessions, null, 2));
    }
    return;
  }
  if (command === 'endpoint') {
    if (args.length) throw new Error('Usage: browser-tools endpoint [--session <id>]');
    const id = process.env.BROWSER_TOOLS_SESSION || await resolveCliSession();
    console.log(await recoverSupervisorRequest(supervisorSocketPath(), 'browser.publishEndpoint', { id, browserId }));
    return;
  }
  if (command === 'gc' && args.length === 0) {
    console.log(JSON.stringify(await recoverSupervisorRequest(supervisorSocketPath(), 'browser.gc')));
    return;
  }
  if (command === 'stop') {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { clean: { type: 'boolean' }, all: { type: 'boolean' } } });
    if (values.all) {
      if (positionals.length || explicitSession || values.clean || browserId) {
        throw new Error('Use --all without a session ID, --session, --browser, or --clean');
      }
      console.log(JSON.stringify(await recoverSupervisorRequest(supervisorSocketPath(), 'browser.stopAll', {}, { timeoutMs: 65_000 })));
      return;
    }
    const id = sessionSelector(positionals) ?? await resolveCliSession();
    console.log(JSON.stringify(await stopSession(id, { clean: values.clean, browserId })));
    return;
  }
  if (command !== 'start') throw new Error(usage);
  const { values } = parseArgs({ args, options: {
    headless: { type: 'boolean' }, 'anchor-pid': { type: 'string' }, idle: { type: 'string' }, 'idle-ms': { type: 'string' },
    'extension-debugging': { type: 'boolean' }, extension: { type: 'string', multiple: true },
    profile: { type: 'string' }, task: { type: 'string' }, 'include-google': { type: 'boolean' }, sync: { type: 'boolean' },
  } });
  function integer(key, minimum, fallback) {
    const value = values[key];
    if (value === undefined) return fallback;
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < minimum) {
      throw new Error(`Invalid --${key}`);
    }
    return Number(value);
  }
  if (values.idle !== undefined && values['idle-ms'] !== undefined) throw new Error('Use either --idle or --idle-ms');
  const seconds = integer('idle', 1);
  const idleMs = seconds === undefined ? integer('idle-ms', 1) : seconds * 1000;
  if (idleMs !== undefined && !Number.isSafeInteger(idleMs)) throw new Error('Invalid --idle');
  const { id, browserId: startedBrowserId, pid, port, userDataDir, extensions } = await startSession({
    sessionId: process.env.BROWSER_TOOLS_SESSION || undefined,
    headless: Boolean(values.headless), anchorPid: integer('anchor-pid', 2, null), cliPid: process.pid, idleMs,
    extensionDebugging: Boolean(values['extension-debugging']), extensions: values.extension,
    profileName: values.profile, taskName: values.task, includeGoogle: values['include-google'], forceProfileSync: values.sync,
  });
  console.log(JSON.stringify({ id, browserId: startedBrowserId, pid, port, userDataDir, extensions }));
}