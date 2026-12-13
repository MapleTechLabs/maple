---
"@maple-dev/effect-sdk": minor
---

The browser `Maple.layer` now runs the same engine as `MapleFlush.make`, scoped to the layer. It sends pending telemetry when the tab is hidden or closes, which the old layer did not, so the last seconds of a session are no longer lost. It still leaves the page's global error handlers and Web Vitals alone, and `OtlpExporter.Flusher` still flushes it.

- With `privacy.requireConsent`, metrics are now exported after the grant, counting only what was recorded since. A span that started before the grant is still never exported.
- `tracerExportInterval` and `loggerExportInterval` set one send interval (the shorter wins, default 5s). `shutdownTimeout` bounds the final flush.
- `maxBatchSize`, `maxQueueSize` and `metricsExportInterval` are deprecated and ignored: requests carry at most 1000 items, buffers hold 10,000 per signal, and metrics go out with spans and logs.
