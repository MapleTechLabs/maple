---
"@maple-dev/oxlint-config": minor
---

The Effect preset now syncs from @effect/tsgo 0.74.0 and raises four more rules to error: `prefer-schema-tagged-error`, `prefer-schema-type-property`, `promise-all-in-effect` and `promise-race-in-effect`. It now needs `@effect/tsgo` 0.74.0 or later. Tests may still use `Promise.all` and `Promise.race`.
