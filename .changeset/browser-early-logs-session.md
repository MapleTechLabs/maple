---
"@maple-dev/browser": patch
---

Logs written before `MapleBrowser.init()` now carry the session and user they belong to, so they show up on the session. Before, they were exported without either.
