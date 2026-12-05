import { spawn, spawnSync } from 'node:child_process';
import { chmodSync } from 'node:fs';
import { basename, extname, parse, resolve } from 'node:path';
import { optionValue, packageInstallHint } from './browser-control.mjs';
import { createRecordingLifecycle, waitForCaptureDelay } from './recording-lifecycle.mjs';

export const DEFAULT_GIF_FPS = 10;
export const DEFAULT_GIF_COLORS = 128;
export const DEFAULT_GIF_SCALE = 1;
export const DEFAULT_GIF_PRE_ROLL_MS = 1000;
export const DEFAULT_GIF_POST_ROLL_MS = 1000;
export const DEFAULT_GIF_MAX_DURATION_SECONDS = 120;

export function parseGifOptions(args) {
  const value = (name) => optionValue(args, name, null);
  return {
    fps: parseBoundedNumber(value('--fps'), '--fps', { fallback: DEFAULT_GIF_FPS, min: 1, max: 30, integer: true }),
    colors: parseBoundedNumber(value('--colors'), '--colors', { fallback: DEFAULT_GIF_COLORS, min: 2, max: 256, integer: true }),
    scale: parseBoundedNumber(value('--scale'), '--scale', { fallback: DEFAULT_GIF_SCALE, min: 0.1, max: 2 }),
    preRollMs: parseBoundedNumber(value('--pre-roll-ms'), '--pre-roll-ms', { fallback: DEFAULT_GIF_PRE_ROLL_MS, min: 100, max: 10000, integer: true }),
    postRollMs: parseBoundedNumber(value('--post-roll-ms'), '--post-roll-ms', { fallback: DEFAULT_GIF_POST_ROLL_MS, min: 100, max: 10000, integer: true }),
    maxDurationSeconds: parseBoundedNumber(value('--max-duration'), '--max-duration', { fallback: DEFAULT_GIF_MAX_DURATION_SECONDS, min: 1, max: 3600, integer: true }),
  };
}

const GENERIC_GIF_STEMS = new Set([
  'animation',
  'browser',
  'browsercapture',
  'browsergif',
  'browserrecording',
  'capture',
  'demo',
  'gif',
  'output',
  'page',
  'recording',
  'test',
  'untitled',
  'website',
]);

function normalizedStem(path) {
  return parse(basename(path)).name.toLowerCase().replace(/[^a-z0-9]/g, '');
}

export function normalizeGifOutputPath(output, { cwd = process.cwd() } = {}) {
  if (!output || output === true || !String(output).trim()) {
    throw new Error('Missing --output. Use a meaningful action-specific filename, for example login_process.gif');
  }

  const path = resolve(cwd, String(output));
  if (extname(path).toLowerCase() !== '.gif') {
    throw new Error(`GIF output must end in .gif: ${output}`);
  }
  if (GENERIC_GIF_STEMS.has(normalizedStem(path))) {
    throw new Error(`GIF output name is too generic: ${basename(path)}. Describe the interaction, for example login_process.gif`);
  }
  return path;
}

export function parseBoundedNumber(value, name, { fallback, min, max, integer = false }) {
  if (value === null || value === undefined) return fallback;
  if (value === true || String(value).trim() === '') throw new Error(`Missing value after ${name}`);
  const number = Number(value);
  if (!Number.isFinite(number) || number < min || number > max || (integer && !Number.isInteger(number))) {
    const kind = integer ? 'an integer' : 'a number';
    throw new Error(`Invalid ${name} value: expected ${kind} from ${min} to ${max}, got "${value}"`);
  }
  return number;
}

export function ffmpegInstallHint(platform = process.platform) {
  return packageInstallHint('ffmpeg', platform);
}

