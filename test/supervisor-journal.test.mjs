import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { openLaunchJournal, matchJournaledLaunch } from '../scripts/supervisor-journal.mjs';
import { processSnapshot, inspectProcess, hasLaunchArguments, isFlattenedCommand, launchMarker, signalJournaledProcess, usesLaunchProfile } from '../scripts/supervisor-process.mjs';

const journalUrl = new URL('../scripts/supervisor-journal.mjs', import.meta.url).href;
const processUrl = new URL('../scripts/supervisor-process.mjs', import.meta.url).href;

test('Linux process titles cannot supply separate launch or profile arguments', { skip: process.platform !== 'linux', timeout: 5000 }, async (t) => {
  const record = { id: 'title-fixture', marker: launchMarker('title-fixture'), port: 29229, userDataDir: '/fixture/Chrome Profile' };
  const title = `fixture --remote-debugging-port=${record.port} --user-data-dir=${record.userDataDir} ${record.marker}`;
  const child = spawn(process.execPath, ['-e', `process.title = ${JSON.stringify(title)};
    process.stdout.write('ready'); setInterval(() => {}, 60000);`, '--', 'x'.repeat(title.length)], { stdio: ['ignore', 'pipe', 'ignore'] });
  const exited = once(child, 'exit');
  t.after(async () => { child.kill(); await exited; });
  assert.equal(String((await once(child.stdout, 'data'))[0]), 'ready');
  const current = inspectProcess(child.pid);
  assert.equal(current.argv[0], title);
  assert(current.argv.slice(1).every((arg) => arg === ''));
  assert.equal(hasLaunchArguments(record, current), false);
  assert.equal(usesLaunchProfile(record, current), false);
  assert.equal(matchJournaledLaunch({ ...record, pid: null }, [current], hasLaunchArguments, usesLaunchProfile).phase, 'absent');
});

for (const stage of ['intent', 'started']) {
  test(`journal survives SIGKILL after durably writing ${stage}`, { timeout: 5000 }, async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'bt-journal-'));
    t.after(() => rmSync(root, { force: true, recursive: true }));
    const record = { id: 'launch', marker: launchMarker('launch'), port: 29229, userDataDir: join(root, 'a profile') };
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)', '--',
      `--remote-debugging-port=${record.port}`, `--user-data-dir=${record.userDataDir}`, record.marker], { stdio: 'ignore' });
    const exited = once(child, 'exit');
    t.after(async () => { child.kill(); await exited; });
    await once(child, 'spawn');
    const writer = spawnSync(process.execPath, ['--experimental-sqlite', '--input-type=module', '-e', `
      import { openLaunchJournal } from ${JSON.stringify(journalUrl)};
      import { inspectProcess } from ${JSON.stringify(processUrl)};
      const [root, serialized, stage, pid] = process.argv.slice(1);
      const record = JSON.parse(serialized);
      const journal = await openLaunchJournal(root);
      journal.intent(record);
      if (stage === 'started') journal.started(record.id, inspectProcess(Number(pid)));
      process.kill(process.pid, 'SIGKILL');
    `, root, JSON.stringify(record), stage, String(child.pid)], { timeout: 3000, encoding: 'utf8' });
    assert.equal(writer.signal, 'SIGKILL', writer.stderr);
    const journal = await openLaunchJournal(root);
    t.after(() => journal.close());
    const [persisted] = journal.list();
    assert.equal(persisted.marker, record.marker);
    assert.equal(persisted.pid, stage === 'started' ? child.pid : null);
    const outcome = matchJournaledLaunch(persisted, processSnapshot(), hasLaunchArguments);
    assert.equal(outcome.phase, 'running');
    assert.equal(outcome.process.pid, child.pid);
    if (stage === 'intent') journal.started(record.id, outcome.process);
    const running = journal.list()[0];
    assert.equal(signalJournaledProcess({ ...running, startIdentity: 'different process' }, 'SIGTERM'), false);
    assert.throws(() => signalJournaledProcess({ ...running, port: record.port + 1 }, 'SIGTERM'), /launch arguments/);
    assert.throws(() => signalJournaledProcess({ ...running, id: 'other', marker: launchMarker('other') }, 'SIGTERM'), /launch arguments/);
    assert.equal(child.signalCode, null);
    assert.equal(signalJournaledProcess(running, 'SIGTERM', { detachedGroup: true }), true);
    await exited;
    assert.deepEqual(matchJournaledLaunch(journal.list()[0], processSnapshot(), hasLaunchArguments), { phase: 'exited' });
    journal.remove(record.id);
    assert.deepEqual(journal.list(), []);
  });
}

