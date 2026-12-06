# @rezkam/browser-tools

Managed Chrome automation with isolated profiles and supervised sessions. Connections use the pinned Rebrowser Puppeteer backend to reduce library-specific automation signals; this does not guarantee undetectability or provider access. Browser Tools can drive pages, inspect the DOM, capture visual and network evidence, and extract page content without connecting to or stopping your main Chrome.

This repository provides both the `browser-tools` skill and the `@rezkam/browser-tools` npm package. The skill uses the same CLI that the package installs.

## Features

- **Isolated browser sessions:** launch windowed or headless Chrome with a fresh profile or a copied Chrome profile, including existing site sessions and extensions.
- **Managed lifecycle:** one supervisor tracks browser sessions and pooled Chrome, verifies process identity before stopping, and reclaims idle browsers.
- **Page control and inspection:** navigate tabs, evaluate asynchronous JavaScript, take viewport or full-page screenshots, and interactively pick single or multiple DOM elements.
- **Page extraction:** collect article-like links and nearby timestamps, or extract readable article text from the active tab.
- **Visual evidence:** record an active-tab interaction as a GIF, then generate a sampled contact sheet and JSON metadata for review.
- **Network and protocol tooling:** capture filtered HAR 1.2 traffic, extract a chronological request recipe, record selected raw CDP events, and send guarded CDP calls to the active tab.
- **Local profile configuration:** discover Chrome profiles, create private aliases, and associate one or more profiles with a task.

## Install

Install the skill when Browser Tools should be discoverable as an automation skill:

```bash
npx skills add rezkam/browser-tools
```

Install the package for the global CLI and programmatic exports:

```bash
npm install -g @rezkam/browser-tools
```

Commands can also run without a global install:

```bash
npx @rezkam/browser-tools <command>
```

Browser Tools requires macOS or Linux, installed Google Chrome or Chromium, and Node.js 22.12 or newer. GIF recording and review additionally require `ffmpeg` and `ffprobe`:

```bash
brew install ffmpeg             # macOS
sudo apt-get install ffmpeg     # Debian and Ubuntu
```

## Linux

Linux discovers executable Chrome/Chromium launchers on PATH and common distro locations, including the normal snap launcher. Explicit `BROWSER_TOOLS_CHROME_BIN` or `browser.chromeBin` config wins; no browser or OS packages are installed automatically. Use `browser-tools start --headless` without a display; headed mode needs a working X11 or Wayland session. Chromium sandboxing stays enabled. Root, containers, or restrictive AppArmor/user-namespace policies may need operator setup, never an automatic `--no-sandbox` fallback.

Profile discovery follows the selected browser family/channel under `${XDG_CONFIG_HOME:-~/.config}` (`google-chrome`, `google-chrome-beta`, `google-chrome-unstable`, or `chromium`); snap Chromium uses `~/snap/chromium/common/chromium`. Override with `BROWSER_TOOLS_CHROME_SOURCE_DIR` or `directories.chromeSourceDir`. `browser-tools config profiles` enumerates Local State into private local config.

Profile copying requires `rsync` and `sqlite3` (for default Google identity exclusion). Close the source browser before copying for a consistent snapshot; copying a live SQLite database is not an atomic backup. Copies stay private and source locks are never removed. Run as the same OS user, browser family, and unlocked desktop secret-store session: copied cookies may not decrypt without the original Libsecret/KWallet keyring or D-Bus session. Browser Tools never switches to basic password storage or promises portable logins. Extensions depend on Chromium build/policy and are not guaranteed merely because their files were copied.

Snap confinement may deny the default cache or artifact paths. Set `BROWSER_TOOLS_CACHE_DIR` and `BROWSER_TOOLS_ARTIFACT_DIR` to private locations permitted by the installed snap; do not bypass confinement by automatically invoking internal snap executables. Snap launcher discovery is supported, but distro-specific confinement/refresh/keyring behavior requires host validation. Flatpak, Windows, encrypted login migration across users/hosts, and extension execution are not covered by the native compatibility guarantee.

