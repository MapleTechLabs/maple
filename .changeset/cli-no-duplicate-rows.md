---
"@maple/cli": patch
---

`maple start` no longer stores spans twice when an insert shared by several exports fails after the spans were written.
