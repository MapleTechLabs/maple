---
"@maple/browser-session": patch
"@maple-dev/browser": patch
"@maple-dev/effect-sdk": patch
---

A session that rotates while the tab is hidden (for example on a background span after the idle timeout) now starts paused: it posts an `ended` row and stops capture at the idle timeout instead of posting `active` and arming a heartbeat that never gets an `ended` row. When that paused run stops (tab close, idle timeout or another rotation), it posts one more `ended` row if its trace ids or counts changed since, so traces from later background spans stay linked to the session.
