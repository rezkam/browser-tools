import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_GIF_POST_ROLL_MS,
  DEFAULT_GIF_PRE_ROLL_MS,
  ffmpegInstallHint,
  normalizeGifOutputPath,
  parseBoundedNumber,
  recordGifSession,
} from '../scripts/gif-recorder.mjs';

test('the ffmpeg install hint names a package manager the platform has', () => {
  assert.match(ffmpegInstallHint('darwin'), /brew install ffmpeg/);
  assert.match(ffmpegInstallHint('linux'), /apt-get install ffmpeg/);
  assert.doesNotMatch(ffmpegInstallHint('linux'), /brew/);
});

test('GIF output requires an action-specific .gif filename', () => {
  const cwd = '/project/artifacts';
  assert.equal(
    normalizeGifOutputPath('login_process.gif', { cwd }),
    '/project/artifacts/login_process.gif',
  );
  assert.throws(
    () => normalizeGifOutputPath(null, { cwd }),
    /meaningful action-specific filename/,
  );
  assert.throws(
    () => normalizeGifOutputPath('recording.gif', { cwd }),
    /too generic.*login_process\.gif/,
  );
  assert.throws(
    () => normalizeGifOutputPath('checkout_process.mp4', { cwd }),
    /must end in \.gif/,
  );
});

test('GIF numeric options enforce safe bounds', () => {
  assert.equal(parseBoundedNumber(null, '--fps', { fallback: 10, min: 1, max: 30, integer: true }), 10);
  assert.equal(parseBoundedNumber('8', '--fps', { fallback: 10, min: 1, max: 30, integer: true }), 8);
  assert.throws(
    () => parseBoundedNumber('31', '--fps', { fallback: 10, min: 1, max: 30, integer: true }),
    /from 1 to 30/,
  );
  assert.throws(
    () => parseBoundedNumber('1.5', '--fps', { fallback: 10, min: 1, max: 30, integer: true }),
    /expected an integer/,
  );
});

test('GIF session captures pre-action and post-action time around the interaction', async () => {
  const events = [];
  let phase = 'not-started';
  let clock = 0;
  const page = {
    screenshot: async () => Buffer.from('real-page-frame'),
  };

  const result = await recordGifSession({
    page,
    output: '/project/artifacts/login_process.gif',
    fps: 10,
    preRollMs: 600,
    postRollMs: 800,
    shouldStop: () => true,
    onPhase: async (nextPhase) => {
      phase = nextPhase;
      events.push(['phase', nextPhase]);
    },
    sleepFn: async (ms) => {
      clock += ms;
    },
    now: () => clock,
    encoderFactory: (options) => {
      events.push(['start', options]);
      return {
        writeFrame: async () => events.push(['frame', phase]),
        stop: async () => events.push(['stop']),
      };
    },
  });

  assert.equal(result.reason, 'requested');
  assert.equal(result.frameCount, 14);
  assert.deepEqual(events.filter(([event]) => event === 'phase'), [
    ['phase', 'pre-roll'],
    ['phase', 'recording'],
    ['phase', 'post-roll'],
  ]);
  assert.equal(events.filter(([event, framePhase]) => event === 'frame' && framePhase === 'pre-roll').length, 6);
  assert.equal(events.filter(([event, framePhase]) => event === 'frame' && framePhase === 'post-roll').length, 8);
  assert.deepEqual(events.at(-1), ['stop']);
  assert.ok(DEFAULT_GIF_PRE_ROLL_MS > 0);
  assert.ok(DEFAULT_GIF_POST_ROLL_MS > 0);
});
