---
"@maple/cli": patch
---

`maple logout` revokes the key at the API that issued it even when `MAPLE_API_URL` points at another one. When the key cannot be revoked, it says so and exits with code 1 instead of reporting success.
