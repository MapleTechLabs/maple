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

- **regression: name**: each entry of the law's regression corpus, first (see below).
- **constructed: name**: each hand-built edge. An edge given as `build: (base) => history` also runs
  on `histories.bases` sampled bases (fixed seed and a random one) through Effect's checker, so a
  failure there shrinks its base and prints the seed.
- **generated: seed N** and **generated: random seed**: Effect's `Arbitrary.checkEffect`, which
  shrinks a failure and prints a replay token. A throw or die in `resolve`, `model`, `run` or
  `check` becomes a typed `Violation` labelled `defect`, so it shrinks too. Every failure names its
  seed.
- **calibration: name**: a planted wrong answer that the check must reject. Without one, a check
  too weak to fail would pass unnoticed. A corruption that returns a value equal to the observation
  fails as an ineffective calibration, apart from a check that accepts the wrong answer.
- **mutant: name**: a planted wrong implementation (see below) that the law must catch.
- **law definition**: present only when the definition is wrong (`work.ratio` below 1 or not
  finite, `states` without `reached`, a calibration naming no constructed history, and so on).

Every evaluation gets a fresh `TestClock` (and `TestConsole`), so time never carries from one
history into the next, or into shrinking.

`Oracle.testLayer(law, layer)` also builds the layer fresh for every evaluation, so a stateful
service (a PGlite database) never carries one history into the next. See
`packages/backend/src/services/alerts/OnCallSchedulesService.effect-oracle.test.ts`.

`Oracle.testIn(it, law)` registers a law inside an `@effect/vitest` `layer` block instead, which
builds the layer once for every law in the block: for services too costly to build per history,
such as a warehouse seeded with a world of rows. Every history then reads the same services, so a
law must leave them as it found them. Pass `{ fingerprint }`, an Effect over those services (a row
count, a checksum), to check it: it runs before and after each evaluation, and any difference fails
that history. See
`packages/backend/src/services/warehouse/metrics-aggregation.effect-oracle.clickhouse.e2e.test.ts`.

Use `Oracle.trace(driver)` for a synchronous driver that records ordered checkpoints. Give a
constructed edge `enters` to require specific states even when that edge runs on sampled bases.
Set a calibration's `label` to verify which check rejects the planted fault; do so whenever the
check combines several verdicts with `Oracle.first`, or another check may catch the fault for the
wrong reason.

### Planted mutants

A calibration corrupts the observation, so it proves only that the check is not constant. It never
shows that the histories reach a bug. `mutants` does: each entry is a wrong implementation, and its
**mutant: name** test runs the law with `run` replaced and requires it to fail.

```ts
mutants: [
	{ name: "between with an exclusive upper bound", run: (plan) => Effect.sync(() => wrongClassify(plan)) },
	{ name: "shift cap off by one", run: wrongCap, caughtBy: "constructed" }, // 5,000 shifts: too slow to generate
],
```

- By default the fixed-seed generated run must catch it, which proves the generator reaches the bug.
  `caughtBy: "constructed"` accepts a constructed edge instead (also built edges on the fixed seed's
  sampled bases); say why next to it. That test fails when the generated run catches the mutant
  too, so the marker stays honest. `"either"` accepts both.
- A survivor fails with "mutant X survived N generated histories on seed S": a gap in the generator.
  Widen the arbitrary (weights, sizes, a targeted zone that plants the edge into random histories)
  until it is caught. Any failure counts as caught: a violation, a defect or an error from `run`.
- Mutant tests use the law's own runs and seed (never `ORACLE_*`), so they are a fixed proof; they
  are never work-bound, and they stand down under a Stryker run, where they could only kill a code
  mutant by accident. `testLayer` builds the layer fresh for each evaluation, `testIn` uses the shared
  services and `fingerprint`, as for the law itself.
- Build a mutant in the test file by wrapping the real code (change its input, its output, or one
  helper it takes) or by re-implementing a small piece with one slip. Never edit production code.

Effect's checker sizes generated arrays to about 10 elements whatever `maxLength` says. When a law
needs long histories, give the array a `minLength`. And `Gen.oneOf(...manyBranches)` weighs every
branch the same: spreading 70 function branches next to five structural ones drowns the structural
ones; group them in one branch (`promql/src/print.oracle.test.ts`).

### Reaching states

With `histories.states` (which needs `reached`, enforced by the types), the passing generated
histories on the fixed seed, and again on the random seed, must reach every state at least
`histories.minimum` times (default 1; a number, or per state). Constructed edges do not count: a
state the generator never produces is a gap in the generator. When only a constructed edge can
reach a state, list it in `histories.constructedOnly` too; then the
**constructed: reaches its constructed-only states** test asks a passing constructed edge to reach
it instead. A failure lists the count per state.

