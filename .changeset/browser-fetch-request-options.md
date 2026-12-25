---
"@maple-dev/browser": patch
---

With tracing on, `fetch(url, request)` goes to `url`. It was sent to the URL of the `Request` passed as the options.
