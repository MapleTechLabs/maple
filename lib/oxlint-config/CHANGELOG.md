# @maple-dev/oxlint-config

## 0.2.0

### Minor Changes

- 0ab2138: The Effect preset now syncs from @effect/tsgo 0.74.0 and raises four more rules to error: `prefer-schema-tagged-error`, `prefer-schema-type-property`, `promise-all-in-effect` and `promise-race-in-effect`. It now needs `@effect/tsgo` 0.74.0 or later. Tests may still use `Promise.all` and `Promise.race`.
- 0ab2138: `effect-strict/no-effect-or-die` bans `Effect.orDie`, `Effect.orDieWith` and their `Layer`/`Stream` forms at error, the channel-wide sibling of `no-effect-die`.
