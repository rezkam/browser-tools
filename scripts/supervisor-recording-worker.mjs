import { chmodSync, closeSync, linkSync, renameSync, rmSync, writeSync } from 'node:fs';
import { activePage, connectOwnBrowser } from './browser-control.mjs';
import { openPrivateFile } from './cdp-common.mjs';
import { runCdpEventCapture } from './cdp-event-capture.mjs';
import { runHarCapture, writeHar } from './har-capture.mjs';
import { recordGifSession } from './gif-recorder.mjs';

let stopping = false;
const stop = () => { stopping = true; };
process.on('disconnect', stop);
const expedite = new AbortController();
process.on('message', (message) => {
  if (message === 'stop') stop();
  if (message === 'anchor-exited') { stop(); expedite.abort(); }
});

async function capture({ kind, endpoint, output, options }) {
  const browser = await connectOwnBrowser(endpoint, { protocolTimeout: 10_000 });
  let session;
  try {
    const page = await activePage(browser);
    const lifecycle = {
      shouldStop: () => stopping,
      expediteSignal: expedite.signal,
      onPhase: (phase, reason) => { if (process.connected) process.send({ phase, reason }, () => {}); },
    };
    if (kind === 'gif') return await recordGifSession({ page, output, ...options, ...lifecycle });
    session = await page.createCDPSession();
    if (kind === 'har') {
      const { har, ...result } = await runHarCapture({ page, session, options, ...lifecycle });
      writeHar(output, har);
      return result;
    }
    const fd = openPrivateFile(output, 'w');
    try {
      return await runCdpEventCapture({ session, options, ...lifecycle,
        writeEvent: (event) => writeSync(fd, `${JSON.stringify(event)}\n`),
      });
    } finally { closeSync(fd); }
  } finally {
    if (session && !session.detached) await session.detach().catch(() => {});
    await browser.disconnect();
  }
}

process.once('message', async (request) => {
  let result;
  try {
    const captured = await capture(request);
    chmodSync(request.output, 0o600);
    if (request.overwrite) renameSync(request.output, request.destination);
    else linkSync(request.output, request.destination);
    result = { result: captured };
  } catch (error) { result = { error: error.message }; process.exitCode = 1; }
  if (result.result) rmSync(request.staging, { recursive: true, force: true });
  if (process.connected) process.send(result, () => { if (process.connected) process.disconnect(); });
});
process.once('disconnect', () => setTimeout(() => process.exit(1), 35_000).unref());
