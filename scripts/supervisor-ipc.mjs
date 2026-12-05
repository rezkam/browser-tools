import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

export const protocolVersion = 1;
const chromeEnvKeys = new Set(['HOME', 'PATH', 'DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'DBUS_SESSION_BUS_ADDRESS',
  'XDG_RUNTIME_DIR', 'TZ', 'LANG', 'LANGUAGE', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy', 'TMPDIR', 'USER', 'LOGNAME', 'SHELL']);

export function chromeSessionEnv(source = process.env) {
  return Object.fromEntries(Object.entries(source ?? {}).filter(([key, value]) => typeof value === 'string'
    && (chromeEnvKeys.has(key) || /^LC_[A-Z_]+$/.test(key))));
}
const maxFrameBytes = 1024 * 1024;

function privateDirectory(path, uid) {
  try { mkdirSync(path, { mode: 0o700 }); } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077)) {
    throw new Error(`Not a private supervisor socket directory: ${path}`);
  }
}

function canonicalPath(path) {
  try { return realpathSync(path); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return join(canonicalPath(dirname(path)), basename(path));
  }
}

export function supervisorStateRoot({ env = process.env, platform = process.platform, home = homedir() } = {}) {
  const state = platform === 'darwin'
    ? join(home, 'Library/Application Support/browser-tools')
    : join(isAbsolute(env.XDG_STATE_HOME ?? '') ? env.XDG_STATE_HOME : join(home, '.local/state'), 'browser-tools');
  return canonicalPath(resolve(env.BROWSER_TOOLS_CACHE_DIR || state));
}

export function supervisorSocketPath({ uid = process.getuid(), ...options } = {}) {
  const key = createHash('sha256').update(supervisorStateRoot(options)).digest('hex').slice(0, 24);
  // The same state root must resolve to one socket even across ssh, terminal and service environments.
  const directory = join('/tmp', `browser-tools-${uid}`);
  const path = join(directory, `${key}-v${protocolVersion}.sock`);
  if (Buffer.byteLength(path) > 103) throw new Error('Supervisor socket path too long');
  privateDirectory(directory, uid);
  return path;
}

export function supervisorLockPath(socket, role) {
  return `${socket.replace(/-v\d+\.sock$/, '')}.${role}.sqlite`;
}

export function encodeFrame(value) {
  const data = JSON.stringify(value);
  if (Buffer.byteLength(data) >= maxFrameBytes) throw new Error('Supervisor frame too large');
  return `${data}\n`;
}

export function readFrame(socket) {
  return new Promise((resolve, reject) => {
    let chunks = [];
    let size = 0;
    function finish(error, value) {
      socket.off('data', data);
      socket.off('close', closed);
      socket.off('timeout', timeout);
      chunks = [];
      if (error) reject(error);
      else resolve(value);
    }
    const closed = () => finish(new Error('Supervisor connection closed before a response frame'));
    const timeout = () => finish(new Error('Supervisor frame timed out'));
    function data(chunk) {
      const end = chunk.indexOf(10);
      size += end === -1 ? chunk.length : end;
      if (size >= maxFrameBytes) return finish(new Error('Supervisor frame too large'));
      if (end === -1) { chunks.push(chunk); return; }
      if (end + 1 !== chunk.length) return finish(new Error('Expected exactly one supervisor frame'));
      chunks.push(chunk.subarray(0, end));
      try { finish(null, JSON.parse(Buffer.concat(chunks, size).toString('utf8'))); }
      catch (error) { finish(error); }
    }
    socket.on('data', data);
    socket.once('close', closed);
    socket.once('timeout', timeout);
  });
}

export async function streamSupervisorRequest(path, cmd, args, { onItem, timeoutMs = 10_000 } = {}) {
  const id = randomUUID();
  const request = encodeFrame({ version: protocolVersion, id, cmd, args });
  const socket = createConnection(path);
  socket.setTimeout(timeoutMs, () => socket.destroy(new Error('Supervisor stream timed out')));
  let chunks = [];
  let size = 0;
  try {
    socket.write(request);
    for await (const chunk of socket) {
      let start = 0;
      while (start < chunk.length) {
        const end = chunk.indexOf(10, start);
        const part = chunk.subarray(start, end === -1 ? chunk.length : end);
        size += part.length;
        if (size >= maxFrameBytes) throw new Error('Supervisor frame too large');
        chunks.push(part);
        if (end === -1) break;
        const response = JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
        chunks = [];
        size = 0;
        start = end + 1;
        if (response?.id !== id || typeof response.ok !== 'boolean') throw new Error('Invalid supervisor response');
        if (!response.ok) throw new Error(response.error);
        if (response.more !== true) {
          if (start !== chunk.length) throw new Error('Unexpected data after terminal supervisor frame');
          return response.result;
        }
        await onItem(response.result);
      }
    }
    throw new Error('Supervisor connection closed before terminal frame');
  } finally { socket.destroy(); }
}

export async function supervisorRequest(path, cmd, args = {}, options) {
  const { result, socket } = await openSupervisorRequest(path, cmd, args, options);
  socket.destroy();
  return result;
}

// Resolves with the first frame; every later frame on the held connection goes to onFrame.
function readHeldFrames(socket, onFrame) {
  return new Promise((resolve, reject) => {
    let chunks = [];
    let size = 0;
    let first = true;
    const closed = () => { if (first) { first = false; reject(new Error('Supervisor connection closed before a response frame')); } };
    const timeout = () => { if (first) { first = false; socket.off('data', data); reject(new Error('Supervisor frame timed out')); } };
    function data(chunk) {
      let start = 0;
      while (start < chunk.length) {
        const end = chunk.indexOf(10, start);
        const part = chunk.subarray(start, end === -1 ? chunk.length : end);
        size += part.length;
        if (size >= maxFrameBytes) { socket.destroy(); if (first) { first = false; reject(new Error('Supervisor frame too large')); } return; }
        chunks.push(part);
        if (end === -1) return;
        let frame;
        try { frame = JSON.parse(Buffer.concat(chunks, size).toString('utf8')); }
        catch (error) { socket.destroy(); if (first) { first = false; reject(error); } return; }
        chunks = [];
        size = 0;
        start = end + 1;
        if (first) { first = false; resolve(frame); }
        else onFrame(frame);
      }
    }
    socket.on('data', data);
    socket.once('close', closed);
    socket.once('timeout', timeout);
  });
}

export async function openSupervisorRequest(path, cmd, args = {}, { timeoutMs = 10_000, onFrame } = {}) {
  const id = randomUUID();
  const frame = encodeFrame({ version: protocolVersion, id, cmd, args });
  const socket = createConnection(path);
  socket.setTimeout(timeoutMs);
  let socketError;
  socket.on('error', (error) => { socketError = error; });
  try {
    const pending = onFrame
      ? readHeldFrames(socket, (later) => { if (later?.id === id && later.more === true) onFrame(later); })
      : readFrame(socket);
    socket.write(frame);
    const response = await pending;
    if (response?.id !== id || typeof response.ok !== 'boolean') throw new Error('Invalid supervisor response');
    if (!response.ok) throw new Error(response.error);
    socket.setTimeout(0);
    return { result: response.result, socket };
  } catch (error) {
    socket.destroy();
    throw socketError ?? error;
  }
}
