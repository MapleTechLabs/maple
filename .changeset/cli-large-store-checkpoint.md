---
"@maple/cli": patch
---

`maple checkpoint` and `maple restore` no longer give up on a large store. The last check reopens the restored copy in a new process, and that process was stopped after 30 seconds however much data it had to load.
