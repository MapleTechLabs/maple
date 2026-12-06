# @maple/oracle

Effect-first oracle tests. A **law** says what the code promises ("for every ..."), where that
promise is written, and what it leaves out. An independent **model** computes what the law owes
for a history. The real code runs as an Effect, so a law can cover a service with its layers, a
database and `TestClock`, not only a pure function.

```ts
import { Arbitrary, Effect, Function } from "effect"
import { Gen, Oracle } from "@maple/oracle"

Oracle.test(
	Oracle.law({
		id: "gaps",
		statement:
			"For every list of intervals and range, uncoveredIntervals returns the uncovered stretches, maximal and in order.",
		authority: "uncoveredIntervals JSDoc",
		histories: {
			arbitrary: Arbitrary.all({
				intervals: Arbitrary.array(Arbitrary.all([Gen.int(-20, 60), Gen.int(-20, 60)])),
				from: Gen.int(-10, 30),
			}),
			constructed: [{ name: "empty interval", history: { intervals: [[1, 1]], from: 0 } }],
		},
		resolve: Function.identity,
		model: (plan) => expectedGaps(plan),
		run: (plan) => Effect.sync(() => uncoveredIntervals(plan)),
		check: (_plan, actual, expected) => Oracle.differs("gaps", actual, expected),
		calibrations: [
			{ name: "a gap one hour short", history: "empty interval", corrupt: (gaps) => shorten(gaps) },
		],
	}),
)
```

`Oracle.test` registers one Vitest suite per law:

- **constructed: name**: each hand-built edge. An edge given as `build: (base) => history` also runs
  on `histories.bases` sampled bases, so it is checked amid varied surroundings.
- **generated: seed N** and **generated: random seed**: Effect's `Arbitrary.checkEffect`, which
  shrinks a failure and prints a replay token.
- **calibration: name**: a planted wrong answer that the check must reject. Without one, a check
  too weak to fail would pass unnoticed.
- **reaches every state**: with `states` and `reached`, the histories must reach every named state
  between them.

`Oracle.testLayer(law, layer)` builds the layer fresh for every evaluation, so a stateful service
(a PGlite database, a `TestClock`) never carries one history into the next. See
`packages/backend/src/services/alerts/OnCallSchedulesService.effect-oracle.test.ts`.

`Oracle.testIn(it, law)` registers a law inside an `@effect/vitest` `layer` block instead, which
builds the layer once for every law in the block: for services too costly to build per history,
such as a warehouse seeded with a world of rows. Every history then reads the same services, so a
law must leave them as it found them. See
`packages/backend/src/services/warehouse/metrics-aggregation.effect-oracle.clickhouse.e2e.test.ts`.

`Gen` fills the gaps in Effect's `Arbitrary`: `int`, `pick`, `oneOf`, `option` and `uniqueArray`.
`Diff` compares observations member by member, using `Object.is` for leaves. Effect's `Equal`
treats -0 and 0 as equal; `Diff` does not. For computed floats, pass `Diff.near(relative)` to
`Oracle.differs` as the leaf comparison.

## Rules of thumb

- The model reads only the plan and never imports the code under test.
- Observe typed values, not logs. A call that can throw is observed as `{ error }` data, so the law
  compares it like any other answer.
- Every law has at least one calibration.
- Propose a new law (statement and authority) to the maintainers before building it.

## Mutation runs (optional, local)

Use StrykerJS to find code changes that no law notices. It is not a dependency here. Run it from a
scratch install, because Stryker needs TypeScript 5's JS API and this repo is on TypeScript 7. Pin
version 10: `Work` reads Stryker 10's runtime header.

```bash
mkdir -p /tmp/stryker && cd /tmp/stryker && npm init -y >/dev/null
npm i @stryker-mutator/core@10 @stryker-mutator/vitest-runner@10 @stryker-mutator/typescript-checker@10 typescript@5.9
```

The config points `plugins` at each plugin's `dist/src/index.js`, and sets `testRunner: "vitest"`,
`checkers: ["typescript"]`, `coverageAnalysis: "perTest"`, `mutate: ["src/oncall.ts"]` and a
`vitest.configFile` that includes only the oracle file. Run it from the package directory, with a
fresh work file:

```bash
rm -f /tmp/stryker/work.tsv
MAPLE_ORACLE_WORK_FILE=/tmp/stryker/work.tsv node /tmp/stryker/node_modules/@stryker-mutator/core/bin/stryker.js run <config>
```

The TypeScript checker drops mutants that would not compile. A law with `work: { ratio }` records
each judged test's work (site evaluations) in Stryker's dry run, then fails a mutant that does more
than `ratio` times that work. So a dropped shortcut, which changes no answer, is still caught (see
`Work.ts`). On `oncall.ts` the work bound turns 27 survivors into 4: 215 killed, 180 not compiling,
6 never reached.
