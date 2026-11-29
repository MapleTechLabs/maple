---
"@maple/browser-session": patch
"@maple-dev/effect-sdk": patch
---

Stopping the Effect SDK client session no longer drops events emitted while the final flush is in flight; they queue for the next session's sink, as in the browser SDK.
