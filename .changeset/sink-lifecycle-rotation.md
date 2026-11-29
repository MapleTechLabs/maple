---
"@maple/browser-session": patch
"@maple/sdk-core": patch
---

A rotated session's event sink hands rows it has not sent (held back by ingest's backoff, or answered with a retry after the rotation) to the next session's sink instead of dropping them. The offline queue closes its database only after an in-flight resend settles, so batches it sent are deleted rather than sent again, and refuses stashes and resends once stopped.
