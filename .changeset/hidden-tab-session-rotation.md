---
"@maple/browser-session": patch
"@maple-dev/browser": patch
"@maple-dev/effect-sdk": patch
---

A session that rotates while the tab is hidden (for example on a background span after the idle timeout) now starts paused: it posts an `ended` row and stops capture at the idle timeout instead of posting `active` and arming a heartbeat that never gets an `ended` row.
