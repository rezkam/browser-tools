# @rezkam/browser-tools

## 3.1.0

### Minor Changes

- `serve` clients with identical launch settings share one Chrome instead of the second one failing with `pool capacity reached`; any other setting gets a Chrome of its own, so proxy and sandbox are never inherited. Free tabs go to the client holding the fewest. The browser cap now holds per user across every app and state root, idle shared browsers give up their slot to a waiting launch, and a renderer crash is reported to clients with its page URL. `daemon status` reports the package version and each pool.

## 3.0.3

### Patch Changes

- A missing ffmpeg or rsync now names the tool and how to install it on the platform, instead of suggesting Homebrew on Linux or throwing a raw `spawnSync rsync ENOENT`. CI now runs the real-Chrome contract on Google Chrome, Playwright Chromium, Chrome for Testing beta, Snap Chromium and a production-like container.

## 3.0.2

### Patch Changes

- 3b2655f: `browser-tools serve` prints the pool's `browser_memory` and `tab_lease` lines on stderr again. Since 3.0.0 the pool runs in the supervisor daemon, whose output is discarded, so those lines were lost. The daemon now sends them to the client holding the pool, and SDK callers receive them through `serveTabs({ onLog })`.

## 3.0.1

### Patch Changes

- 1db94f9: Supervised Chrome now starts on Linux with Playwright and distro Chromium builds. These rewrite their command line as one string, which only Snap Chromium was recognized as doing, so every launch failed with `Cannot verify the Chrome debugging listener` and its cleanup leaked the browser. A flattened command line is now accepted whenever the kernel's executable path is exactly its prefix.

  `browser-tools serve` gains `--no-sandbox` for containers and Linux hosts that restrict unprivileged user namespaces, and the pool now launches the Chrome its caller resolves (`BROWSER_TOOLS_CHROME_BIN` or config) even when another client started the shared daemon.

## 3.0.0

### Major Changes

- de7ace3: Replace port and owner-token browser control with supervised sessions. Use the session ID returned by `browser-tools start` with `--session` on follow-up commands, or pass that ID to `connectBrowser()` when using the SDK.

  The supervisor manages dedicated and pooled browsers, recorder workers, profile cleanup, and recovery after a daemon restart. Concurrent supervisors reserve distinct debugging ports during startup and verify listener ownership before connecting.

## 2.1.3

### Patch Changes

- c4474d7: Preserve copied-profile cookies on Chrome 158+ on macOS by disabling `KeychainKeyProviderUserDataDirProtection` for cloned profiles, and remove `--enable-automation` from Chrome launches by verifying fixed-port DevTools endpoint ownership through OS socket-to-PID inspection instead of `Browser.getBrowserCommandLine`.

## 2.1.2

### Patch Changes

- c3a09a6: Keep Chrome's own temporary directory on macOS, where a private directory nested in the per-user TMPDIR made Chrome's singleton socket path too long and Chrome failed to start. The temporary-directory cleanup now applies to Linux only.

## 2.1.1

### Patch Changes

- 486b5f3: Give each managed Chrome its own temporary directory and remove it when Chrome stops, so stopped browsers no longer leave `org.chromium.Chromium.*` directories in the system temporary directory. The next launch also removes directories left by a Chrome that crashed or was killed.

## 2.1.0

### Minor Changes

- 924caa5: Add `--viewport <width>x<height> [--mobile] [--scale <n>]` to `screenshot`, `eval`, and `nav`, and `screenshot --selector <css>` for one element. A screen size sent with `cdp call` ended with that call, so later commands silently saw a desktop page; the size is now held for the command that asks for it, without reloading the tab, and `cdp call` says when an Emulation override will not last. `screenshot` reports the image size and fails when a viewport capture does not match the requested size, and element captures no longer wait forever on background tabs. Library code can use `capturePage` and `withViewport` from `@rezkam/browser-tools/viewport.mjs`.

## 2.0.0

### Major Changes

- 608f58d: Require Node.js 22.12 or newer for the pinned Rebrowser Puppeteer backend and add owner-protected unpacked extension loading and updates. Verify on load that a service worker of the loaded version activated, retain extension settings during updates, and keep extension-debugging permissions explicit at launch and during browser reuse.

  Breaking: the Rebrowser backend does not send `Runtime.enable`, so `page.on('console')` and `page.on('pageerror')` no longer receive events on pages from `connectBrowser`, `withBrowser`, or `connectLeasedTab`. Pages can detect that call, so it stays off. Read page state with `page.evaluate` or report through `exposeFunction` instead.

## 1.1.2

### Patch Changes

- b8a738f: Headless launches no longer report automation or Chrome's default 800x600 screen. They disable the `AutomationControlled` Blink feature so `navigator.webdriver` is false, and present a 1920x1080 screen with a 1920x1040 window, so bot defenses that reject those headless signals treat the browser like a windowed one.

## 1.1.1

### Patch Changes

- 0ba174d: Fixed tab allocation, retry and shutdown races with locally owned lifecycle states. Capture failures now release their listeners without waiting for stalled body reads, GIF finalization runs once, and terminal lease messages cannot grant an empty tab. Failed disposal can retry or recover capacity after verified browser exit without overwriting a replacement browser.

## 1.1.0

### Minor Changes