export function assertFfmpegAvailable() {
  const result = spawnSync('ffmpeg', ['-version'], { encoding: 'utf-8', stdio: 'ignore' });
  if (result.error?.code === 'ENOENT') {
    throw new Error(`GIF recording requires ffmpeg. ${ffmpegInstallHint()}`);
  }
  if (result.error) throw new Error(`Could not run ffmpeg: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`ffmpeg is not usable: exit status ${result.status}`);
}

export function createFfmpegGifEncoder({
  output,
  fps = DEFAULT_GIF_FPS,
  colors = DEFAULT_GIF_COLORS,
  scale = DEFAULT_GIF_SCALE,
}) {
  const filters = [];
  if (scale !== 1) filters.push(`scale=iw*${scale}:-1:flags=lanczos`);
  filters.push(`split[s0][s1];[s0]palettegen=stats_mode=diff:max_colors=${colors}[p];[s1][p]paletteuse=dither=bayer`);

  const child = spawn('ffmpeg', [
    '-loglevel', 'error',
    '-f', 'image2pipe',
    '-framerate', String(fps),
    '-vcodec', 'png',
    '-i', 'pipe:0',
    '-an',
    '-threads', '1',
    '-vf', filters.join(','),
    '-loop', '0',
    '-f', 'gif',
    '-y',
    output,
  ], { stdio: ['pipe', 'ignore', 'pipe'] });

  let state = { phase: 'encoding' };
  let stderr = '';
  const fail = (error) => { if (state.phase !== 'failed') state = { phase: 'failed', error }; };
  child.once('error', fail);
  child.stdin.on('error', fail);
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf-8');
  });
  const closed = new Promise((resolve) => {
    child.once('close', (code, signal) => {
      if (state.phase !== 'failed') {
        if (code === 0) state = { phase: 'closed' };
        else {
          const termination = signal ? `signal ${signal}` : `exit status ${code}`;
          fail(new Error(`ffmpeg failed to encode GIF (${termination})${stderr.trim() ? `: ${stderr.trim()}` : ''}`));
        }
      }
      resolve();
    });
  });

  return {
    async writeFrame(frame) {
      if (state.phase === 'failed') throw state.error;
      if (state.phase !== 'encoding') {
        throw new Error(`ffmpeg exited before GIF recording finished${stderr.trim() ? `: ${stderr.trim()}` : ''}`);
      }
      await new Promise((resolveWrite, rejectWrite) => {
        child.stdin.write(frame, (error) => error ? rejectWrite(error) : resolveWrite());
      });
    },
    async stop() {
      if (state.phase === 'encoding') state = { phase: 'finishing' };
      if (!child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.end();
      await closed;
      if (state.phase === 'failed') throw state.error;
      chmodSync(output, 0o600);
    },
  };
}

export async function recordGifSession({
  page,
  output,
  fps = DEFAULT_GIF_FPS,
  colors = DEFAULT_GIF_COLORS,
  scale = DEFAULT_GIF_SCALE,
  preRollMs = DEFAULT_GIF_PRE_ROLL_MS,
  postRollMs = DEFAULT_GIF_POST_ROLL_MS,
  maxDurationSeconds = DEFAULT_GIF_MAX_DURATION_SECONDS,
  shouldStop = () => false,
  expediteSignal,
  onPhase = () => {},
  sleepFn = waitForCaptureDelay,
  now = () => Date.now(),
  encoderFactory = createFfmpegGifEncoder,
}) {
  const encoder = encoderFactory({
    output,
    fps,
    colors,
    scale,
  });
  const lifecycle = createRecordingLifecycle('gif');
  // Finalization belongs to this session, including when finalization itself fails.
  let encoderState = { phase: 'open' };
  const finalize = () => {
    if (encoderState.phase === 'open') {
      const result = Promise.resolve().then(() => encoder.stop());
      encoderState = { phase: 'closing', result };
      result.then(
        () => { encoderState = { phase: 'closed', result }; },
        (error) => { encoderState = { phase: 'failed', result, error }; },
      );
    }
    return encoderState.result;
  };
  const phase = async (next, reason) => {
    lifecycle.transition(next, reason ? { reason } : {});
    await onPhase(next, reason);
  };
  const frameIntervalMs = 1000 / fps;
  let nextFrameAt = now();
  let frameCount = 0;

  const pause = (ms) => sleepFn(ms, expediteSignal);

  const captureFrame = async () => {
    const waitMs = Math.max(0, nextFrameAt - now());
    if (waitMs > 0) await pause(waitMs);
    if (expediteSignal?.aborted && frameCount > 0) return;
    const frame = await page.screenshot({
      type: 'png',
      encoding: 'binary',
      captureBeyondViewport: false,
      optimizeForSpeed: true,
    });
    await encoder.writeFrame(frame);
    frameCount += 1;
    nextFrameAt += frameIntervalMs;
    if (nextFrameAt < now()) nextFrameAt = now();
  };

  const capturePeriod = async (durationMs) => {
    const periodStartedAt = now();
    const requiredFrames = Math.max(1, Math.ceil(durationMs / frameIntervalMs));
    for (let frame = 0; frame < requiredFrames; frame += 1) {
      if (expediteSignal?.aborted && frameCount > 0) return;
      await captureFrame();
    }
    const remainingMs = periodStartedAt + durationMs - now();
    if (remainingMs > 0 && !expediteSignal?.aborted) await pause(remainingMs);
  };

  try {
    await phase('pre-roll');
    await capturePeriod(preRollMs);
    await phase('recording');

    const deadline = now() + maxDurationSeconds * 1000;
    while (!shouldStop() && !expediteSignal?.aborted && now() < deadline) {
      await captureFrame();
    }

    const stopRequested = shouldStop();
    const reason = stopRequested ? 'requested' : 'max-duration';
    await phase('post-roll', reason);
    await capturePeriod(postRollMs);
    await finalize();
    lifecycle.transition('completed');
    return { reason: expediteSignal?.aborted ? 'anchor-exited' : reason, frameCount };
  } catch (error) {
    lifecycle.transition('failed', { error });
    await finalize().catch(() => {});
    throw error;
  }
}