Local verification covers sandboxed Linux ARM64 Chromium navigation, eval, screenshots, ownership rejection, fixed-port endpoint identity and cleanup. CI runs unit/contracts and fresh-browser smoke on Linux and macOS (direct executable on hosted macOS); native NSWorkspace routing has a fixture contract, not a real desktop Dock/keychain validation. Real keyrings, headed Linux, snap confinement, and extensions require separate environment-specific verification. Puppeteer API and CLI contracts are retained; no Patchright migration is included.

## Quick start

```bash
browser-tools start --headless
export BROWSER_TOOLS_SESSION="<id from start output>"

browser-tools nav https://example.com
browser-tools eval 'document.title'
browser-tools screenshot --full

browser-tools stop --clean
```

Use `--profile "<profile or alias>"` when an existing login is needed, `--sync` to refresh the copied profile, or `--task <task>` to use configured task profiles.

## CLI capabilities

| Area | Commands | What they do |
| --- | --- | --- |
| Browser lifecycle | `start`, `status`, `stop`, `gc` | Launch, inspect and stop Chrome sessions; prune expired local data |
| Extensions | `extensions load`, `extensions update` | Load trusted unpacked extensions or reload updated files while retaining identity and settings |
| Profile configuration | `config` | Discover profiles, list active profiles, and manage task-to-profile mappings |
| Page control | `nav`, `eval`, `screenshot` | Navigate the active tab or a new background tab, run page JavaScript, and capture PNG screenshots of the viewport, the full page, or one element, optionally at a set screen size |
| DOM inspection | `pick` | Select one or more visible elements and return tag, id, class, text, HTML, and parent information |
| Page extraction | `scrape-page`, `extract-article` | Extract article-like links with timestamps or readable article text from the active tab |
| Visual recording | `record-gif`, `review-gif` | Record an interaction with pre-roll and post-roll frames, then create a contact sheet and metadata report |
| HTTP capture | `record-har`, `extract-har` | Capture filtered active-tab traffic and derive a compact, non-executable request recipe |
| Chrome DevTools Protocol | `record-cdp`, `cdp` | Record selected raw protocol events or send one guarded direct method call |
| Shared tabs | `serve` | Share one lean Chrome between clients with the same settings and lease its tabs, a bounded number at a time, each for a bounded time |

Run `browser-tools --help` for the command list. Commands with detailed option references, such as `record-har`, `record-cdp`, and `review-gif`, also support command-level `--help`.

## Safety model

- Managed Chrome always uses a separate user data directory. Copied profiles are snapshots and never run against the live Chrome profile.
- Select a session explicitly with `--session <id>` or `BROWSER_TOOLS_SESSION`. The supervisor socket is private to the OS user; session IDs are selectors, not a security boundary.
- Google identity data is removed from copied profiles by default to protect the source session. `--include-google` is an explicit opt-in for Google-backed workflows.
- The supervisor chooses internal debugging ports and counts pooled and dedicated Chrome against a shared cap. The daemon reads `BROWSER_TOOLS_MAX_BROWSERS` or `browser.maxBrowsers` at startup (default: 5). The cap holds per user across every app and state root: each supervised Chrome holds one of that many per-user slots while it runs. A launch that finds every slot taken first stops shared browsers that hold no tabs, then waits up to 30 seconds before failing with `browser capacity reached`. After a cap reduction, it re-adopts verified browsers but refuses new launches until capacity is available. `daemon status` reports the limits, and `stop --all` closes all sessions. The global stop cannot be combined with a positional session ID, `--session`, `--browser`, or `--clean`. The legacy `stop --status` spelling routes to `status` and cannot be combined with `--all` or `--clean`. Use `status --stream` for a global NDJSON snapshot: one `{"session": ...}` line per session, followed by `{"count": N}`. Treat output without the final count as incomplete. Like global `status`, it does not refresh session idle timers.
- `start` returns a session `id` and a `browserId`. Repeated CLI starts under the same inferred anchor add browsers to that session, and `start --session <id>` joins it explicitly. Page commands default to the most recently launched browser; use `--browser <browserId>` to select another in the same session. `stop --browser <browserId>` stops only that browser, while `stop` ends the session. SDK equivalents are `startSession({ sessionId })`, `connectSession(sessionId, { browserId })`, and `stopSession(sessionId, { browserId })`.
- If a dedicated Chrome exits unexpectedly, the supervisor retires that browser and releases its slot even when the anchor is still alive. Other browsers in the session remain available. Reusable profile clones are retained.
- Headless sessions default to a 15-minute idle timeout and refuse to launch if Chrome's version cannot be determined. Headed sessions with a live anchor have no idle timeout by default. Use `start --idle <seconds>` to override the idle timeout. The CLI normally anchors sessions to a supervising process and reuses the one matching session for subsequent commands. Set `start --anchor-pid <pid>` to choose an anchor explicitly. If no suitable ancestor is found or an anchor has multiple sessions, select one with `--session <id>` or `BROWSER_TOOLS_SESSION`. A dedicated session without a verifiable anchor has a two-hour lifetime backstop, even if active. A confirmed anchor exit still triggers immediate cleanup on the next sweep.
- SDK lifecycle calls use `startSession` and `stopSession` from `@rezkam/browser-tools/session.mjs`. Replace legacy `startChrome` and `stopChrome` calls with these methods and pass a session ID, not a port or owner token. `connectBrowser` and `withBrowser` still provide an in-process browser connection.
- HAR files, extracted recipes, raw CDP events, and GIF review artifacts are written as private local files. Network and protocol output preserves exact evidence by default, with `--redact` available when sensitive values are not needed.
- `extract-har` only describes captured requests. It does not execute or replay them. Known direct CDP methods that bypass managed-browser lifecycle controls are blocked.

