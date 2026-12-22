---
"@maple-dev/alchemy": patch
---

Removing `signing_secret` from a webhook alert destination clears it, so its requests stop being signed with the old secret.
