---
"@maple/cli": patch
---

`maple start` keeps accepting telemetry and answering queries while a checkpoint copies the store. Before, a checkpoint of a large store paused the server until the copy was done. Telemetry that arrives during a checkpoint is only in the next one, so a crash can lose one checkpoint interval plus the time two checkpoints take. `maple stop` now cancels a copy that is still running instead of letting it finish.
