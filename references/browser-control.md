# Browser Control Reference

Use Browser Control when the task is about controlling the sandboxed Chrome itself: launch, stop, navigate, evaluate page JavaScript, take screenshots, select DOM elements, or extract generic current-page content.

## Commands

### Extension lifecycle

Connections use the pinned Rebrowser Puppeteer backend; reduced automation signals do not guarantee provider access. The backend does not send `Runtime.enable`, so `page.on('console')` and `page.on('pageerror')` receive nothing. That protection stays on; read page state with `page.evaluate` or report through `exposeFunction` instead. `start --extension <trusted-unpacked-directory>` loads an extension and verifies that a service worker of its version activated before reporting ready; a worker script that fails to start fails the load or update. Repeat the option for multiple extensions. `start --extension-debugging` enables later `extensions load <directory>` or `extensions update <directory>` commands in the selected session. An update reloads files from the same directory without uninstalling, retaining settings and identity. Downloads and application-specific rule updates remain the caller's responsibility. Extension debugging is opt-in and cannot be changed by reusing a browser launched in the other mode.

Requires the `@rezkam/browser-tools` npm package (`npm install -g @rezkam/browser-tools`, or run each command via `npx @rezkam/browser-tools <subcommand>`). Browser control commands dispatch to scripts under `scripts/`. GIF recording and review also require ffmpeg and its ffprobe tool (`brew install ffmpeg`).

| Command | Purpose | Example |
| --- | --- | --- |
| `browser-tools session` | Start or stop a supervised browser, or prune unused profile copies | `browser-tools session start --headless`, `browser-tools session stop <id>`, `browser-tools session gc` |
| `browser-tools daemon` | Start, run, inspect or stop the supervisor preview | `browser-tools daemon start`, `browser-tools daemon run`, `browser-tools daemon status`, `browser-tools daemon stop` |
| `browser-tools config` | Create or refresh private Browser Tools config | `browser-tools config profiles --refresh` |
| `browser-tools start` | Launch sandboxed Chrome | `browser-tools start`, `browser-tools start --profile "<Chrome profile folder or local alias>"`, `browser-tools start --task <task>`, or `browser-tools start --headless` |
| `browser-tools status` | List supervised sessions or inspect one | `browser-tools status --session <id> --json` |
| `browser-tools stop` | Stop the selected session or all sessions | `browser-tools stop --clean`, `browser-tools stop --all` |
| `browser-tools gc` | Prune expired clones and default screenshots | `browser-tools gc` |
| `browser-tools nav` | Navigate current tab or open a new tab | `browser-tools nav https://example.com --new` |
| `browser-tools eval` | Run JavaScript in the active tab | `browser-tools eval 'document.title'` |
| `browser-tools screenshot` | Capture the viewport, the full page, or one element, optionally at a set screen size | `browser-tools screenshot --full`, `browser-tools screenshot --viewport 375x667 --mobile`, `browser-tools screenshot --selector 'table.results'` |
| `browser-tools record-gif` | Start, inspect, or stop active-tab GIF recording | `browser-tools record-gif start --output ./login_process.gif` |
| `browser-tools review-gif` | Probe a GIF and render a sampled contact sheet | `browser-tools review-gif ./login_process.gif` |
| `browser-tools record-har` | Record filtered active-tab HTTP traffic as HAR 1.2 | `browser-tools record-har start --output ./checkout_api_network.har --preset api` |
| `browser-tools extract-har` | Extract chronological agent-readable network recipe | `browser-tools extract-har ./checkout_api_network.har` |
| `browser-tools record-cdp` | Record selected raw active-tab CDP events as JSONL | `browser-tools record-cdp start --output ./checkout_network_events.jsonl --domain Network` |
| `browser-tools cdp` | Send one active-tab CDP method in the selected session | `browser-tools cdp call Runtime.evaluate --params '{"expression":"document.title"}'` |
| `browser-tools pick` | Select DOM elements interactively | `browser-tools pick "Click the price"` |
| `browser-tools scrape-page` | Extract article-like visible links from the current page | `browser-tools scrape-page` |
| `browser-tools extract-article` | Extract article body text from the current page | `browser-tools extract-article --chars 6000` |