test('verified Linux fallback signals the detached group without affecting another process', {
  skip: process.platform !== 'linux', timeout: 5000,
}, async (t) => {
  const record = { id: 'group', marker: launchMarker('group'), port: 29229, userDataDir: '/tmp/bt-group-fixture' };
  const leader = spawn(process.execPath, ['-e', `
    const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { stdio: 'ignore' });
    child.once('spawn', () => console.log(child.pid));
  `, '--', `--remote-debugging-port=${record.port}`, `--user-data-dir=${record.userDataDir}`, record.marker],
  { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
  const ended = once(leader, 'exit');
  const unrelated = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { stdio: 'ignore' });
  const unrelatedEnded = once(unrelated, 'exit');
  let worker;
  t.after(async () => {
    if (worker && inspectProcess(worker.pid)?.startIdentity === worker.startIdentity) process.kill(worker.pid, 'SIGKILL');
    leader.kill();
    unrelated.kill();
    await Promise.all([ended, unrelatedEnded]);
  });
  const [line] = await once(leader.stdout, 'data');
  worker = inspectProcess(Number(line.toString().trim()));
  const identity = inspectProcess(leader.pid);
  assert.equal(identity.groupId, leader.pid);
  assert.equal(identity.sessionId, leader.pid);
  assert.equal(worker.groupId, leader.pid);
  const running = { ...record, pid: leader.pid, startIdentity: identity.startIdentity };
  assert.throws(() => signalJournaledProcess({ ...running, marker: launchMarker('wrong') }, 'SIGTERM', { detachedGroup: true }), /launch arguments/);
  assert.equal(inspectProcess(worker.pid)?.startIdentity, worker.startIdentity);
  assert.equal(signalJournaledProcess(running, 'SIGTERM', { detachedGroup: true }), true);
  assert.deepEqual(await ended, [null, 'SIGTERM']);
  const deadline = Date.now() + 2000;
  while (inspectProcess(worker.pid)?.startIdentity === worker.startIdentity && Date.now() < deadline) await delay(20);
  assert.notEqual(inspectProcess(worker.pid)?.startIdentity, worker.startIdentity);
  assert(inspectProcess(unrelated.pid)?.startIdentity);
});

test('batch stop intent is atomic and never clears an earlier clean request', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'bt-journal-batch-'));
  const journal = await openLaunchJournal(root);
  t.after(() => { journal.close(); rmSync(root, { force: true, recursive: true }); });
  journal.intent({ id: 'a', port: 29229, userDataDir: join(root, 'a') });
  journal.intent({ id: 'b', port: 29230, userDataDir: join(root, 'b') });
  assert.throws(() => journal.markStoppingAll(['a', 'missing'], { clean: true }), /No journaled launch/);
  assert(journal.list().every((row) => row.stopping === undefined && row.clean === undefined));
  journal.markStoppingAll(['a', 'b'], { clean: true });
  journal.markStoppingAll(['a', 'b']);
  assert(journal.list().every((row) => row.stopping === true && row.clean === true));
});

