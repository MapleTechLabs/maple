---
"@maple/cli": patch
---

`maple checkpoint` and other maintenance commands no longer fail with "ownership is uncertain" when another one is just starting or finishing. They now report that it is active, or go ahead once it is done.
