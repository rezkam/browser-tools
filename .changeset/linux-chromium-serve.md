---
"@rezkam/browser-tools": patch
---

Supervised Chrome now starts on Linux with Playwright and distro Chromium builds. These rewrite their command line as one string, which only Snap Chromium was recognized as doing, so every launch failed with `Cannot verify the Chrome debugging listener` and its cleanup leaked the browser. A flattened command line is now accepted whenever the kernel's executable path is exactly its prefix.

`browser-tools serve` gains `--no-sandbox` for containers and Linux hosts that restrict unprivileged user namespaces, and the pool now launches the Chrome its caller resolves (`BROWSER_TOOLS_CHROME_BIN` or config) even when another client started the shared daemon.
