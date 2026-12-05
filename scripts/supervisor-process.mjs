import { execFileSync } from 'node:child_process';
import { readFileSync, readlinkSync } from 'node:fs';

const psEnv = { ...process.env, LC_ALL: 'C', LANG: 'C', TZ: 'UTC' };
const bootId = process.platform === 'linux' ? readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() : null;

export function processSnapshot() {
  const output = execFileSync('/bin/ps', ['-axww', '-o', 'pid=,ppid=,uid=,state=,lstart=,command='], {
    env: psEnv, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
  });
  const rows = [];
  for (const line of output.split('\n')) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})\s+(.*)$/);
    if (!match) continue;
    const [, pidText, parentText, uidText, state, started, command] = match;
    if (Number(uidText) !== process.getuid() || state.startsWith('Z')) continue;
    const pid = Number(pidText);
    const current = bootId ? linuxIdentity(pid) : { pid, parentPid: Number(parentText), startIdentity: started.replace(/\s+/g, ' '), command, argv: null };
    if (current) rows.push(current);
  }
  return rows;
}

function linuxIdentity(pid) {
  const stat = () => readFileSync(`/proc/${pid}/stat`, 'utf8');
  const fields = (data) => data.slice(data.lastIndexOf(')') + 2).split(' ');
  try {
    const [state, ...initial] = fields(stat());
    const text = readFileSync(`/proc/${pid}/cmdline`, 'utf8');
    const argv = text ? text.replace(/\0$/, '').split('\0') : [];
    let flattened = false;
    if (argv.length === 1 && argv[0].includes(' --')) {
      let executable;
      try { executable = readlinkSync(`/proc/${pid}/exe`); }
      catch (error) { if (!['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes(error.code)) throw error; }
      flattened = isFlattenedCommand(argv, executable);
    }
    const [afterState, ...after] = fields(stat());
    if (state === 'Z' || afterState === 'Z' || initial[18] !== after[18]) return null;
    return { pid, parentPid: Number(after[0]), groupId: Number(after[1]), sessionId: Number(after[2]),
      startIdentity: `${bootId}:${after[18]}`, argv: flattened ? null : argv, flattened, command: argv.join(' ') };
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ESRCH') return null;
    if (error.code === 'EACCES' || error.code === 'EPERM') return { pid, startIdentity: null, argv: null, command: '' };
    throw error;
  }
}

// Chromium on Linux, whether Snap, Playwright or a distro build, can rewrite its
// cmdline as one space-joined string. Accept that representation only when the
// kernel's executable path is exactly its prefix.
export function isFlattenedCommand(argv, executable) {
  return argv.length === 1 && typeof executable === 'string' && executable.startsWith('/')
    && !executable.endsWith(' (deleted)') && argv[0].startsWith(`${executable} --`);
}

export function inspectProcess(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) throw new TypeError('Invalid process PID');
  return bootId ? linuxIdentity(pid) : processSnapshot().find((row) => row.pid === pid) ?? null;
}

export function launchMarker(id) {
  return `--browser-tools-supervisor-launch=${id}`;
}

export function hasLaunchArguments(record, process) {
  if (typeof record.id !== 'string' || record.marker !== launchMarker(record.id)) return false;
  const helper = process.argv ? process.argv.slice(1).some((arg) => arg.startsWith('--type=')) : /(?:^|\s)--type=/.test(process.command ?? '');
  // NSWorkspace's osascript helper receives Chrome's entire argument list.
  // Its argv can veto profile cleanup, but can never establish browser identity.
  const workspaceHelper = process.argv
    ? /(?:^|\/)osascript$/.test(process.argv[0] ?? '')
    : /^(?:\S*\/)?osascript(?:\s|$)/.test(process.command ?? '');
  return !helper && !workspaceHelper && hasArguments(process, [`--remote-debugging-port=${record.port}`, `--user-data-dir=${record.userDataDir}`, record.marker]);
}

export function usesLaunchProfile(record, process) {
  return hasArguments(process, [`--user-data-dir=${record.userDataDir}`]);
}

function hasArguments({ argv, command }, required) {
  if (argv) return required.every((arg) => argv.slice(1).includes(arg));
  if (!command) return false;
  return required.every((arg) => {
    const index = command.indexOf(` ${arg}`);
    const tail = command.slice(index + arg.length + 1);
    return index >= 0 && (tail === '' || tail.startsWith(' --'));
  });
}

export function signalJournaledProcess(record, signal, { detachedGroup = false } = {}) {
  const current = inspectProcess(record.pid);
  if (!current) return false;
  if (!record.startIdentity || !current.startIdentity) throw new Error('Cannot verify process start identity');
  if (record.startIdentity !== current.startIdentity) return false;
  if (!hasLaunchArguments(record, current)) {
    throw Object.assign(new Error('Process no longer matches launch arguments'), { code: 'ERR_LAUNCH_ARGUMENTS' });
  }
  // Only signal a group led by the verified process in its own session. An
  // inherited/shared group, or the absence of Linux group evidence, gets PID-only shutdown.
  const target = detachedGroup && current.groupId === record.pid && current.sessionId === record.pid ? -record.pid : record.pid;
  try { process.kill(target, signal); } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
  return true;
}
