---
"@maple-dev/effect-sdk": patch
---

`MapleEvents` gives up on an ingest endpoint that has not answered after 15 seconds, so it no longer blocks later flushes or `dispose()`. A `flush` its caller cancels or times out still posts the events it took.
