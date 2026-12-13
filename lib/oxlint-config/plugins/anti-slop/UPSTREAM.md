Vendored from https://github.com/dmmulroy/anti-slop at commit
`446268e5d15baa968eaec669ff65358d36ae6259` (2026-08-15).

The production rule sources are vendored and intentionally maintained here, as the
upstream project recommends. Maple-specific differences from that snapshot are:

- `no-runtime-typeof` can target only values whose annotations still contain
  `unknown`/`any`, and permits checks inside explicit boundary functions.
- `no-unknown-parameters`, `no-unknown-returns`, and `no-module-mocking` support
  audited `BOUNDARY:` / `TEST-SEAM:` markers. Their upstream-strict behavior remains
  the default when those options are not configured.
- `BOUNDARY:` exempts only the declaration it is written on; `BOUNDARY-FILE:` exempts the
  whole module (mirroring `SAFETY-FILE:`).
- `require-safety-comment-for-type-assertion` has an unsafe-boundary mode and an
  audited `SAFETY-FILE:` marker for trusted test and fixed-format round trips.
- the symbol/dictionary/widening rules preserve Maple's protocol keys, direct
  `Record<string, unknown>` boundary convention, generic type parameters, and
  explicit `satisfies` contracts.
- necessary platform declaration bridges may use a nearby, specific `SAFETY:`
  comment instead of laundering the same assertion through another helper.
- `no-conditional-empty-object-spread` no longer tells people to build the object in
  separate statements: it names the spread forms that pass, and for an optional value
  the one `effect-strict/no-manual-undefined-map` asks for.

The upstream test files are not vendored; Maple validates the plugin by running
Oxlint across the whole owned TypeScript/JavaScript tree.