The supervisor is the CLI backend. `start` returns a session ID, and `--session <id>` overrides `BROWSER_TOOLS_SESSION` for subsequent commands. The old browser port and owner options are ignored with a deprecation warning. This does not change `serve --port`, which selects the lease broker's listening port.

Supervised page and recording commands and `stop` resolve the sole session belonging to the caller's process anchor. The daemon skips recognized shells and package-manager wrappers but does not walk past an unknown interpreter or shared terminal infrastructure to find another process's session. Use `--anchor-pid` to choose the anchor, and the ID returned by `start` to select explicitly when an anchor is missing or ambiguous. `status` without a session selector lists all sessions. Session IDs select resources within the same OS user and are not an authentication boundary.

`browser-tools endpoint [--session <id>]` prints a loopback WebSocket URL for external CDP clients. Treat the URL as a secret: anyone who can reach the listener and knows its path can control the browser. The URL is valid until the session stops or the daemon exits. Open connections keep the session active; publishing a URL without connecting does not. Use the same pinned Browser Tools client configuration when connecting externally if you need matching CDP behavior.

SDK clients can import `startSession`, `connectSession`, `stopSession` and `loadSessionExtension` from `@rezkam/browser-tools/session.mjs`. SDK start defaults to the calling process as anchor. A connected SDK browser holds the session active until disconnect, explicit stop or anchor exit.

`browser-tools serve` now runs its shared tab pool in the supervisor. It prints a loopback broker URL and supports the existing `leaseTab` client. The pool starts Chrome on the first lease, counts it against the same browser cap as supervised sessions, and retires it after 15 minutes without leases. `--until-stdin-closes` shuts down the pool when the calling process closes its input. Clients with identical launch settings share one pool and its Chrome, each at its own broker URL; any other setting starts a separate pool, up to the browser cap. A pool allows up to four concurrent leases across its clients. The supervisor does not accept arbitrary Chrome flags on this command; `--no-sandbox` is the one named exception, for containers and Linux hosts without a usable sandbox. The pool launches the Chrome binary the calling process resolves. The daemon sends the pool's `browser_memory`, `tab_lease` and `renderer_crashed` lines back to the clients holding it (each client receives its own `tab_lease` lines): `serve` prints them on stderr, and `serveTabs({ onLog })` receives them in the SDK.

Default supervised screenshots are private files under `artifacts/` in the supervisor state root. They outlive the session and are pruned after seven days on browser start or `session gc`. Use `screenshot --output <path>` outside that managed directory for a file you want to keep. The command refuses to overwrite an existing screenshot.

The same session selector routes `record-gif`, `record-har`, and `record-cdp` to supervisor-owned workers. Use the existing `start`, `status`, and `stop` arguments. Stopping the session requests recorder finalization before Chrome closes. Capture files remain at the requested output paths after the session ends.

Supervised sessions use a fresh profile by default. Choose a copied profile with `--profile <name>` or `--task <name>`; use `--sync` to refresh it from the source or `--include-google` to opt in to copying Google identity. Plain stop keeps a copied profile, while `session stop <id> --clean` removes it. A copy cannot be opened in two live sessions. `session gc` removes inactive copies unused for 14 days; the same sweep runs on browser start. Fresh profiles are always removed on stop.

Use `browser-tools session start --headless --extension <trusted-unpacked-directory>` to install a local extension at launch. Set `BROWSER_TOOLS_SESSION` for `browser-tools extensions load|update` against a session opened with `--extension` or `--extension-debugging`. The SDK equivalents are `startSession({ extensions: [directory] })` and `loadSessionExtension(id, directory)`. No extension is downloaded by these commands.

## Profiles and config

Profile names, account labels, local aliases, and task profile preferences are private local configuration. Do not put account names, emails, account IDs, or machine-specific profile notes in this skill or its references.

Browser Tools stores private config under `~/.agents/browser-tools/config.json` by default. Set `AGENT_CONFIG_DIR` to move all agent config under another root, or `BROWSER_TOOLS_CONFIG_DIR` to move only Browser Tools config.

Out-of-box defaults:

