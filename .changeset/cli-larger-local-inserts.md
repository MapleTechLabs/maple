---
"@maple/cli": patch
---

`maple start` stores large exports faster: an export of more than 200 KB of rows now goes into the database in pieces of up to 4 MB (one row larger than that still goes in by itself), so 1,000 spans are answered about four times sooner.
