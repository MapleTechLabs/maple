# @maple-dev/oxlint-config

The strict oxlint setup Maple runs in CI, packaged so another Effect + TypeScript project can
take it as-is. Four presets, three JS plugins, no Maple knowledge.

| Preset        | What it enforces                                                                                                                                                          | Needs                                         |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| `base.json`   | Built-in correctness picks, `no-explicit-any`, no non-null assertions, the vendored [anti-slop](plugins/anti-slop/UPSTREAM.md) rules, stale disable directives are errors | `oxlint`, `@oxlint/plugins`                   |
| `effect.json` | Every `@effect/tsgo` strict + effect-native rule at error, 31 type-aware TypeScript bug rules, `no-unsafe-*`, `effect-strict/*`                                           | `oxlint-tsgolint`, `@effect/tsgo`, a tsconfig |
| `tests.json`  | `test-slop/*` (tests that cannot catch a bug) + Vitest basics, on `*.test.*` / `*.spec.*`                                                                                 | nothing extra                                 |
| `react.json`  | No direct `useEffect`; one sanctioned mount hook                                                                                                                          | React project                                 |

Every rule is `error`. CI runs `oxlint --quiet`, and a `warn` rule enforces nothing.

## Install

```bash
bun add -d @maple-dev/oxlint-config oxlint @oxlint/plugins oxlint-tsgolint @effect/tsgo
```

`effecttsgo/*` rules come from `@effect/tsgo` patching `oxlint-tsgolint`. Add it to `prepare` so a
fresh install is patched:

```json
"prepare": "effect-tsgo patch --no-typescript --oxlint"
```

## Use

`extends` takes relative file paths only (bare package specifiers do not resolve):

```jsonc
// .oxlintrc.json
{
	"extends": [
		"./node_modules/@maple-dev/oxlint-config/base.json",
		"./node_modules/@maple-dev/oxlint-config/effect.json",
		"./node_modules/@maple-dev/oxlint-config/tests.json",
		"./node_modules/@maple-dev/oxlint-config/react.json",
	],
	"rules": {
		// Project decisions go here, each with its reason.
	},
}
```

```bash
oxlint -c .oxlintrc.json --quiet src
```

Plugin paths and overrides inside the presets resolve relative to the preset, so they work from
`node_modules`. To vendor the folder directly from a git checkout, run `bun run build` in
`lib/oxlint-config` first to emit the compiled `plugins/anti-slop.mjs`; nothing in it imports Maple.

## Rules we differ from upstream on

Upstream `@effect/tsgo` presets ship most rules at `warn`; `effect.json` raises all of them to
`error` and then turns off the ones that cost more than they catch. The reason for each sits next
to the rule in `effect.json`:

- `unstable-api-usage` off: `effect/unstable/*` is the normal Effect 4 surface.
- `schema-number` off: a blanket `Schema.Finite` turns a computed NaN into a decode failure.
- `schema-class-missing-brand`, `global-date`, `async-function`, `node-builtin-import`,
  `schema-sync` off: noise at the boundaries they fire on; the `*-in-effect` variants stay on.
- `strict-boolean-expressions` with numbers disallowed: `if (count)` hides 0 and NaN.

Overrides relax host globals, sync decodes and `no-unsafe-*` in tests, scripts, benches, build
configs and plain `.js`.

## `effect-strict` plugin

| Rule                      | Why                                                                     |
| ------------------------- | ----------------------------------------------------------------------- |
| `no-try-catch`            | Failures go through the typed error channel (`Effect.try`, `catchTag`). |
| `no-effect-die`           | And not through defects; a real defect gets a disable line with reason. |
| `no-date-parse`           | A zone-less timestamp is read in the host timezone.                     |
| `no-record-string-any`    | The worst `any`; generic constraints are allowed.                       |
| `no-react-use-effect`     | Option `allowFiles` names your mount hook.                              |
| `no-manual-undefined-map` | `Option`, not `x === undefined ? undefined : f(x)`. Autofixable.        |

### `no-manual-undefined-map`

```ts
...(params.service === undefined ? undefined : { service: params.service }) // reported
...(params.service !== undefined && { service: params.service })           // reported
...Option.match(Option.fromUndefinedOr(params.service), {                  // the fix
	onNone: () => undefined,
	onSome: (service) => ({ service }),
})

limit === undefined ? undefined : clamp(limit)                       // reported
Option.getOrUndefined(Option.map(Option.fromUndefinedOr(limit), clamp)) // the fix
```

