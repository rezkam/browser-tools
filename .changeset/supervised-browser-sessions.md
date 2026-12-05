---
"@rezkam/browser-tools": major
---

Replace port and owner-token browser control with supervised sessions. Use the session ID returned by `browser-tools start` with `--session` on follow-up commands, or pass that ID to `connectBrowser()` when using the SDK.

The supervisor manages dedicated and pooled browsers, recorder workers, profile cleanup, and recovery after a daemon restart. Concurrent supervisors reserve distinct debugging ports during startup and verify listener ownership before connecting.