- Config: `~/.agents/browser-tools/config.json`
- Chrome source profile directory: macOS `~/Library/Application Support/Google/Chrome`; Linux selected Chrome/Chromium family under `~/.config` (or absolute `XDG_CONFIG_HOME`), snap Chromium `~/snap/chromium/common/chromium`
- Managed browser cache and copied profiles: `~/.cache/pi-browser-tools`
- Artifact directory: `/tmp`
- Chrome binary: macOS `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`; Linux executable Chrome/Chromium discovery on PATH and common distro/snap launcher locations

The config can override:

```json
{
  "directories": {
    "chromeSourceDir": "~/Library/Application Support/Google/Chrome",
    "cacheDir": "~/.cache/pi-browser-tools",
    "artifactDir": "/tmp"
  },
  "browser": {
    "chromeBin": "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "maxBrowsers": 5
  }
}
```

Environment variables take precedence: `BROWSER_TOOLS_CONFIG_DIR`, `BROWSER_TOOLS_CACHE_DIR`, `BROWSER_TOOLS_ARTIFACT_DIR`, `BROWSER_TOOLS_CHROME_SOURCE_DIR`, `BROWSER_TOOLS_CHROME_BIN`, and `BROWSER_TOOLS_MAX_BROWSERS`. `BROWSER_TOOLS_SLOT_DIR` moves the per-user browser slots to a private directory of their own; it exists for test suites, which would otherwise take or wait for the slots of apps on the same machine, and an app that sets it leaves the shared cap.

### Legacy profile config compatibility

Earlier Browser Tools code imported Chrome profile config helpers from `scripts/browser-control.mjs`. These names remain compatibility aliases to the current Browser Tools config layer: `browserToolsProfilesConfigFile`, `buildChromeProfilesConfig`, `readChromeProfilesConfig`, `writeChromeProfilesConfig`, and `ensureChromeProfilesConfig`. The legacy path constants `CHROME_BIN`, `CHROME_SRC`, `CACHE_DIR`, `PROFILE_DST`, `FRESH_PROFILE_DIR`, and `PROFILE_SYNC_STATE_FILE` also remain exported with their original default paths.

The compatibility constants do not reflect environment variables or private config overrides. New code should use `browserToolsRuntimeConfig`, `browserToolsConfigFile`, `browserToolsChromeSourceDir`, `browserToolsCacheDir`, and `browserToolsArtifactDir` so runtime overrides are honored.

`browser-tools config profiles` creates the profile registry when missing by reading Chrome `Local State`. `browser-tools config profiles --refresh` rescans and rewrites it while preserving task preferences and directory settings. `browser-tools config active-profiles` shows Chrome profiles marked as last-active in `Local State`. `browser-tools config task-profile set <task> --profile "<alias>"` remembers which profile to use for a specialist task. `browser-tools start --profile "<alias>"` and `browser-tools start --task <task>` also create the config on demand.

## Profile Sync

Profile Sync copies allow-listed auth, browser state, extension payloads, and extension state for the resolved Chrome profile folder into a reusable sandbox directory under the configured cache directory. Each clone is keyed by its source directory, profile folder, and Google identity mode, not by CDP port. It copies Chrome `Local State`, cookies, account web data, web data (autofill plus the account OAuth refresh token in `token_service`), preferences, local storage, session storage, transport security state, trust tokens, installed extension payloads, extension cookies, extension rules, extension scripts, and local/managed/sync extension settings when those files exist.

It intentionally does not copy browser caches, history, favicons, service workers, IndexedDB, file system storage, or other large browser-generated data unrelated to matching the profile. Managed Chrome launches with Chrome sync disabled so the sandbox does not sync mutations back through the browser account. It does not use the live Chrome profile as its runtime profile.

### Google identity is excluded by default

A clone is a second live browser. If it carries the source profile's Google session, Google's session-theft protection can revoke the shared rotating session token and log the source Chrome out of Google, even when the clone never opens a Google page (background account reconcile is enough). So by default Profile Sync strips the Google identity from the copied profile: it deletes cookies for the Google ecosystem (google.com and all its account services such as Gmail, Drive, Docs, Photos, Play, Cloud, and Gemini, plus YouTube and related Google-owned domains and country search domains) from the copied Cookies databases, and clears the Google OAuth refresh token from the copied `Web Data` (`token_service`). The domain list lives in `GOOGLE_IDENTITY_DOMAINS` and is easy to extend for new Google services. Only plain-text columns are touched, no cookie values are decrypted, and all other site logins (for example WSJ, Bloomberg, X, Instagram) are preserved. Non-Google workflows (news, X, Instagram, most finance) are unaffected and no longer risk the source Google session.

