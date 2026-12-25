---
"@maple-dev/browser": patch
---

Cancelling a streamed response stops its download for JSON lines and the other streaming media types, as it does for event streams. The span of such a response ends at its headers.
