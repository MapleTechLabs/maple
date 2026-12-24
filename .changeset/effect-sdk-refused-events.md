---
"@maple-dev/effect-sdk": patch
---

`MapleEvents` now warns when Maple stores fewer events than it was sent, and says why events are dropped: a name longer than 128 bytes or one starting with `$` that Maple does not support, or a `timestamp` more than 30 days old or a day ahead. Until now a backfill of older events looked like it had worked.