While a state is short, the random seed draws up to four more rounds of a quarter of `runs` each, so
a rare state is not a failure by chance; a state still short after them fails. A slow law's test
timeout must leave room for `runs + 4 * ceil(runs / 4)` histories. The fixed seed draws none:
a change that makes a state rarer meets the same `runs` there every time.

A state the fixed seed misses is rare in the generator: widen the arbitrary, raise `runs`, or move it
to `constructedOnly`. `Gen.pick` and `Gen.oneOf` lean to the first and last choices, so a middle one
comes up less often than 1 in N.

### Reproducing a failure

- `ORACLE_SEED=N` pins every random-seed test (generated and sampled bases) to seed N, the one the
  failure printed.
- `ORACLE_REPLAY='<token>'`, or `Oracle.test(law, { replay: "<token>" })`, makes the fixed-seed
  generated test replay a printed token straight to the shrunk history. Filter to that law with
  `-t "<law id> > generated: seed"`, since every law in the run would replay it.
- `ORACLE_RUNS=N` or `ORACLE_RUNS=10x` sets the generated runs per seed, absolute or as a multiple of
  the law's own. The nightly `Oracle soak` workflow runs every non-e2e law at `10x` on fresh seeds and
  keeps the output as an artifact.

### Regression corpus

A law reads `<test file dir>/<law id>.oracle-regressions.json` when it exists (or the path in
`{ regressions }`): a JSON array of `{ "name": string, "history": ... }`. Each entry runs first, as a
constructed test. A failed generated run prints a ready-to-paste entry with the shrunk history, unless
JSON would change it (`-0`, `NaN`, an infinity, `undefined`, `bigint` or a class instance): the corpus
is taken as the law's own histories without decoding, so such a run says so and leaves its replay
token instead. Keep such a history as a constructed one. A law id names its corpus file, so keep it
stable (no per-run seed in it). A malformed file fails the suite.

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

- The model reads only the plan and never imports the code under test. In a `*.oracle-model.ts`
  file lint allows type imports and other models only.
- Observe typed values, not logs. A call that can throw is observed as `{ error }` data, so the law
  compares it like any other answer.
- Every law has at least one calibration.
- Propose a new law (statement and authority) to the maintainers before building it.

## Mutation runs

Use StrykerJS to find code changes that no law notices. `scripts/oracle-mutation.sh` runs it over
the file one law owns, with only that law's test file as the suite and the work bound judging:

```bash
scripts/oracle-mutation.sh packages/alerting-core src/oncall.effect-oracle.test.ts src/oncall.ts
```

The weekly `Oracle mutation` workflow runs the same script for every target in its matrix (package,
law test file, owned file), keeps the HTML and JSON reports as an artifact, and caches Stryker's
incremental file between runs, so a run only retests mutants whose code or tests changed. To cover
another law, add a matrix entry.

Stryker is not a dependency here. The script installs it in a scratch directory (`STRYKER_HOME`,
default `/tmp/stryker`), because Stryker needs TypeScript 5's JS API and this repo is on TypeScript 7.
It pins version 10: `Work` reads Stryker 10's runtime header. By hand:

```bash
mkdir -p /tmp/stryker && cd /tmp/stryker && npm init -y >/dev/null
npm i @stryker-mutator/core@10 @stryker-mutator/vitest-runner@10 @stryker-mutator/typescript-checker@10 typescript@5.9
```

The config the script writes points `plugins` at each plugin's `dist/src/index.js`, and sets
`testRunner: "vitest"`, `checkers: ["typescript"]`, `coverageAnalysis: "perTest"`, `mutate` and a
`vitest.configFile` that includes only the law's test file. It runs Stryker from the package
directory with a fresh work file (`MAPLE_ORACLE_WORK_FILE`).
The TypeScript checker drops mutants that would not compile. A law with `work: { ratio }` records
each judged test's work (site evaluations) in Stryker's dry run, then fails a mutant that does more
than `ratio` times that work. So a dropped shortcut, which changes no answer, is still caught (see
`Work.ts`). Under a mutant run, a missing work file, a malformed line or a judged test with no record
fails the test instead of passing it. The count is process-wide, so judged tests run one at a time.
On `oncall.ts` the work bound once turned 27 survivors into 4. A run in December 2026 (414 mutants,
about a minute on a laptop): 221 killed, 6 survived, 6 never reached, 181 not compiling; score 94.85%
(97.36% of covered). After the follow-up on 2026-12-14 (345 mutants): 161 killed, 181 not compiling,
one survivor that no sampled zone can tell apart (`>` to `>=` in the date-line branch, which needs a
gap crossing midnight) and one never reached (`absentParticipants`, which this law does not own).
