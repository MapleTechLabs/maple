---
"@maple-dev/oxlint-config": minor
---

`effect-strict/no-manual-undefined-map` reports an `undefined` check that maps an optional value by hand (`x === undefined ? undefined : f(x)`, and the conditional object spread `...(x === undefined ? undefined : { k: x })` in each spelling) and `oxlint --fix` rewrites it with `Option` from `effect`: `Option.match(Option.fromUndefinedOr(x), ...)` in a spread, `Option.getOrUndefined(Option.map(Option.fromUndefinedOr(x), f))` for a value. It is on at error in `effect.json`. To adopt it in a codebase with existing sites, build it from the factory in `plugins/undefined-map.mjs` with a per-file allowance. `anti-slop/no-conditional-empty-object-spread` now names the spread forms that pass instead of telling people to build the object in separate statements.
