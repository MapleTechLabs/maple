---
"@maple/cli": patch
---

`maple start` no longer inserts spans a second time when an insert shared by several exports fails after the spans were written.
