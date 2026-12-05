#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { serveTabs } from './tab-broker.mjs';

export async function runServe(args) {
  const { values } = parseArgs({ args, options: {
    headless: { type: 'boolean' }, 'proxy-server': { type: 'string' }, 'max-tabs': { type: 'string' },
    'tab-seconds': { type: 'string' }, port: { type: 'string' }, 'until-stdin-closes': { type: 'boolean' },
    'no-sandbox': { type: 'boolean' },
  } });
  const number = (name) => {
    if (values[name] === undefined) return undefined;
    if (!/^\d+$/.test(values[name])) throw new Error(`Invalid --${name}`);
    return Number(values[name]);
  };
  const broker = await serveTabs({
    headless: Boolean(values.headless), proxyServer: values['proxy-server'],
    maxTabs: number('max-tabs'), tabSeconds: number('tab-seconds'), port: number('port'), noSandbox: Boolean(values['no-sandbox']),
  });
  const done = Promise.withResolvers();
  let stopping;
  const stop = () => {
    stopping ??= broker.close();
    stopping.then(done.resolve, done.reject);
  };
  void broker.closed.then(() => { if (!stopping) done.resolve(); });
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  if (values['until-stdin-closes']) {
    process.stdin.on('end', stop);
    process.stdin.on('close', stop);
    process.stdin.resume();
  }
  console.log(JSON.stringify({ url: broker.url }));
  try { await done.promise; }
  finally {
    process.off('SIGTERM', stop);
    process.off('SIGINT', stop);
    if (values['until-stdin-closes']) {
      process.stdin.off('end', stop);
      process.stdin.off('close', stop);
      process.stdin.pause();
    }
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await runServe(process.argv.slice(2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
