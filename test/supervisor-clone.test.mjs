import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { cloneIsStamped, cloneStamp, recoverCloneSwap, replaceClone } from '../scripts/supervisor-clone.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'bt-clone-swap-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const record = { id: 'test-launch', userDataDir: join(root, 'clone') };
  const staged = `${record.userDataDir}.stage-${record.id}`;
  const previous = `${record.userDataDir}.previous-${record.id}`;
  function writeClone(dir, content) {
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(join(dir, 'Cookies'), content);
  }
  writeClone(record.userDataDir, 'old clone');
  writeFileSync(join(record.userDataDir, cloneStamp), '', { mode: 0o600 });
  return { record, staged, previous, writeClone, contents: () => readFileSync(join(record.userDataDir, 'Cookies'), 'utf8') };
}

test('failed sync removes only the partial copy and preserves the existing stamped clone', (t) => {
  const { record, staged, previous, writeClone, contents } = fixture(t);
  assert.throws(() => replaceClone(record, (destination) => {
    assert.equal(destination, staged);
    writeClone(destination, 'partial copy');
    throw new Error('injected sync failure');
  }), /injected sync failure/);
  assert.equal(contents(), 'old clone');
  assert(cloneIsStamped(record.userDataDir));
  assert(!existsSync(staged));
  assert(!existsSync(previous));
  replaceClone(record, (destination) => writeClone(destination, 'new clone'));
  assert.equal(contents(), 'new clone');
  assert(cloneIsStamped(record.userDataDir));
  assert(!existsSync(staged));
  assert(!existsSync(previous));
});

for (const stage of ['copying', 'previous moved', 'replacement installed']) {
  test(`recovers disk state after daemon interruption: ${stage}`, (t) => {
    const { record, staged, previous, writeClone, contents } = fixture(t);
    writeClone(staged, 'new clone');
    if (stage !== 'copying') {
      writeFileSync(join(staged, cloneStamp), '', { mode: 0o600 });
      renameSync(record.userDataDir, previous);
    }
    if (stage === 'replacement installed') renameSync(staged, record.userDataDir);
    recoverCloneSwap(record);
    recoverCloneSwap(record);
    assert.equal(contents(), stage === 'replacement installed' ? 'new clone' : 'old clone');
    assert(cloneIsStamped(record.userDataDir));
    assert(!existsSync(staged));
    assert(!existsSync(previous));
  });
}