Pass `--include-google` to keep the Google session in the clone. This is required for Google-backed workflows (for example ai-chat's Gemini provider, or any task that must be signed in to a Google property), and it re-introduces the source-logout risk, so use it only when the workflow genuinely needs Google. Switching the flag forces a fresh sync, because a cached copy made with the other setting is not reused.

The cached profile copy is not live. A site can be logged in in normal Chrome while the managed copy is stale and opens the same site as logged out. For account workflows and browser-authenticated providers, use `--sync` when starting the workflow or whenever auth looks wrong. If a managed browser is already using the stale clone, stop that browser, then start again with the same profile plus `--sync`.

### Cleanup

A plain `browser-tools stop` retains reusable clones. `browser-tools stop --clean` also removes the selected clone after Chrome has released it. `browser-tools gc` removes eligible expired clones and managed artifacts without touching live profiles or unrelated cache entries.

## Concurrency limits and expiration

The supervisor reserves browser slots before launch. The default cap is 5 across dedicated browsers and pools, and it holds per user across all apps and state roots: every supervised Chrome takes one of the per-user slots for its lifetime, whichever daemon launched it. When all are taken, a launch first stops idle shared browsers, then waits up to 30 seconds. Configure the cap with `BROWSER_TOOLS_MAX_BROWSERS` or `browser.maxBrowsers`. Inspect `browser-tools daemon status` for capacity, the daemon's package version, and per-pool members, tabs, waiting leases and open pages.

The supervisor checks whether each session's anchor is still alive. Unanchored sessions have a two-hour lifetime. The default idle timeout is 15 minutes for headless sessions and disabled for headed sessions. Use `start --idle <seconds>` to override it.

## Agent ownership

Follow-up commands resolve a session from the caller's process ancestry. To select a session explicitly, pass `--session <id>` or set `BROWSER_TOOLS_SESSION`. Page commands use the newest ready browser in that session unless you pass `--browser <browserId>`. These selectors are for routing among sessions owned by the same OS user, not an isolation boundary against other processes running as that user.

## Stop safety

Check `browser-tools status` before stopping if the target is unclear. `stop` ends the selected session; `stop --browser <browserId>` stops only that browser. `stop --all` applies to the whole supervisor state root, including other sessions and pooled browsers.

The supervisor records launches and stop requests in its journal. It validates the process start identity, launch marker, fixed debug port, and profile path before signaling a browser. It finalizes recording resources before stopping Chrome and will not delete a profile while it cannot verify release.

## Common workflows

### Start Chrome

```bash
browser-tools start
export BROWSER_TOOLS_SESSION="<id from start output>"
browser-tools config profiles
browser-tools config profiles --refresh
browser-tools config active-profiles
browser-tools config task-profile set finance --profile "<Chrome profile folder or local alias>"
browser-tools start --task finance
browser-tools start --profile "<Chrome profile folder or local alias>"
browser-tools start --profile "<Chrome profile folder or local alias>" --sync
browser-tools start --headless
```

### Check status

```bash
browser-tools status
browser-tools status --session <id>
browser-tools status --session <id> --browser <browserId>
browser-tools daemon status
```

`browser-tools status` reads the daemon inventory. It lists all sessions if no selector is set, or reports the selected session or browser. Each browser lists its active recorder kinds, phases, and worker PIDs without exposing capture paths. Use `record-gif status`, `record-har status`, or `record-cdp status` for the detailed capture report. `daemon status` also reports shared capacity and pool state.

### Headless mode

Add `--headless` to `browser-tools start` to run the managed Chrome without opening a visible window. Use it for automation that does not need the user to watch or interact: navigation, evaluation, scraping, extraction, and screenshots all work the same over CDP. On macOS, the launch opts out of Dock recents so background sessions do not accumulate extra Chrome icons. It launches Chrome's new headless mode (`--headless=new`), which runs the full browser, so the copied profile, cookies, and extensions load exactly as they do in a windowed launch. Old `--headless` is a separate lightweight engine that ignores extensions and is never used.

A headless launch would otherwise advertise a `HeadlessChrome` User-Agent. When the copied profile is signed in to Google, that headless fingerprint trips Google's session-theft protection and logs the source Chrome profile out, while a windowed launch (normal Chrome UA) does not. So a headless launch overrides the User-Agent, browser-wide, to the normal reduced Chrome UA for the installed version, making a headless clone match a windowed one. The override carries no machine-specific data.

```bash
browser-tools start --headless
browser-tools start --profile "<Chrome profile folder or local alias>" --headless --sync
```

Headless is a launch-time choice. To switch a browser between windowed and headless, stop it and start again with or without `--headless`. Pick `--headless` when no user interaction is needed and a windowed launch only when the task intentionally needs the user to see or drive the page.

For a logged-in browser task where current cookies matter, prefer:

```bash
browser-tools start --profile "<Chrome profile folder or local alias>" --sync
```

The supervisor chooses an available fixed loopback debugging port. Select browser sessions by ID, not port; `--port` is deprecated for managed browser commands. `serve --port` still configures the broker's listener, not Chrome.

### Background tabs and focus

Prefer background tabs for automation:

```js
const page = await browser.newPage({ background: true });
```

This avoids stealing OS focus from the user when an agent opens pages. Only call `await page.bringToFront()` when the task intentionally needs the user to see or interact with that tab. Browser Control helpers and generic extractors should keep automation in background tabs by default.

### Navigate and inspect

```bash
browser-tools nav https://example.com
browser-tools eval 'document.title'
browser-tools eval 'document.querySelectorAll("a").length'
browser-tools screenshot --full
```

### Screen size and screenshots

```bash
browser-tools screenshot --viewport 375x667 --mobile
browser-tools screenshot --viewport 375x667 --scale 2 --selector 'table.results'
browser-tools eval --viewport 375x667 --mobile 'document.querySelector("table").getBoundingClientRect().width'
browser-tools nav https://example.com --viewport 375x667 --mobile
```

`--viewport <width>x<height>` sets the screen size in CSS pixels for `screenshot`, `eval`, and `nav`. `--mobile` adds phone behavior (the page's viewport meta tag, touch, overlay scrollbars) and `--scale <n>` sets the device pixel ratio, so `--viewport 375x667 --scale 2` produces a 750x1334 image. `--selector <css>` captures one element, wherever it is on the page.

Rules that keep a capture honest:

- The size lasts for one command. Chrome ties an emulated size to the CDP session that set it, and every command is its own session. Pass `--viewport` to each command that should see the size. The tab is not reloaded and returns to its real size when the command ends.
- Do not set the size with `browser-tools cdp call Emulation.setDeviceMetricsOverride`. The override ends when the call returns, so the next command sees a desktop page even though the call succeeded. The command prints a note on stderr when it is used this way.
- A page that chooses its layout while loading must be loaded at that size: use `nav --viewport`, then repeat `--viewport` on the later commands.
- `screenshot` prints the image size on stderr (`375x667 px`) and the file path on stdout. A viewport capture that does not measure the requested size, or a page whose width changes during the capture, fails with exit code 1. A full-page or element capture is as large as its content. Without `--mobile`, that content is narrower than the viewport by the width of the scrollbar.
- Measure before a full-page or element capture, not after. On a desktop page Chrome drops the scrollbar for such a capture and does not bring it back, so the page is 15 px wider afterwards until it is reloaded. This is Chrome's behavior and is left alone on purpose: putting the scrollbar back takes a window resize that the page can see. A `--mobile` size has no scrollbar and is not affected.
- On a background tab the tool confirms that the page is back at its own size before the command ends, and fails if it is not.
- Check a layout measurement with `eval --viewport` at the same size as the screenshot. A table that reads 1048 px wide on a 375 px page means the size was not applied to that command.

Library code gets the same behavior from `@rezkam/browser-tools/viewport.mjs`:

```js
import { capturePage, withViewport } from '@rezkam/browser-tools/viewport.mjs';

const viewport = { width: 375, height: 667, deviceScaleFactor: 2, mobile: true };
const png = await capturePage(page, { viewport, selector: 'table.results' });
const width = await withViewport(page, viewport, () => page.evaluate(() => innerWidth));
```

Prefer these to Puppeteer's own calls on managed tabs. `elementHandle.screenshot()` waits for a visibility check that never completes on a background tab, which is how Browser Tools opens tabs. `page.screenshot()` captures on Puppeteer's session, so it ignores the scale of a size that another session set. `page.setViewport()` reloads the page whenever the mobile setting changes.

### Record a multi-step interaction as GIF

Use a GIF when the user needs visual inspection or playback of a multi-step browser flow. The recorder captures the active tab selected when recording starts.

```bash
browser-tools record-gif start --output "$PWD/login_process.gif"
# Perform navigation, clicks, typing, or other browser actions.
browser-tools record-gif status --json
browser-tools record-gif stop
```

`start` does not return until it has captured the default 1000 ms pre-action period. Begin actions only after it returns. `stop` captures another 1000 ms post-action period before it writes the final path to stdout. These extra frames keep the first and final states readable and make playback smooth. Both periods stay enabled; optional `--pre-roll-ms` and `--post-roll-ms` values can adjust them from 100 to 10000 ms.

Always pass `--output` with a meaningful, action-specific `.gif` filename, such as `login_process.gif`, `checkout_validation.gif`, or `settings_theme_change.gif`. Generic names such as `recording.gif`, `capture.gif`, and `output.gif` are rejected. Relative paths resolve from the command's working directory. Existing files are preserved unless `--overwrite` is set.

Useful recording options:

- `--fps <1-30>`, default 10
- `--colors <2-256>`, default 128
- `--scale <0.1-2>`, default 1
- `--max-duration <1-3600>`, default 120 seconds
- `--pre-roll-ms <100-10000>`, default 1000
- `--post-roll-ms <100-10000>`, default 1000

Stop recording first if you need its output before stopping Chrome. The daemon owns the recording worker, bounds its runtime with `--max-duration`, and finalizes it during session teardown. If the session anchor exits, the recorder saves the evidence it already has without waiting for optional post-capture frames or network events. An explicit recorder stop still honors the configured capture tail. Use `record-gif status` to inspect the recording. A recording stays tied to its original tab. If an interaction opens and moves to another tab, stop the current GIF and start another recording with a name that describes the new tab's flow.

### Review recorded GIF frames

After every multi-step visual recording, probe the media and build a contact sheet:

```bash
browser-tools review-gif ./login_process.gif
```

The command uses ffprobe to read the frame count, duration, frame rate, and dimensions. It then uses ffmpeg to sample frames across the GIF and tile them into a PNG. Defaults are 2 sampled frames per second, 480-pixel frame width, and a 4 by 4 sheet. For GIFs that would exceed the sheet's 16 cells, it lowers the sampling rate so the contact sheet still represents the full duration.

Default outputs are derived from the meaningful GIF name:

```text
./.gif-review/login_process-contact-sheet.png
./.gif-review/login_process-review.json
```

The review directory uses owner-only mode `0700`. The contact sheet and JSON metadata use owner-only mode `0600`, matching the source recording's privacy boundary.

Read the contact sheet image and verify all three parts of the visual story:

1. Initial state before the first action
2. Important intermediate action states
3. Final state after the last action

If the beginning or ending is not readable, record again with longer `--pre-roll-ms` or `--post-roll-ms`. If an important intermediate action is missing, increase review `--fps`, increase `--columns` or `--rows`, or record the interaction at a higher `record-gif --fps` value.

Useful review options:

- `--out-dir <path>`
- `--fps <0.1-30>`, maximum sampling rate, default 2
- `--width <64-1920>`, default 480
- `--columns <1-10>`, default 4
- `--rows <1-10>`, default 4
- `--json`, prints the same report stored in the review JSON

For direct debugging, these commands show the underlying short-GIF process:

```bash
mkdir -p .gif-review
ffprobe -v error -count_frames \
  -show_entries stream=nb_read_frames,duration,r_frame_rate \
  -of default=nw=1 login_process.gif
ffmpeg -v error -i login_process.gif \
  -vf "fps=2,scale=480:-1,tile=4x4" \
  -frames:v 1 .gif-review/login_process-contact-sheet.png
ls -lh .gif-review/login_process-contact-sheet.png
```

Prefer `browser-tools review-gif` for normal use because it validates inputs, chooses a sampling rate that fits the sheet, uses meaningful output names, and writes machine-readable metadata.

### Record filtered HTTP traffic as HAR

Use HAR capture to observe the network behavior caused by a browser interaction:

```bash
browser-tools record-har start \
  --output "$PWD/checkout_api_network.har" \
  --preset api \
  --url-pattern '**/api/**' \
  --method GET,POST

# Perform the interaction in the managed browser.

browser-tools record-har status --json
browser-tools record-har stop
```

`start` attaches a new CDP session in the selected browser to the active tab and enables the Network domain before returning. `stop` waits for selected in-flight requests to finish and for a quiet period before writing standard HAR 1.2. Stop capture before stopping Chrome.

Resource presets:

- `api`: XHR, Fetch, Preflight, EventSource
- `page`: Document, Script, Stylesheet, XHR, Fetch
- `all`: every supported Network resource type

Supported `--resource-type` values are `Document`, `Stylesheet`, `Image`, `Media`, `Font`, `Script`, `TextTrack`, `XHR`, `Fetch`, `Prefetch`, `EventSource`, `Manifest`, `SignedExchange`, `Ping`, `CSPViolationReport`, `Preflight`, `FedCM`, and `Other`. Values are case-insensitive. Explicit resource types without `--preset` narrow capture to only those types. With a preset, explicit types extend it. WebSocket traffic requires raw CDP capture because it uses dedicated WebSocket protocol events rather than the HTTP loading events projected into HAR.

List-valued filters can be repeated or comma-separated. URL pattern flags must be repeated for multiple patterns, and each pattern is preserved verbatim so commas can match URL text:

- `--resource-type` and `--exclude-resource-type`
- `--url-pattern` and `--exclude-url-pattern`, using `*` and `?` globs
- `--method` and `--exclude-method`
- `--status` and `--exclude-status`, with values such as `200-299` or `404`
- `--mime-type` and `--exclude-mime-type`, using globs
- `--min-size` and `--max-size`, using encoded response bytes

Content and lifecycle controls:

- `--capture headers,bodies,timing`, all enabled by default; omitting `headers` also omits parsed request cookies
- `--max-body-bytes`, default 1 MiB per request or response body
- `--idle-ms`, default 500 ms quiet period on stop
- `--drain-timeout-ms`, default 5000 ms maximum drain wait
- `--max-duration`, default 300 seconds
- `--redact`, explicit filtering of sensitive-looking values
- `--overwrite`, explicit replacement of an existing output

HAR captures preserve raw debugging evidence by default, including authorization, cookies, API keys, tokens, and request or response bodies. Add `--redact` to filter sensitive-looking headers, query parameters, cookies, JSON fields, form fields, URL-valued headers, and initiator URLs while preserving structure. Binary response bodies use HAR base64 encoding. Outputs use owner-only file mode `0600`, but are not encrypted. The Browser Tools owner token is only used to authorize the CDP connection and is never written into the capture.

HAR represents HTTP request and response exchanges. Use raw CDP capture for WebSocket handshakes and frames, protocol events outside Network, or details that HAR cannot represent.

### Extract a network recipe

Convert a HAR into a compact chronological file that another agent can inspect:

```bash
browser-tools extract-har "$PWD/checkout_api_network.har" \
  --output "$PWD/checkout_api_recipe.json" \
  --preset api \
  --url-pattern '**/api/**'
```

The recipe preserves request order, resource type, method, URL, query parameters, headers, request body, response status, response body sample, timing, and failures. Its default `api` preset removes documents, scripts, images, fonts, and other page noise. It accepts the same resource, URL, method, status, and MIME filters as HAR capture.

`extract-har` does not execute or replay requests. Treat the recipe as evidence for authoring a separate script. Before executing any resulting script, identify dynamic values, authentication dependencies, anti-CSRF data, write side effects, retry behavior, and ordering constraints. Recipe files preserve source HAR values by default and use owner-only mode `0600`. Add `--redact` when exact sensitive values are not needed.

### Record raw CDP events

Use raw JSONL when an agent needs protocol details that HAR omits:

```bash
browser-tools record-cdp start \
  --output "$PWD/checkout_network_events.jsonl" \
  --domain Network \
  --event 'Network.*' \
  --exclude-event Network.dataReceived

# Perform the interaction.

browser-tools record-cdp status --json
browser-tools record-cdp stop
```

Each line contains `timestamp`, `elapsed_ms`, `method`, and `params`. Use repeated `--domain` to enable domains, repeated `--event` to include exact names or wildcards, and repeated `--exclude-event` to remove noisy events. If no selection is given, the recorder enables Network and captures `Network.*`.

Most event domains use `Domain.enable`. For a domain with another activation mechanism, use `--skip-enable <domain>` and one or more session setup calls:

```bash
browser-tools record-cdp start \
  --output "$PWD/target_lifecycle_events.jsonl" \
  --domain Target \
  --skip-enable Target \
  --setup '{"method":"Target.setDiscoverTargets","params":{"discover":true}}' \
  --event 'Target.*'
```

Setup methods use the same lifecycle safety block as direct CDP calls. Other controls are `--post-wait-ms` (default 500), `--max-duration` (default 300 seconds), `--max-events` (default 100000), `--redact`, and `--overwrite`. JSONL output preserves raw event payloads by default and uses owner-only mode `0600`. The event limit is a hard output bound, including during bursts and the post-wait period.

### Send direct CDP calls

Send a single method through a scoped CDP session attached to the active tab:

```bash
browser-tools cdp call Runtime.evaluate \
  --params '{"expression":"document.title","returnByValue":true}'
```

Use `--params-file <path>` rather than inline JSON when parameters may be sensitive. Results preserve raw protocol values by default. Add `--redact` when exact sensitive values are not needed. Known lifecycle-bypass methods that close or crash the active page or Chrome, dispose contexts, detach targets, attach directly to the browser target, or tunnel nested protocol messages are blocked so the supervisor remains responsible for lifecycle changes.

Direct CDP calls can mutate the sandboxed page or profile. Inspect the protocol method before calling it.

HAR and raw CDP recorders stay tied to the active tab selected at `start`. If the interaction changes to another tab or popup, stop and start a new meaningfully named capture for that target.

### Pick DOM elements

```bash
browser-tools pick "Click the price element"
```

In the browser:

- Click: select one element and finish
- Cmd/Ctrl+Click: add to multi-selection
- Enter: finish multi-selection
- Esc: cancel

## Implementation notes

`scripts/session.mjs` is the client entry point for session start, selection, and stop. `scripts/daemon.mjs` and `scripts/supervisor-*.mjs` handle lifecycle, recovery, pooled browsers, and recorder workers. `scripts/browser-control.mjs` provides profile configuration, launch arguments, and client-side CDP helpers.

The supervisor owns recording lifecycle through `scripts/supervisor-recorders.mjs` and `scripts/supervisor-recording-worker.mjs`. `scripts/gif-recorder.mjs` implements pre-action and post-action capture and periodic Puppeteer page capture. It sends each real page frame to ffmpeg as it is captured instead of accumulating frames in Node memory until stop. Periodic capture is required because Chrome emits native screencast frames only when the page paints, which cannot guarantee static pre-action and post-action frames.

`scripts/review-gif.mjs` owns post-recording media probing, bounded frame sampling, contact-sheet generation, and review metadata. It does not connect to Chrome.

`scripts/har-capture.mjs` implements Network event projection, body bounds, request draining, and HAR output for the supervisor worker. `scripts/extract-har.mjs` owns non-executable chronological recipe extraction.

`scripts/cdp-event-capture.mjs` implements raw event selection for the supervisor worker's private JSONL output. `scripts/cdp.mjs` owns direct calls. `scripts/cdp-common.mjs` owns shared resource vocabulary, glob and status matching, redaction, meaningful private output paths, lifecycle-method blocking, and owner-validated active-tab sessions.

Generic extractors should use `scripts/resource-helper.mjs` for shared lifecycle. Domain-specific workflows should live in specialist skills and call Browser Tools as a dependency.
