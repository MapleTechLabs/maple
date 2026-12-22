---
"@maple-dev/effect-sdk": patch
---

`track()` with an invalid `timestamp` drops the event with a console warning instead of throwing into the caller.
