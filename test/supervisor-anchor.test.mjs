import assert from 'node:assert/strict';
import test from 'node:test';
import { nearestAnchor, selectAnchoredSession } from '../scripts/supervisor-anchor.mjs';
import { inspectProcess } from '../scripts/supervisor-process.mjs';

const row = (pid, parentPid, command) => ({ pid, parentPid, command, startIdentity: `start:${pid}` });

test('inspectProcess reports the actual parent of the CLI process', () => {
  assert.equal(inspectProcess(process.pid)?.parentPid, process.ppid);
});

test('nearest anchor crosses shell and npm wrappers but never searches beyond a nested agent', () => {
  const rows = [row(3, 1, 'pi'), row(4, 3, 'node /app/subagent.mjs'), row(5, 4, '/bin/bash -c command'),
    row(6, 5, '/bin/node /lib/npm-cli.js exec browser-tools'), row(7, 6, 'node /app/browser-tools.mjs')];
  const nested = nearestAnchor(7, rows);
  assert.deepEqual(nested, { pid: 4, startIdentity: 'start:4' });
  const sessions = [{ id: 'parent', anchor: { pid: 3, startIdentity: 'start:3' } }];
  assert.equal(selectAnchoredSession(nested, sessions), null);
  sessions.push({ id: 'nested', anchor: nested });
  assert.equal(selectAnchoredSession(nested, sessions), 'nested');
  assert.equal(selectAnchoredSession({ ...nested, startIdentity: 'reused-pid' }, sessions), null);
  assert.throws(() => selectAnchoredSession(nested, [...sessions, { id: 'second', anchor: nested }]), /Multiple sessions/);
});

test('anchor discovery stops at shared terminal infrastructure and incomplete process trees', () => {
  const rows = [row(3, 1, 'pi'), row(4, 3, 'tmux: server'), row(5, 4, '-zsh'), row(6, 5, 'browser-tools')];
  assert.equal(nearestAnchor(6, rows), null);
  assert.equal(nearestAnchor(6, rows.filter(({ pid }) => pid !== 5)), null);
});
