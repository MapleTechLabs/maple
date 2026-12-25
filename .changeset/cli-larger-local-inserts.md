---
"@maple/cli": patch
---

`maple start` stores large exports faster: up to 4 MB of rows now go into one insert instead of 200 KB, so an export of 1,000 spans is answered about five times sooner.
