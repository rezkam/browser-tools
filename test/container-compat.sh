#!/usr/bin/env bash
# Runs the real-Chrome contract inside the Playwright image the way production runs Chrome: the
# image's Chromium, an unprivileged user and no usable sandbox. Start it as root in the container
# with RUN_UID and RUN_GID set to the owner of the mounted checkout:
#   docker run --rm --init --shm-size=1g -e RUN_UID="$(id -u)" -e RUN_GID="$(id -g)" \
#     -v "$PWD:/work" -w /work mcr.microsoft.com/playwright:<version>-noble test/container-compat.sh
# --init matters: as PID 1, xvfb-run never sees Xvfb's ready signal and waits forever.
set -euo pipefail
cd "$(dirname "$0")/.."
: "${RUN_UID:?set RUN_UID to the uid that owns the checkout}" "${RUN_GID:?set RUN_GID}"

if [ "$(id -u)" = 0 ]; then
  # The image ships without ffmpeg (GIF recording) and rsync and sqlite3 (profile copies).
  if ! command -v ffmpeg > /dev/null || ! command -v rsync > /dev/null || ! command -v sqlite3 > /dev/null; then
    apt-get update -qq
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq ffmpeg rsync sqlite3 > /dev/null
  fi
  export HOME=/tmp/browser-tools-home
  mkdir -p "$HOME" && chown "$RUN_UID:$RUN_GID" "$HOME"
  exec setpriv --reuid="$RUN_UID" --regid="$RUN_GID" --clear-groups "$0" "$@"
fi

[ -d node_modules ] || npm ci
chrome=$(find /ms-playwright -path '*chrome-linux*/chrome' -type f | head -1)
test -x "$chrome"
printf '#!/bin/sh\nexec %s --no-sandbox "$@"\n' "$chrome" > "$HOME/chrome"
chmod 700 "$HOME/chrome"
BROWSER_TOOLS_CHROME_BIN="$HOME/chrome" exec test/chrome-compat.sh
