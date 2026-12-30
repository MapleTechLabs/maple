---
"@maple-dev/effect-sdk": patch
---

`MapleEvents` now warns when more than 1,000 events wait to be sent and it drops the oldest. Until now a fast backfill lost events without a word.
