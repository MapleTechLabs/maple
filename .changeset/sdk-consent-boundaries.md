---
"@maple-dev/browser": patch
"@maple-dev/effect-sdk": patch
---

Keep queued spans, logs and retries from crossing a consent withdrawal. The Effect client also honors consent requirements enabled later by another Maple SDK on the page. Its background exporter drops records timestamped in the millisecond of a new grant because their timestamps alone cannot establish consent.

Browser shutdown now releases only the OpenTelemetry registrations Maple installed and closes the exporter even if the final batch fails.

The Effect SDK now uses the configured Effect clock for server event timestamps, warning cooldowns and CPU profile start times.