The fix is for a value that arrives optional. One that starts as an `Option` (a CLI flag, a decoded
field) stays one: type the parameter that receives it `Option.Option<T>` and pass it through.
Unwrapping it with `getOrUndefined` only to wrap it again at the next function is the same hand-rolled
mapping, moved.

A branch that is one call to a plain function (`clamp(limit)`, `Str.trim(name)`) passes the function
itself. A member is passed bare only from a module of `effect` (`Str`, or `import * as Str from
"effect/String"`) or a global like `Math`; a member of anything else keeps its arrow, since it may
read `this`. A `const` keeps its arrow too when it could be read before it is set: declared
further down or in a `case`, or called from a function declaration, which can run before the lines
above it.

`oxlint --fix` rewrites the sites it reports and adds the import; run it until nothing changes,
since nested sites and the import take a pass each. A site keeps its report without a fix when a
comment would be lost, `Option` already names something else in the file, or the file may not be a
module (`.cjs`, `.cts`, or any file but `.mjs` and `.mts` with no `import` or `export`: CommonJS
cannot take the import, and a script would stop sharing its top-level names); its message then says why and
asks for a rewrite by hand. It reports only
what it can rewrite, so these pass:

- a branch that never reads the checked value: that is a condition, not a map;
- a branch that awaits or yields;
- a branch that reads other parts of the checked object: the check may be narrowing it, and a
  callback would lose that;
- a branch that calls the checked member as a method (it would lose its `this`; `value.method?.()`
  is the fix there) or writes to it;
- a variable that is assigned again after its declaration: the branch may change it before it
  reads it, and a callback parameter holds the value from the check;
- a branch that reads the checked member from a function or class it creates, for the same reason;
- an enum member under a direct `as const`, which a parameter cannot carry;
- a branch that calls `eval` directly, which reads the names around it;
- an index that is not a literal (`rows[i]`) and `null` checks.

A value that is already an `Option` needs no `Option.fromUndefinedOr`.

A member is read once by the rewrite, at the check, and once per mention before it. That differs
for a getter with side effects, and for a branch that changes the member through another name
before it reads it.

The rule has no type information, so a rewrite can stop typechecking in three cases: a literal union
TypeScript inferred widens to `string` through a generic call (annotate the callback or add
`as const`), the branch relied on a narrowing of some other value, or the value is a bare type
parameter. Keep the ternary there with an `oxlint-disable-next-line` and the reason.

To adopt it in a codebase with existing sites, build the rule from its factory and give each file
an allowance: the count it has, or `[least, most]` while other branches still change it. A file
over its allowance has every site reported; a file under it is reported once, so the allowance is
lowered and only shrinks (`staleHint` is appended to that report). Sites under an `oxlint-disable`
comment are not counted (set `respectEslintDisableDirectives: false`, as `base.json` does, so the
`eslint-disable` spelling does not hide a counted site):

```js
import { noManualUndefinedMap } from "@maple-dev/oxlint-config/plugins/undefined-map.mjs"

export default {
	meta: { name: "local" },
	rules: { "no-manual-undefined-map": noManualUndefinedMap({ allowanceFor: (filename) => 0 }) },
}
```

The preset's own copy of the rule has no allowances, so turn it off where the local one runs:

```jsonc
// .oxlintrc.json
{
	"extends": ["./node_modules/@maple-dev/oxlint-config/effect.json"],
	"jsPlugins": ["./lint/local.mjs"],
	"rules": {
		"effect-strict/no-manual-undefined-map": "off",
		"local/no-manual-undefined-map": "error",
	},
}
```

## Maintaining

- After bumping `@effect/tsgo`: `bun run sync:effect` regenerates `effect.json` from the installed
  presets plus the decisions in `scripts/sync-effect-preset.mjs`. Edit the script, not the JSON.
- `plugins/anti-slop.mjs` is bundled from `plugins/anti-slop/` by `bun run build` (and on
  `prepack`): Node will not strip types from a `.ts` file under `node_modules`. Rebuild after
  editing a rule.
- `bun run smoke` packs the package, installs the tarball into a throwaway project, and a throwaway project with one planted violation per rule family and
  fails if any preset stops reporting it, or if the clean file picks up a hit.
