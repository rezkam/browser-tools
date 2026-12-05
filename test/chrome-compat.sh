#!/usr/bin/env bash
# Runs the tests that drive a real Chrome against the build BROWSER_TOOLS_CHROME_BIN names: the
# supervised launch and ownership checks, the shared tab pool, and the supervisor end to end. CI runs
# it once per Chromium build that consumers ship (Google Chrome, Playwright, Chrome for Testing,
# Snap, and a production-like container), because each build reports its process differently.
set -euo pipefail
cd "$(dirname "$0")/.."
: "${BROWSER_TOOLS_CHROME_BIN:?set BROWSER_TOOLS_CHROME_BIN to the Chrome build under test}"
"$BROWSER_TOOLS_CHROME_BIN" --version
tests=(test/supervisor-journal.test.mjs test/tab-broker.test.mjs test/e2e/supervisor-chrome.test.mjs test/e2e/supervisor-idle.test.mjs)
# A hung Chrome must fail the test that started it, not stall the whole run.
run=(node --experimental-sqlite --test --test-concurrency=1 --test-timeout=180000 "${tests[@]}")
if [ "$(uname)" = Linux ] && [ -z "${DISPLAY:-}" ] && command -v xvfb-run >/dev/null; then
  exec xvfb-run -a "${run[@]}"
fi
exec "${run[@]}"
