---
"@maple-dev/effect-sdk": patch
---

The browser client redacts credentials in the URL of HTTP client spans, and applies `privacy.sanitizeUrl` to it.
