---
"@maple/cli": patch
---

`maple sourcemaps upload` waits and retries when the API's rate limit refuses a map, instead of failing the upload.
