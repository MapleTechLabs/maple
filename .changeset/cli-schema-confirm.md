---
"@maple/cli": patch
---

`maple schema migrate` and `maple schema abandon` exit 1 when they stop to ask for `--yes`, as `reset` and `restore` do.
