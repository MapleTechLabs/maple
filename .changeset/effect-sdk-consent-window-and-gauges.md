---
"@maple-dev/effect-sdk": patch
---

Observable metrics registered with `Metric.registerUnsafe` now export from `MapleFlush.make` and the Cloudflare `make`. Effect's snapshot read them, but the presets dropped them because they never record an update. A sealed buffer reads them once, and never before consent.
