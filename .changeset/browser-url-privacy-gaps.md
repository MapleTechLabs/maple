---
"@maple-dev/browser": patch
---

`privacy.sanitizeUrl` also covers what `shutdown()` flushes, and `url.full` and `http.url` are redacted when they are set after a span started.
