---
"@maple/cli": patch
---

`maple start` keeps accepting telemetry and answering queries while a checkpoint copies the store. Before, a checkpoint of a large store paused the server until the copy was done.
