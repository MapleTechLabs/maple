---
"@maple-dev/browser": patch
---

`fetch()` gets a `Request` made in another frame as it is, instead of requesting `/[object Request]`, and a URL or option `fetch` refuses rejects as it does without the SDK instead of throwing.
