---
"@maple-dev/effect-sdk": patch
---

`dispose()` on the flushable presets now sends what a failed flush left in its 60s cooldown, and the spans, logs and metrics that land while its POST is in flight. `MapleEvents` sends its last batch in `maxBatchSize` chunks when its scope closes and refuses `track` afterwards.