Browser Tools stores local configuration under `~/.agents/browser-tools`. The supervisor stores profiles and default screenshots under its state root, which can be overridden with `BROWSER_TOOLS_CACHE_DIR`. Derived outputs such as HAR recipes and GIF reviews stay beside their input files.

For detailed ownership rules, profile behavior, capture filters, and command options, see the repository's [SKILL.md](https://github.com/rezkam/browser-tools/blob/main/SKILL.md) and [Browser Control reference](https://github.com/rezkam/browser-tools/blob/main/references/browser-control.md).

## Extensions

Load a trusted unpacked extension when starting a managed browser:

```bash
browser-tools start --headless --extension /absolute/path/to/extension
# Repeat --extension to load multiple extensions.
```

Startup verifies the manifest and, for service-worker extensions, that a worker of that version reached the activated state before reporting ready. A worker script that fails to evaluate is reported as a failed load or update. A failed initial load stops the newly created browser. Loading into an existing owned session instead requires that it was started with `--extension-debugging`:

```bash
browser-tools extensions load /absolute/path/to/extension --port <reported-port>
# After replacing the trusted files in the same directory:
browser-tools extensions update /absolute/path/to/extension --port <reported-port>
```

Both commands require a supervised session with extension debugging enabled. Updates reload without uninstalling, retaining the extension ID and settings; use the same directory or a manifest with a stable key. Changing an extension's key changes its identity. Extension-debugging permissions are fixed at launch, explicit, and part of browser reuse checks. Do not load untrusted extensions: they can access site data in the managed profile.

Browser Tools does not download extensions or silently enable their online updaters. The caller owns trusted downloads, signature/digest validation, rule freshness and application-specific configuration. Applications should retain their existing verified download and configuration workflow and check the active network rules. A loaded worker alone does not prove provider rules are enabled.

## Programmatic use

```js
import { activePage, connectBrowser, withBrowser } from '@rezkam/browser-tools';
import { startSession, stopSession } from '@rezkam/browser-tools/session.mjs';
import { runBrowserResource } from '@rezkam/browser-tools/resource-helper.mjs';
import { loadManagedExtension } from '@rezkam/browser-tools/extensions.mjs';
```

`connectBrowser(sessionId, { browserId })` and `withBrowser(sessionId, callback, { browserId })` use the supervisor. They no longer accept a port or owner token.

For extensions, use `startSession({ extensionDebugging: true, ...options })`, then `loadManagedExtension({ directory, sessionId, browserId })`. Only load trusted local extensions. The resource helpers likewise accept `sessionId` and optional `browserId` instead of port and owner-token options.

The root package export and `@rezkam/browser-tools/browser-control.mjs` both expose the browser lifecycle and connection module. The resource helper export provides the shared lifecycle for generic extractors.

