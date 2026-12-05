import { basename } from 'node:path';
import { processSnapshot } from './supervisor-process.mjs';

const wrappers = new Set(['ash', 'bash', 'dash', 'fish', 'ksh', 'sh', 'tcsh', 'zsh', 'env', 'npm', 'npx', 'pnpm', 'yarn']);
const shared = /^(?:sshd(?:-session)?|login|tmux(?::.*)?|screen|systemd|launchd|Terminal|iTerm2|gnome-terminal-server|konsole)$/;

function role(row) {
  const [executable = '', script = ''] = row.argv ?? row.command.trim().split(/\s+/);
  const name = basename(executable).replace(/^-/, '');
  if (!name || shared.test(name)) return 'boundary';
  if (wrappers.has(name)) return 'wrapper';
  if ((name === 'node' || name === 'nodejs') && /^(?:npm-cli|npx-cli|pnpm|yarn)\.(?:c?js|mjs)$/.test(basename(script))) return 'wrapper';
  // Unknown interpreter processes can be agents too. Never search past one.
  return 'anchor';
}

export function nearestAnchor(clientPid, rows = processSnapshot()) {
  const processes = new Map(rows.map((row) => [row.pid, row]));
  let pid = processes.get(clientPid)?.parentPid;
  const visited = new Set([clientPid]);
  while (pid > 1 && !visited.has(pid)) {
    visited.add(pid);
    const row = processes.get(pid);
    if (!row?.startIdentity) break;
    const kind = role(row);
    if (kind === 'boundary') break;
    if (kind === 'anchor') return { pid, startIdentity: row.startIdentity };
    pid = row.parentPid;
  }
  return null;
}

export function selectAnchoredSession(anchor, records) {
  const matches = anchor ? [...records].filter((record) => !record.pooled && record.anchor?.pid === anchor.pid &&
    record.anchor.startIdentity === anchor.startIdentity) : [];
  if (matches.length > 1) throw new Error('Multiple sessions for this anchor; select with --session or BROWSER_TOOLS_SESSION.');
  return matches[0]?.id ?? null;
}
