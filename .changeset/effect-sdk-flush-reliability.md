---
"@maple-dev/effect-sdk": minor
---

The flushable presets (`MapleFlush.make`, the Cloudflare `make`) no longer let one refused batch block a signal:

- A 413 halves the request until only the oversized items are dropped; the rest still arrive.
- Any other permanent 4xx (not 408 or 429) drops the batch instead of retrying it ahead of newer telemetry forever. It is logged once per status.
- A `Retry-After` on a 429 or 5xx sets the cooldown (bounded to 1s..10min) instead of the fixed 60s.
- Requests carry at most 1000 items.

`onDrop` is now accepted by `MapleFlush.make` (server and client) and the Cloudflare `make`, and reports spans or log records dropped because a buffer was full or the endpoint refused them. Every `ExportDrop` now carries a `reason`, `"queue_full"` or `"rejected"`. A throwing `onDrop` no longer escapes into the export.