- 0fcffe1: Support native Linux Chrome/Chromium discovery, profile locations, headless diagnostics and platform-correct user agents while retaining Puppeteer and owner-protected lifecycle contracts. Verify fixed-port endpoints against launch arguments, read Linux process identity through procfs, and add Linux/macOS browser smoke CI.
- e7a80e3: Add `browser-tools serve`, a tab broker that runs one lean Chrome for every client on a machine and hands out at most `--max-tabs` tabs at a time (default 4), each in its own browser context and taken back after `--tab-seconds` (default 120). A lease is an open HTTP request, so a client that exits gives its tab back. With `--proxy-server`, every request goes through the proxy, loopback and WebRTC included. The broker logs Chrome's memory by process type and every lease as JSON lines. `leaseTab` and `serveTabs` are exported from `@rezkam/browser-tools/tab-broker.mjs`, and `connectLeasedTab` connects to a leased tab.

## 1.0.4

### Patch Changes

- 2ef608b: Automatically reclaim managed Chrome sessions that have run for two hours after their recorded launcher exits. Record immutable launcher process identity to detect PID reuse, keep live launchers protected regardless of age, and run the fail-safe reap before enforcing the browser limit.
- e453b80: Skip local ports occupied by non-CDP processes during automatic managed Chrome allocation, and verify that the process responding after launch is the managed Chrome that was started.

## 1.0.3

### Patch Changes

- 87a6ab3: Point the package at its own standalone repository. `repository.url` is now `git+https://github.com/rezkam/browser-tools.git` with no monorepo `directory`, and `homepage` and `bugs` resolve there too, so npm's repository, homepage, and issue links no longer send consumers to a path that does not hold this package. The skill install command and documentation links now target the same repository, which is the source of both the skill and the package.

## 1.0.2

### Patch Changes

- 197694d: Clean up managed Chrome lifecycle records and profile clones when Chrome exits between the final SIGTERM wait and the SIGKILL safety recheck.

## 1.0.1

### Patch Changes

- 07332c7: Preserve managed-browser lifecycle records and profile clones when Chrome shutdown fails, recognize exited child-process zombies, fail closed when clone ownership cannot be inventoried, return a failing CLI status when Chrome remains alive, and keep headless Chrome launches out of macOS Dock recents.

## 1.0.0

### Major Changes

- 6a7d46c: Require an owner for every managed browser, and make an unowned one reclaimable. `startChrome` now refuses to launch without an `ownerId`: an unowned browser cannot be adopted or stopped by anything, because its owner token exists only in the caller that started it, so once that process exits the browser holds a slot, its clone directory, and its memory with nothing able to reclaim it. This is the breaking part, since library callers that omitted `ownerId` now fail fast instead of leaking. A command-line `browser-tools start` stamps `cli` when neither `--owner-id` nor `BROWSER_TOOLS_OWNER_ID` is set, so a shell launch is never anonymous, and each lifecycle record now stores `launchedByPid` so a browser that outlives its launcher stays attributable.

  Cleanup no longer has a blind spot. A browser that nothing owns counts as reclaimable even when its lifecycle files are perfectly consistent, so `stop --reap`, `stop --prune`, and the automatic pre-launch reap can now clear it. `stop --port <n>` may also stop an unowned browser without a token and reports `(reclaimed: nothing owned it)` when it does. Owned browsers still require their matching token, and adopting or connecting never accepts an unowned browser, so this cannot be used to hijack one.

### Minor Changes

- 9858593: Bound the number of concurrent managed Chrome browsers and recover leaked ones. Starting without `--port` now reuses a browser the caller's owner token already owns instead of allocating another port, a hard cap (default 5, override with `BROWSER_TOOLS_MAX_BROWSERS` or `browser.maxBrowsers`) refuses a launch that would exceed it, and start warns on the last free slot and about browsers running longer than two hours. The live count is read from the process table rather than lifecycle files, so browsers stay visible even when their state files are gone. New `browser-tools stop --status`, `--reap`, and `--reap --dry-run` list and sweep managed browsers no lifecycle file tracks; `--prune` reaps before pruning clones, and start reaps automatically so a leak self-heals. Stop no longer deletes lifecycle files for a process that is still running, which previously turned a safety mismatch into a permanently unaddressable browser.

## 0.3.0

### Minor Changes

- f7f8067: Capture owner-protected filtered HTTP HAR and raw CDP events from active-tab interactions, extract private chronological network recipes for agent analysis, and send guarded direct CDP calls. Preserve exact debugging evidence by default with optional redaction, and use raw CDP for WebSocket protocol traffic.
- e9e9c3c: Record owner-protected active-tab GIFs around multi-step browser interactions, require pre-action and post-action frames and meaningful output filenames, then probe recordings and generate owner-only sampled contact sheets for visual review.

## 0.2.1

### Patch Changes

- 8ea5041: Verify automated npm publishing after the initial package release.

## 0.2.0

### Minor Changes

- 85e2099: Publish Browser Tools as an installable npm package, `@rezkam/browser-tools`, with a `browser-tools` CLI (`start`, `status`, `stop`, `nav`, `eval`, `screenshot`, `pick`, `config`, `scrape-page`, `extract-article`) and a programmatic export of the browser control module, so external consumers can depend on a pinned version instead of a cloned script path. The skill's existing `scripts/*.mjs` interface for agents working directly in this repo is unchanged.
