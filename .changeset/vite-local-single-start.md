---
"@maple-dev/vite": patch
---

`mapleLocal()` starts one local server when two dev servers in the same process start on the same store at once, and no longer hands out a reused server that a release had just dropped.
