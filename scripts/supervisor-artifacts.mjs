import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

const retentionMs = 7 * 24 * 60 * 60_000;

function directory(root, create = false) {
  const path = join(root, 'artifacts');
  if (create) {
    try { mkdirSync(path, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  let stat;
  try { stat = lstatSync(path); } catch (error) { if (error.code === 'ENOENT' && !create) return null; throw error; }
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) {
    throw new Error(`Not a private artifact directory: ${path}`);
  }
  return path;
}

export function newScreenshotPath(root) {
  return join(directory(root, true), `screenshot-${randomUUID()}.png`);
}

export function collectArtifacts(root, now = Date.now()) {
  const path = directory(root);
  if (!path) return [];
  const removed = [];
  for (const name of readdirSync(path)) {
    if (!/^screenshot-[\da-f-]{36}\.png$/.test(name)) continue;
    const file = join(path, name);
    try {
      const stat = lstatSync(file);
      if (!stat.isFile() || now - stat.mtimeMs < retentionMs) continue;
      unlinkSync(file);
      removed.push(name);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return removed;
}
