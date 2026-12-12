---
"@maple-dev/effect-sdk": patch
---

`MapleFlush.make` and the Cloudflare `make` no longer export a span that started before consent was granted, or one that lived through a revoke and a new grant. A span now exports only if capture was open when it started and has stayed open since. Observable metrics registered with `Metric.registerUnsafe` now export from the flushable presets; they were read by Effect's snapshot but dropped because they never record an update.
