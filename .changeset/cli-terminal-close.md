---
"@maple/cli": patch
---

Closing the terminal now shuts a foreground `maple start` down cleanly, so the next start no longer finds the store dirty.
