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

Use `Oracle.trace(driver)` for a synchronous driver that records ordered checkpoints. Give a
constructed edge `enters` to require specific states even when that edge runs on sampled bases.
Set a calibration's `label` to verify which check rejects the planted fault.

`Diff` compares observations member by member, using `Object.is` for leaves. Effect's `Equal`
considers -0 and 0 equal. For computed floats, pass `Diff.near(relative)` to
`Oracle.differs` as the leaf comparison.

## Properties

For a single invariant, call `Gen.assert` or await `Gen.assertAsync` inside a regular test.
Both take an Effect arbitrary, a callback and optional `Arbitrary.CheckOptions`. Import the
standalone entry point in Bun tests to keep Vitest out of the process.

```ts
import * as Gen from "@maple/oracle/gen"

it("keeps all members when sorted", () => {
	Gen.assert(
		Gen.array(Gen.integer, { maxLength: 80 }),
		(xs) => {
			expect(xs.toSorted().length).toBe(xs.length)
		},
		{ runs: 200 },
	)
})
```

Thrown assertions, rejected promises and `false` trigger shrinking. Paste the entire string
after `Replay:` into the third argument as `{ replay: '…' }` to reproduce the counterexample.
Effect expects replay to reproduce a failure. If it reports `PropertyPassed` after a fix,
remove `replay` and rerun the full property with the original seed. Use `Gen.sample` for a
batch sent to an external system.
For text, `Gen.unicodeText()` generates well-formed Unicode and `Gen.binaryText()` also emits
unpaired surrogates.

## Concurrency simulations

For a race involving fibers, timers or overlapping requests, export one `Oracle.simulate`
from a `*.tear.ts` file. Import `* as Oracle` from `@maple/oracle/simulation`. The model predicts
the next snapshot from the chosen action. Tear runs the real implementation and compares
snapshots after each step settles. Use `Oracle.effectHost` for Effect fibers (see the cache
tests) or `Oracle.host` with a virtual clock for promises (see the SDK flush test).
Give `expectedReply(state, action)` to also check each action's reply. It reads the model state
from before `step` applies the action, and a mismatch fails with the path where the reply differs
(see the edge cache test, which sorts racing statuses so only the owed multiset is compared).

```sh
bun run test:tear --schedule random --seed 42 --runs 100
```

`test:tear` runs every `*.tear.ts` and `*.tear.tsx` file git knows about. The PR workflow runs for
changes to any of them or to `lib/oracle`: the planted-fault check (each model must fail on its
planted bug, in `check` or `reply`) gates the PR, and the fixed seed is advisory. Nightly and
manual runs also exercise ten fresh seeds with 200 trials each under both `random` and `pct:3`.
To verify a model, run its planted fault and copy the printed `tpbt1_…` token. The first
replay should fail consistently and the second should pass with the fault disabled.

```sh
file=lib/cache/src/edge-cache.tear.ts
bunx --no-install tear test "$file" --schedule random --seed 42 --runs 100 --plant-bug
bunx --no-install tear test "$file" --plant-bug --replay "$token" --twice
bunx --no-install tear test "$file" --replay "$token" --twice
```

## Exhaustive protocol checks

Use `Oracle.explore` for a finite model with safety invariants. Each successor represents
one atomic action. Include every piece of information that can affect a later action in the
state. Use plain JSON records, dense arrays and finite numbers. The explorer freezes states
as it discovers them, so yield a new value for each change.

```ts
const model: Oracle.Model<number> = {
	initial: 0,
	*next(n) {
		if (n < 2) yield ["take", n + 1]
		if (n > 0) yield ["release", n - 1]
	},
}
expect(Oracle.explore(model, { WithinCapacity: (n) => n >= 0 && n <= 2 })).toEqual({
	_tag: "Passed",
	states: 3,
	transitions: 4,
})
```

Breadth-first search checks each reachable state once. A violation returns the invariant
name and a shortest trace of actions and states. A state without successors returns
`Deadlock` unless `terminal(state)` holds for it. Prefer `terminal` (for example "the clock
reached its bound") to `allowDeadlock`, which accepts every dead end and so hides a dropped
transition. Exceeding `maxStates` (default 100,000) aborts the check. A pass covers the
supplied bounds and predicates. It makes no claim that the implementation matches the model.

- `symmetry(state)` maps a state to a representative (say, interchangeable workers sorted).
  States with equal representatives are explored once, from the first one found, so traces
  stay real transitions. The mapping must be a true symmetry of the model and its checks.
  It cannot be combined with `eventually`: a cycle in the reduced graph may not close on a
  concrete state, so check liveness on the unreduced model.
- The third argument takes `actionInvariants: { Name: (from, action, to) => boolean }`,
  checked on every transition, which fail as `ActionViolated` with the transition last.
- `eventually: { Name: (state) => boolean }` fails as `Liveness` when some behavior never
  reaches the goal: a path to a dead end (`cycle: []`), or a lasso whose `trace` (shortest) leads
  to a `cycle` that repeats forever. Behaviors are restricted by weak fairness per action name:
  an action name enabled in every state of a cycle must be taken in it. `fair(action)` picks
  which names are fair (default all). Weak fairness does not force an action that is enabled
  only now and then. The check runs on the explored graph (strongly connected components of
  the states missing the goal), so it holds only within the model's bounds.

## Stateful commands

`Commands` generates command sequences from an Effect arbitrary for one command, runs each
sequence against a fresh real system (a scoped `setup`) and a model, and checks every step.
A command whose `precondition` fails against the model is skipped, also when a shrunk sequence
replays, so shrinking only removes commands. Every failure (a false `check`, a failed or
throwing step) is typed, so the sequence shrinks and prints a replay token. `Commands.test(it,
spec, options)` registers it with Vitest's or Bun's `it`; import `@maple/oracle/commands` in Bun
tests. See `packages/local-server/test/local-sessions.model.test.ts`.

## Model-to-code conformance

`Conform.check(model, driver, options)` replays explorer paths against the real system. The
driver builds the system fresh for each path (`setup`, scoped to the path), applies one model
action at a time (`apply`) and observes it (`abstract`). After the setup and after every action,
the observation must equal `options.abstraction(modelState)`, compared with `Diff`. The first
mismatch fails with a `ConformFailure` that names the actions so far, the whole path and the
first differing field.

Paths come from `depth` (every path of that many actions, shorter where the model stops),
`walks` (`count` random walks of up to `length` actions, replayed from `seed`) and explicit
`paths` (checked to be paths of the model). Duplicates are dropped.

```ts
const report =
	yield *
	Conform.check(counter, driver, {
		abstraction: (held) => ({ held }),
		depth: 4,
		walks: { count: 20, length: 12, seed: 1 },
	})
```

A model is often looser than the code, for example by allowing an earlier retry. Keep that
difference visible: replay the path where the two part as an expected failure, then check the
rest on a model narrowed in the test. See
`packages/backend/src/services/alerts/AlertsService.delivery-conform.test.ts`, which runs the
delivery lease model against two `AlertsService` workers on PGlite. A gated database holds each
lease renewal and success write until the path says how it ends.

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
