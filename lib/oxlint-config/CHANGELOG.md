# @maple-dev/oxlint-config

## 0.3.0

### Minor Changes

- 3f41f11: `effect-strict/no-manual-undefined-map` reports an `undefined` check that maps an optional value by hand (`x === undefined ? undefined : f(x)`, and the conditional object spread `...(x === undefined ? undefined : { k: x })` in each spelling) and `oxlint --fix` rewrites it with `Option` from `effect`: `Option.match(Option.fromUndefinedOr(x), ...)` in a spread, `Option.getOrUndefined(Option.map(Option.fromUndefinedOr(x), f))` for a value. It is on at error in `effect.json`. To adopt it in a codebase with existing sites, build it from the factory in `plugins/undefined-map.mjs` with a per-file allowance. `anti-slop/no-conditional-empty-object-spread` now names the spread forms that pass instead of telling people to build the object in separate statements.

## 0.2.0

### Minor Changes

- 0ab2138: The Effect preset now syncs from @effect/tsgo 0.74.0 and raises four more rules to error: `prefer-schema-tagged-error`, `prefer-schema-type-property`, `promise-all-in-effect` and `promise-race-in-effect`. It now needs `@effect/tsgo` 0.74.0 or later. Tests may still use `Promise.all` and `Promise.race`.
- 0ab2138: `effect-strict/no-effect-or-die` bans `Effect.orDie`, `Effect.orDieWith` and their `Layer`/`Stream` forms at error, the channel-wide sibling of `no-effect-die`.