### Console and page-error events

The Rebrowser backend does not send `Runtime.enable`, because pages can detect it. As a result `page.on('console')` and `page.on('pageerror')` receive nothing, without an error. Page evaluation, navigation, network events, and `exposeFunction` are unaffected. Browser Tools keeps that protection on and offers no way to turn it off. Read page state with `page.evaluate` instead, or have the page report through `exposeFunction`.

### Screen size and screenshots

```bash
browser-tools screenshot --viewport 375x667 --mobile --port <reported port>
browser-tools eval --viewport 375x667 --mobile 'innerWidth' --port <reported port>
```

`--viewport <width>x<height> [--mobile] [--scale <n>]` works on `screenshot`, `eval`, and `nav`, and `screenshot --selector <css>` captures one element. The size lasts for that one command, because Chrome drops an emulated size when the CDP session that set it ends. For the same reason a size sent with `browser-tools cdp call Emulation.setDeviceMetricsOverride` is gone before the next command runs. `screenshot` reports the image size on stderr and fails when a viewport capture does not match the requested size.

```js
import { capturePage, withViewport } from '@rezkam/browser-tools/viewport.mjs';

const viewport = { width: 375, height: 667, deviceScaleFactor: 2, mobile: true };
const png = await capturePage(page, { viewport, selector: 'table.results' });
```

Use `capturePage` on managed tabs in place of Puppeteer's `elementHandle.screenshot()`, which never finishes on a background tab, and `page.screenshot()`, which ignores the scale of a size set on another session.

### Shared tabs

`browser-tools serve` starts a tab broker and prints `{"url": ...}` once it listens. Chrome starts with the first lease, without extensions, component apps, a startup window or background networking.

```js
import { connectLeasedTab } from '@rezkam/browser-tools';
import { leaseTab } from '@rezkam/browser-tools/tab-broker.mjs';

const lease = await leaseTab(brokerUrl, { client: 'quotes' });
const { browser, page } = await connectLeasedTab(lease);
try {
  await page.goto('https://example.com/');
} finally {
  await browser.disconnect();
  lease.release();
}
```

- Clients whose Chrome would launch identically share one: same Chrome binary, sandbox, headless mode, proxy (flag and `*_PROXY` variables), display, locale, timezone, `--max-tabs`, `--tab-seconds` and `--port`. Ten requests from three such processes use one Chrome. A client with any other setting gets a Chrome of its own, so no client inherits another's proxy or sandbox. Each client gets its own broker URL and its own log lines, and the shared Chrome stops when the last client leaves.
- At most `--max-tabs` tabs (default 4) are leased at once across the clients sharing a Chrome; later leases wait. A free tab goes to the waiting client holding the fewest (on a tie, the one served longest ago), so one client's burst cannot starve another.
- Each tab has a browser context of its own, so tabs share no cookies or storage, and downloads are refused.
- A tab is taken back after `--tab-seconds` (default 120), and `lease.ended` then settles with `'expired'`. A client that exits gives its tab back, because a lease is an open HTTP request.
- With `--proxy-server`, every request goes through the proxy, loopback addresses and WebRTC included.
- `--no-sandbox` starts Chrome without its sandbox, for containers and Linux hosts that restrict unprivileged user namespaces.
- The broker starts the Chrome its caller resolves (`BROWSER_TOOLS_CHROME_BIN` or config), even when another client started the shared daemon.
- `--until-stdin-closes` stops the broker, and its Chrome, when the parent holding its stdin goes away.
- On Linux the broker logs Chrome's memory every 15 seconds as a `browser_memory` JSON line on stderr (proportional set size by process type), and each finished lease as a `tab_lease` line with its wait, hold time and how it ended. A page whose renderer dies, for example killed under memory pressure, is reported to every client as a `renderer_crashed` line with the page URL.
- Clients sharing a Chrome can reach each other's tabs over its debugging endpoint, as any process of the same user can. Keep clients that must not see each other's pages on different settings (for example, a guarding proxy).

## Development

```bash
npm test             # Unit and CLI contract tests
npm run test:e2e     # Real Chrome and ffmpeg integration tests
npm run validate     # Full validation suite
```

## License

Apache-2.0