test('a pending NSWorkspace submission reserves the profile but is never adopted as Chrome', () => {
  const record = { id: 'native', marker: launchMarker('native'), port: 9222, userDataDir: '/tmp/workspace profile', pid: null };
  const flags = [`--remote-debugging-port=${record.port}`, `--user-data-dir=${record.userDataDir}`, record.marker];
  const argv = ['/usr/bin/osascript', '-l', 'JavaScript', '/opt/browser tools/mac-headless-launch.jxa', '/Applications/Google Chrome.app', ...flags];
  const browser = { pid: 456, startIdentity: 'chrome-start', argv: null,
    command: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', ...flags].join(' ') };
  for (const command of [{ argv }, { argv: null, command: argv.join(' ') }]) {
    const launcher = { pid: 123, startIdentity: 'helper-start', ...command };
    assert.equal(hasLaunchArguments(record, launcher), false);
    assert.equal(usesLaunchProfile(record, launcher), true);
    assert.deepEqual(matchJournaledLaunch(record, [launcher], hasLaunchArguments, usesLaunchProfile), { phase: 'unverified' });
    assert.deepEqual(matchJournaledLaunch(record, [launcher, browser], hasLaunchArguments, usesLaunchProfile), { phase: 'running', process: browser });
  }
});

test('PID reuse, opaque processes, unrelated arguments and ambiguous intents fail closed', () => {
  const record = { id: 'launch', marker: launchMarker('launch'), port: 9222, userDataDir: '/tmp/supervisor/a profile', pid: 123, startIdentity: 'a' };
  const expected = { pid: 123, startIdentity: 'a', argv: ['chrome', '--remote-debugging-port=9222', '--user-data-dir=/tmp/supervisor/a profile', record.marker] };
  const match = (processes, candidate = record) => matchJournaledLaunch(candidate, processes, hasLaunchArguments, usesLaunchProfile).phase;
  assert.equal(match([{ ...expected, startIdentity: 'b', argv: ['unrelated'] }]), 'exited');
  assert.equal(match([{ ...expected, startIdentity: 'b' }]), 'unverified');
  assert.equal(match([{ ...expected, startIdentity: null }]), 'unverified');
  assert.equal(match([{ ...expected, argv: ['chrome', '--remote-debugging-port=9222'] }]), 'unverified');
  assert.equal(match([{ ...expected, argv: [...expected.argv, '--type=renderer'] }]), 'unverified');
  const renderer = { pid: 456, startIdentity: 'helper', argv: ['chrome', '--type=renderer', `--user-data-dir=${record.userDataDir}`] };
  assert.equal(hasLaunchArguments(record, renderer), false);
  assert.equal(match([renderer]), 'unverified', 'missing browser PID does not imply the profile is free');
  assert.equal(match([{ ...renderer, argv: null, command: renderer.argv.join(' ') }]), 'unverified');
  const wrongMarker = [...expected.argv.slice(0, -1), launchMarker('other')];
  assert.equal(match([{ ...expected, argv: wrongMarker }]), 'unverified');
  assert.equal(match([{ ...expected, argv: null, command: wrongMarker.join(' ') }]), 'unverified');
  assert.equal(match([{ ...expected, argv: wrongMarker }], { ...record, pid: null }), 'unverified');
  assert.equal(match([{ ...expected, argv: null, command: `${expected.argv.join(' ')} --disable-sync` }]), 'running');
  assert.equal(match([expected, { ...expected, pid: 456 }], { ...record, pid: null }), 'unverified');
});

test('a flattened Chromium cmdline is accepted only behind its kernel executable', () => {
  const marker = launchMarker('launch-1');
  const flat = (exe) => [`${exe} --no-sandbox --remote-debugging-port=9222 --user-data-dir=/p/one ${marker} --headless=new`];
  for (const exe of ['/snap/chromium/3301/usr/lib/chromium-browser/chrome', '/opt/browsers/chromium-1248/chrome-linux64/chrome',
    '/usr/lib/chromium/chromium']) {
    assert.equal(isFlattenedCommand(flat(exe), exe), true, exe);
  }
  const exe = '/opt/browsers/chromium-1248/chrome-linux64/chrome';
  assert.equal(isFlattenedCommand(flat(exe), '/usr/bin/python3'), false, 'another executable cannot claim the string');
  assert.equal(isFlattenedCommand(flat(exe), `${exe} (deleted)`), false, 'a replaced binary is not corroboration');
  assert.equal(isFlattenedCommand(flat(exe), undefined), false, 'an unreadable executable is not corroboration');
  assert.equal(isFlattenedCommand(flat(exe), 'chrome'), false, 'only an absolute kernel path counts');
  assert.equal(isFlattenedCommand([exe, '--remote-debugging-port=9222'], exe), false, 'a split argv is not flattened');
  assert.equal(isFlattenedCommand([`${exe}-evil --remote-debugging-port=9222`], exe), false, 'the prefix must end at the executable');

  const record = { id: 'launch-1', marker, port: 9222, userDataDir: '/p/one' };
  const flattened = { argv: null, command: flat(exe)[0] };
  assert.equal(hasLaunchArguments(record, flattened), true);
  assert.equal(hasLaunchArguments({ ...record, port: 9333 }, flattened), false);
});
