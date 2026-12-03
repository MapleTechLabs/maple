---
"@maple-dev/browser": patch
"@maple-dev/effect-sdk": patch
---

The default error filters also drop failures of the scripts Firefox for iOS injects into pages (the engine's errors for its missing `__firefox__` global).
