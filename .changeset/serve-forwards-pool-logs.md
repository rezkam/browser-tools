---
"@rezkam/browser-tools": patch
---

`browser-tools serve` prints the pool's `browser_memory` and `tab_lease` lines on stderr again. Since 3.0.0 the pool runs in the supervisor daemon, whose output is discarded, so those lines were lost. The daemon now sends them to the client holding the pool, and SDK callers receive them through `serveTabs({ onLog })`.
