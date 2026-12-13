---
"@maple-dev/effect-sdk": patch
---

`MapleFlush.make` and the Cloudflare `make` now encode metrics the way `Maple.layer` (Effect's `OtlpMetrics`) does, so the same metric reads the same in Maple whichever preset sent it:

- Metrics carry their unit (`unit` / `time_unit` attributes, mapped to `ms`, `s`, `By` and so on) and a `startTimeUnixNano` from when the SDK started.
- Bigint counters and gauges export as integers, exact past 2^53, instead of doubles.
- Series of one metric are data points of one OTLP metric rather than repeated metrics.
- A frequency metric names its value with the `key` attribute, as Effect does (it was `value`).
- Bigint resource attributes are no longer rounded, and `NaN` or `Infinity` values are sent as OTLP/JSON strings instead of `null`.
