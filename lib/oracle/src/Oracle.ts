/**
 * Effect-first oracle tests: a law, an independent model of what it promises, and the real code
 * run as an Effect (with services, layers and `TestClock` when it needs them), compared on
 * generated and hand-built histories.
 *
 * ```ts
 * Oracle.test(Oracle.law({
 *   id: "gaps",
 *   statement: "For every list of intervals and range, uncoveredIntervals returns ...",
 *   authority: "uncoveredIntervals JSDoc",
 *   histories: { arbitrary, constructed: [{ name: "empty interval", history: ... }] },
 *   resolve: Function.identity,
 *   model: (plan) => expectedGaps(plan),
 *   run: (plan) => Effect.sync(() => uncoveredIntervals(plan.intervals, plan.from, plan.to)),
 *   check: (_plan, actual, expected) => Oracle.differs("gaps", actual, expected),
 *   calibrations: [{ name: "a split gap", history: "empty interval", corrupt: (gaps) => [...gaps, ...gaps] }],
 * }))
 * ```
 */
import { describe, expect, it, type Vitest } from "@effect/vitest"
import { existsSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import {
	Arbitrary,
	Array as Arr,
	Cause,
	Config,
	Effect,
	Exit,
	Formatter,
	Layer,
	Number as Num,
	Option,
	Predicate,
	Random,
	Record as Rec,
	RegExp as RegExpUtil,
	Schema,
	String as Str,
} from "effect"
import { TestClock, TestConsole } from "effect/testing"
import { firstDifference, show, type Same } from "./Diff"
import * as Work from "./Work"

export { explore, type Model } from "./Explore"

/**
 * A hand-built history for an edge the generator would rarely hit: a fixed `history`, or a `build`
 * that plants the edge into a base. A built edge runs on `histories.base` and on `histories.bases`
 * sampled histories, so the edge is checked amid many surroundings, not one.
 */
export type Constructed<H> = {
	readonly name: string
	/** States this particular edge must reach, including on sampled bases. */
	readonly enters?: ReadonlyArray<string>
} & ({ readonly history: H } | { readonly build: (base: H) => H })

/** A planted wrong answer: the law's check must reject it, or the check is too weak to trust. */
export interface Calibration<P, O> {
	readonly name: string
	/** The constructed history it corrupts. */
	readonly history: string
	/** When several checks judge this law, require the intended check to catch the fault. */
	readonly label?: string
	readonly corrupt: (observed: O, plan: P) => O
}

/**
 * A planted wrong implementation: the law, run with `run` in place of the real code, must fail.
 * It proves the histories reach the bug, which a calibration (a corrupted observation) cannot.
 */
export interface Mutant<P, O, E = never, R = never> {
	readonly name: string
	readonly run: (plan: P) => Effect.Effect<O, E, R>
	/**
	 * What must catch it (default `generated`, the fixed-seed generated run). `constructed` accepts a
	 * constructed edge instead, for a bug the generator cannot reach; say why next to it.
	 */
	readonly caughtBy?: "generated" | "constructed" | "either"
}

/** Where a law's histories come from. */
export interface Histories<H> {
	readonly arbitrary: Arbitrary.Arbitrary<H>
	readonly constructed: ReadonlyArray<Constructed<H>>
	/** Generated runs per seed (default 100; `ORACLE_RUNS` overrides). */
	readonly runs?: number
	/** The fixed seed every run checks (default 1); a random seed runs beside it. */
	readonly seed?: number
	/** The base a built edge starts from in its fixed test and in calibrations. */
	readonly base?: H
	/** Sampled bases each built edge also runs on (default 3). */
	readonly bases?: number
}

/** Histories that owe no coverage. */
export interface Unreaching<H> extends Histories<H> {
	readonly states?: undefined
	readonly minimum?: undefined
	readonly constructedOnly?: undefined
}

/** Histories that must reach named states (as `reached` names them). */
export interface Reaching<H> extends Histories<H> {
	/** States the passing generated histories must reach, on the fixed seed and on the random one. */
	readonly states: ReadonlyArray<string>
	/** Passing generated histories each state needs (default 1), for all states or per state. */
	readonly minimum?: number | Readonly<Record<string, number>>
	/** States in `states` only constructed edges reach: some constructed edge must reach each. */
	readonly constructedOnly?: ReadonlyArray<string>
}

/** Names of the states a history reached. */
export type Reached<P, X, O> = (plan: P, observed: O, expected: X) => ReadonlyArray<string>

/** `states` needs `reached` to name what a history reached; `reached` alone serves `enters`. */
export type Reach<H, P, X, O> =
	| { readonly histories: Unreaching<H>; readonly reached?: Reached<P, X, O> }
	| { readonly histories: Reaching<H>; readonly reached: Reached<P, X, O> }

/** Everything a law says apart from its histories and reach. */
export interface LawCore<H, P, X, O, E = never, R = never> {
	readonly id: string
	/** "For every …": what the code promises. */
	readonly statement: string
	/** Where the promise is written: docs, JSDoc, a test, or a maintainer's decision. */
	readonly authority: string
	/** What the law leaves out, said out loud. */
	readonly limits?: string
	/** The code the law speaks for, as `path#function` (what a mutation run should mutate). */
	readonly owns?: ReadonlyArray<string>
	/** A history as the code's input (`Function.identity` when they are the same). */
	readonly resolve: (history: H) => P
	/** What the law owes, from the plan alone. Must not import the code under test. */
	readonly model: (plan: P) => X
	/** The real code on the plan. A failure here falsifies the law; observe errors with `Effect.result` instead. */
	readonly run: (plan: P) => Effect.Effect<O, E, R>
	/** `none` when the observation keeps the law, else where it breaks. */
	readonly check: (plan: P, observed: O, expected: X) => Option.Option<Violation>
	readonly calibrations: Arr.NonEmptyReadonlyArray<Calibration<P, O>>
	/** Planted wrong implementations the law must catch, each a `mutant: name` test (never work-bound). */
	readonly mutants?: ReadonlyArray<Mutant<P, O, E, R>>
	/**
	 * A work bound, for code with shortcuts that change no answer: under a mutation run (see `Work`),
	 * a change doing more than `ratio` times the unmodified code's work on a judged test fails it,
	 * so dropping a shortcut is caught. Judges the constructed and fixed-seed tests; random seeds and
	 * calibrations are never judged. `ratio` is finite and at least 1; 1 rejects any extra work.
	 */
	readonly work?: { readonly ratio: number }
}

/** A law the code keeps, and how to hold it to account. */
export type Law<H, P, X, O, E = never, R = never> = LawCore<H, P, X, O, E, R> & Reach<H, P, X, O>

/** The label of a defect turned into a violation, so Effect's checker shrinks it. */
export const DEFECT = "defect"

/** Where an observation breaks its law. */
export class Violation extends Schema.TaggedError<Violation>()("@maple/oracle/Violation", {
	label: Schema.String,
	path: Schema.String,
	actual: Schema.Unknown,
	expected: Schema.Unknown,
}) {
	override get message() {
		if (this.label === DEFECT)
			return `defect (a throw or die in resolve, model, run or check):\n${String(this.actual)}`
		return `${this.label}${this.path} is ${show(this.actual)}, the law owes ${show(this.expected)}`
	}
}

/** A law failed its suite: a broken history, a falsified run, a weak check or an unreached state. */
export class OracleFailure extends Schema.TaggedError<OracleFailure>()("@maple/oracle/OracleFailure", {
	law: Schema.String,
	message: Schema.String,
}) {}

/** The law, typed. */
export const law = <H, P, X, O, E = never, R = never>(
	definition: Law<H, P, X, O, E, R>,
): Law<H, P, X, O, E, R> => definition

/** The observation keeps the law. */
export const pass: Option.Option<Violation> = Option.none()

/**
 * `actual` against `expected`, member by member (see `Diff`), labelled for the failure message.
 * Leaves agree by `same` (default `Object.is`; `Diff.near(1e-9)` for computed floats).
 */
export const differs = (
	label: string,
	actual: unknown,
	expected: unknown,
	same?: Same,
): Option.Option<Violation> =>
	Option.map(
		firstDifference(actual, expected, same),
		(d) => new Violation({ label, path: d.path, actual: d.actual, expected: d.expected }),
	)

/** The first violation among several checks. Calibrations of such a check should set `label`. */
export const first = (...verdicts: ReadonlyArray<Option.Option<Violation>>): Option.Option<Violation> =>
	Option.firstSomeOf(verdicts)

export interface Evaluation<P, X, O> {
	readonly plan: P
	readonly expected: X
	readonly observed: O
	readonly verdict: Option.Option<Violation>
}

/** One history through the law: the observation, what was owed, and the verdict. */
export const evaluate = <H, P, X, O, E, R>(
	definition: LawCore<H, P, X, O, E, R>,
	history: H,
): Effect.Effect<Evaluation<P, X, O>, E, R> =>
	Effect.gen(function* () {
		const plan = definition.resolve(history)
		const expected = definition.model(plan)
		const observed = yield* definition.run(plan)
		return { plan, expected, observed, verdict: definition.check(plan, observed, expected) }
	})

export interface TestOptions {
	/** Per-test timeout in ms (default 60 s). */
	readonly timeout?: number
	/** A replay token printed by a failed generated run: the fixed-seed test replays it (or set `ORACLE_REPLAY`). */
	readonly replay?: string
	/** The regression corpus (default `<test file dir>/<law id>.oracle-regressions.json`). */
	readonly regressions?: string
}

/**
 * Register the law as a Vitest suite: each regression and constructed history, the generated
 * histories on the fixed seed and on a random one (with the coverage `states` asks for), and each
 * calibration. Every evaluation gets a fresh `TestClock`, so time never carries between histories.
 */
export const test = <H, P, X, O, E>(definition: Law<H, P, X, O, E>, options: TestOptions = {}) =>
	register(definition.id, cases(definition, isolated, options), plainSuite, options)

/**
 * `test` for a law whose code needs services. The layer and a `TestClock` are built fresh for every
 * evaluation, so a stateful service (a test database) or the time never carries one history into the next.
 */
export const testLayer = <H, P, X, O, E, R, LE>(
	definition: Law<H, P, X, O, E, R>,
	layer: Layer.Layer<R, LE>,
	options: TestOptions = {},
) =>
	register(
		definition.id,
		cases(definition, (d) => layered(d, layer), options),
		plainSuite,
		options,
	)

export interface TestInOptions<R> extends TestOptions {
	/**
	 * A digest of the shared services, compared before and after each evaluation: drift fails the
	 * history. Plain data (primitives, arrays, plain records), copied before the evaluation runs.
	 */
	readonly fingerprint?: Effect.Effect<unknown, never, R>
}

/**
 * `test` inside an `@effect/vitest` `layer` block, for laws whose services are too costly to build
 * per history (a warehouse seeded with a world of rows). The block builds the layer once for every
 * law registered in it, so each history reads the same services: a law must leave them as it found
 * them, which `fingerprint` checks.
 *
 * ```ts
 * layer(warehouseLayer, { timeout: 240_000 })("metrics", (it) => {
 *   Oracle.testIn(it, timeseries)
 *   Oracle.testIn(it, breakdown, { fingerprint: rowCount })
 * })
 * ```
 */
export const testIn = <H, P, X, O, E, R>(
	it: Vitest.MethodsNonLive<R>,
	definition: Law<H, P, X, O, E, R>,
	options: TestInOptions<R> = {},
) =>
	register(
		definition.id,
		cases(definition, (d) => shared(d, options.fingerprint), options),
		suiteOn(it),
		options,
	)

// ---- evaluation wiring ----

/** The time-related services `@effect/vitest` provides a test, built anew for one evaluation. */
const freshTime = () => Layer.fresh(Layer.mergeAll(TestConsole.layer, TestClock.layer()))

// A test is an entry point: each evaluation gets its own clock and services.
/** One history with its own `TestClock`. @internal */
export const isolated =
	<H, P, X, O, E, R>(definition: LawCore<H, P, X, O, E, R>) =>
	(history: H): Effect.Effect<Evaluation<P, X, O>, E, R> =>
		// @effect-diagnostics-next-line strictEffectProvide:off
		Effect.provide(evaluate(definition, history), freshTime())

/** One history with its own services and `TestClock`. @internal */
export const layered =
	<H, P, X, O, E, R, LE>(definition: LawCore<H, P, X, O, E, R>, layer: Layer.Layer<R, LE>) =>
	(history: H): Effect.Effect<Evaluation<P, X, O>, E | LE> =>
		// @effect-diagnostics-next-line strictEffectProvide:off
		Effect.provide(
			evaluate(definition, history),
			Layer.fresh(layer).pipe(Layer.provideMerge(freshTime())),
		)

/** One history on shared services, with its own `TestClock`, failing on fingerprint drift. @internal */
export const shared =
	<H, P, X, O, E, R>(
		definition: LawCore<H, P, X, O, E, R>,
		fingerprint?: Effect.Effect<unknown, never, R>,
	) =>
	(history: H): Effect.Effect<Evaluation<P, X, O>, E, R> =>
		fingerprint === undefined
			? isolated(definition)(history)
			: Effect.gen(function* () {
					// A copy, so a fingerprint the evaluation changes in place still shows the drift.
					const current = yield* fingerprint
					const before = snapshot(current)
					const evaluation = yield* isolated(definition)(history)
					const after = yield* fingerprint
					return {
						...evaluation,
						verdict: Option.orElse(evaluation.verdict, () =>
							Option.match(before, {
								onNone: () =>
									Option.some(
										new Violation({
											label: "fingerprint",
											path: "",
											actual: after,
											expected:
												"plain data (primitives, arrays, plain records) without cycles",
										}),
									),
								onSome: (copy) =>
									differs("fingerprint drift: the shared services", after, copy),
							}),
						),
					}
				})

// ---- the suite ----

const DEFAULT_TIMEOUT = 60_000
const DEFAULT_RUNS = 100
const DEFAULT_BASES = 3
/**
 * Extra rounds, each a quarter of `runs`, a random seed may draw while a state is short. A rare state's
 * chance miss is then not a failure, an unreachable one still is. The fixed seed draws none.
 */
const EXTRA_ROUNDS = Arr.range(1, 4)
const MAX_SEED = 2_147_483_647
/** One test of a law's suite: its name and the Effect that passes or fails it. @internal */
export interface Case<S> {
	readonly name: string
	readonly test: Effect.Effect<void, OracleFailure, S>
}

/** Where a law's tests are registered: a plain `describe`, or a block sharing a layer's services. */
type Suite<R> = (name: string, body: (it: Vitest.MethodsNonLive<R>) => void) => void

const suiteOn =
	<R>(methods: Vitest.MethodsNonLive<R>): Suite<R> =>
	(name, body) =>
		describe(name, () => body(methods))

const plainSuite: Suite<never> = suiteOn(it)

const register = <S>(id: string, all: ReadonlyArray<Case<S>>, suite: Suite<S>, options: TestOptions) =>
	suite(id, (it) =>
		Arr.forEach(all, (c) => it.effect(c.name, () => c.test, options.timeout ?? DEFAULT_TIMEOUT)),
	)

/** Run-time overrides from the environment, for reproducing a failure or soaking a law. */
interface Overrides {
	/** `ORACLE_SEED`: the seed every random-seed test uses instead of a fresh one. */
	readonly seed: Option.Option<number>
	/** `ORACLE_RUNS`: generated runs per seed, as `N` or as a multiple `Nx` of the law's own. */
	readonly runs: Option.Option<string>
	/** `ORACLE_REPLAY`: a replay token for the fixed-seed generated test. */
	readonly replay: Option.Option<string>
}

const overrides: Config.Config<Overrides> = Config.all({
	seed: Config.option(Config.Int("ORACLE_SEED")),
	runs: Config.option(Config.NonEmptyString("ORACLE_RUNS")),
	replay: Config.option(Config.NonEmptyString("ORACLE_REPLAY")),
})

/** `ORACLE_RUNS` applied to the law's own run count. */
export const runsWith = (own: number, override: Option.Option<string>): Option.Option<number> =>
	Option.match(override, {
		onNone: () => Option.some(own),
		onSome: (text) => {
			const times = /^(\d+)x$/.exec(text)?.[1]
			const n = Number(times ?? text)
			const ok = (times !== undefined || /^\d+$/.test(text)) && Number.isSafeInteger(n) && n > 0
			return ok ? Option.some(times === undefined ? n : Num.multiply(own, n)) : Option.none()
		},
	})

/** What is wrong with a law's definition before any history runs. */
export const problems = <H, P, X, O, E, R>(definition: Law<H, P, X, O, E, R>): ReadonlyArray<string> => {
	const histories = definition.histories
	const names = Arr.map(histories.constructed, (c) => c.name)
	const mutants = Arr.map(definition.mutants ?? [], (m) => m.name)
	const states = histories.states ?? []
	const positive = (n: number) => Number.isSafeInteger(n) && n > 0
	const minimum = histories.minimum
	return [
		...(definition.work !== undefined &&
		!(Number.isFinite(definition.work.ratio) && definition.work.ratio >= 1)
			? [`work.ratio must be finite and at least 1, got ${definition.work.ratio}`]
			: []),
		...(histories.states !== undefined && definition.reached === undefined
			? ["histories.states needs reached, or no state is ever counted"]
			: []),
		...(histories.runs !== undefined && !positive(histories.runs)
			? [`histories.runs must be a positive integer, got ${histories.runs}`]
			: []),
		...(histories.bases !== undefined && !(Number.isSafeInteger(histories.bases) && histories.bases >= 0)
			? [`histories.bases must be a non-negative integer, got ${histories.bases}`]
			: []),
		...Arr.map(
			Arr.difference(histories.constructedOnly ?? [], states),
			(s) => `constructedOnly names "${s}", which is not in histories.states`,
		),
		...(typeof minimum === "number"
			? positive(minimum)
				? []
				: [`histories.minimum must be a positive integer, got ${minimum}`]
			: Arr.flatMap(Rec.toEntries(minimum ?? {}), ([state, n]) => [
					...(Arr.contains(states, state)
						? []
						: [`histories.minimum names "${state}", which is not in histories.states`]),
					...(positive(n)
						? []
						: [`histories.minimum for "${state}" must be a positive integer, got ${n}`]),
				])),
		...Arr.map(
			Arr.filter(names, (n, i) => names.indexOf(n) !== i),
			(n) => `two constructed histories are named "${n}"`,
		),
		...Arr.map(
			Arr.filter(mutants, (n, i) => mutants.indexOf(n) !== i),
			(n) => `two mutants are named "${n}"`,
		),
		...Arr.map(
			Arr.filter(definition.calibrations, (c) => !Arr.contains(names, c.history)),
			(c) => `calibration "${c.name}" names no constructed history "${c.history}"`,
		),
	]
}

/** A regression corpus entry: a history that once broke the law. */
const RegressionEntries = Schema.fromJsonString(
	Schema.Array(Schema.Struct({ name: Schema.String, history: Schema.Unknown })),
)

/** Corpus entries come from this law's own failure output, so they are taken as its histories. */
const isHistory = <H>(_json: unknown): _json is H => true

/** The regression corpus next to the test file, if one is there. */
const corpusPath = (id: string, options: TestOptions): Option.Option<string> =>
	options.regressions !== undefined
		? Option.some(options.regressions)
		: Option.map(Option.fromNullishOr(expect.getState().testPath), (file) =>
				join(dirname(file), `${id}.oracle-regressions.json`),
			)

/** A history as a ready-to-paste corpus entry. */
const corpusEntry = (name: string, history: unknown): string =>
	Formatter.formatJson({ name, history }, { space: 2 })

/** How a law evaluates one history: with its services and a fresh clock (`isolated`, `layered`, `shared`). */
export type Wiring<H, P, X, O, E, R, F, S> = (
	definition: LawCore<H, P, X, O, E, R>,
) => (history: H) => Effect.Effect<Evaluation<P, X, O>, F, S>

/**
 * A deep copy of the arrays and plain records `Diff` walks, for comparing a value before and after a
 * change made in place. None for a cycle or another object (class instance, Map, Date), which `Diff`
 * compares by reference, so no copy could show its change. @internal
 */
// BOUNDARY: snapshots any observed value; `Diff` compares it as unknown.
export const snapshot = (value: unknown): Option.Option<unknown> => Option.flatten(copying(value))

// A getter that throws during the copy leaves no faithful copy, the same as an uncopyable value.
const copying = Option.liftThrowable((value: unknown) => copyOf(value, new Set()))

const copyOf = (value: unknown, ancestors: ReadonlySet<object>): Option.Option<unknown> => {
	if (!Predicate.isObjectOrArray(value)) return Option.some(value)
	if (ancestors.has(value)) return Option.none()
	const within = new Set([...ancestors, value])
	if (Arr.isArray(value)) return Option.all(Arr.map(value, (v) => copyOf(v, within)))
	return Object.getPrototypeOf(value) === Object.prototype
		? Option.all(Rec.map(value, (v) => copyOf(v, within)))
		: Option.none()
}

/** An object literal: no class prototype, symbol keys or non-enumerable fields, which JSON would drop. */
const isPlainRecord = (value: unknown): value is Readonly<Record<string, unknown>> => {
	if (!Predicate.isObject(value) || Object.getOwnPropertySymbols(value).length > 0) return false
	if (Object.getOwnPropertyNames(value).length !== Rec.keys(value).length) return false
	const proto: unknown = Object.getPrototypeOf(value)
	return proto === Object.prototype || proto === null
}

/** A dense array with no extra properties: JSON writes a hole as null and drops anything else. */
const isDenseArray = (value: ReadonlyArray<unknown>): boolean =>
	Object.getPrototypeOf(value) === Array.prototype &&
	Object.getOwnPropertySymbols(value).length === 0 &&
	// Own names are the indices and `length`, so any extra property makes one too many.
	Object.getOwnPropertyNames(value).length === Num.increment(value.length) &&
	Arr.every(Arr.fromIterable(value.keys()), (i) => i in value)

/**
 * True when JSON gives back exactly this value: no -0, NaN, infinity, undefined, class instance,
 * sparse array or cycle. @internal
 */
export const survivesJson = (value: unknown): boolean => jsonSafe(value, new Set())

const jsonSafe = (value: unknown, ancestors: ReadonlySet<object>): boolean => {
	if (value === null || Predicate.isString(value) || Predicate.isBoolean(value)) return true
	if (Predicate.isNumber(value)) return Number.isFinite(value) && !Object.is(value, -0)
	if (!Predicate.isObjectOrArray(value) || ancestors.has(value)) return false
	const within = new Set([...ancestors, value])
	return Arr.isArray(value)
		? isDenseArray(value) && Arr.every(value, (v) => jsonSafe(v, within))
		: isPlainRecord(value) && Arr.every(Rec.values(value), (v) => jsonSafe(v, within))
}

/** A shell-quoted Vitest `-t` pattern that matches `name` literally; Vitest joins suite and test with ` > `. */
const testNamePattern = (name: string): string => `'${Str.replaceAll("'", "'\\''")(RegExpUtil.escape(name))}'`

/**
 * Every test of a law's suite, as data: `register` hands them to Vitest, meta-tests run them directly.
 * `wire` evaluates one history of the law, or of the law with a mutant's `run`. @internal
 */
export const cases = <H, P, X, O, E, R, F, S>(
	definition: Law<H, P, X, O, E, R>,
	wire: Wiring<H, P, X, O, E, R, F, S>,
	options: TestOptions = {},
): ReadonlyArray<Case<S>> => {
	const id = definition.id
	const failure = (message: string) => new OracleFailure({ law: id, message })
	const histories = definition.histories
	const seed = histories.seed ?? 1
	const states = histories.states ?? []
	const constructedOnly = histories.constructedOnly ?? []
	const corpus = corpusPath(id, options)
	const settings = Effect.mapError(overrides, (e) => failure(`bad ORACLE_* setting: ${e.message}`))
	const randomSeed = (o: Overrides) =>
		Option.match(o.seed, { onNone: () => Random.nextIntBetween(1, MAX_SEED), onSome: Effect.succeed })

	/** A test the work bound judges: its work recorded under the dry run, bounded under a mutant. */
	const judged = <E2>(name: string, effect: Effect.Effect<void, E2, S>) =>
		definition.work === undefined
			? effect
			: Effect.flatMap(
					Effect.mapError(Work.bounded(`${id} > ${name}`, definition.work.ratio, effect), (e) =>
						Schema.is(Work.WorkBaselineError)(e) ? failure(`work bound: ${e.message}`) : e,
					),
					([, judgement]) =>
						judgement._tag === "Exceeded"
							? Effect.fail(
									failure(
										`work bound: ${judgement.work} site evaluations, more than ${definition.work?.ratio ?? 1} × the unmodified code's ${judgement.baseline}`,
									),
								)
							: Effect.void,
				)

	/** One history, with a throw or die anywhere in it as a typed `Violation` that shrinks. */
	const settleWith =
		(once: (history: H) => Effect.Effect<Evaluation<P, X, O>, F, S>) =>
		(history: H): Effect.Effect<Evaluation<P, X, O>, F | Violation, S> =>
			Effect.catchCauseIf(
				once(history),
				(cause) => Cause.hasDies(cause) && !Cause.hasInterrupts(cause),
				(cause) =>
					Effect.fail(
						new Violation({
							label: DEFECT,
							path: "",
							actual: Cause.pretty(cause),
							expected: "no defect",
						}),
					),
			)
	const settle = settleWith(wire(definition))
	const explain = (error: F | Violation): string =>
		Schema.is(Violation)(error) ? error.message : Formatter.format(error, { space: 2 })
	const reachedBy = (e: Evaluation<P, X, O>): ReadonlyArray<string> =>
		definition.reached?.(e.plan, e.observed, e.expected) ?? []

	/** Holds on a history; a passing one adds its reached states to `counts`. */
	const holds = (counts: Map<string, number>) => (history: H) =>
		Effect.flatMap(settle(history), (e) =>
			Option.match(e.verdict, {
				onNone: () =>
					Effect.sync(() => {
						Arr.forEach(Arr.dedupe(reachedBy(e)), (s) =>
							counts.set(s, Num.increment(counts.get(s) ?? 0)),
						)
						return true
					}),
				onSome: (v) => Effect.fail(v),
			}),
		)
	/** A failed check, with its seed, the full shrunk history, and how to replay or keep it. */
	const reportCheck = (heading: string, result: Arbitrary.CheckResult<H, F | Violation>) =>
		Arr.join(
			[
				heading,
				Arbitrary.formatCheckFailure(result) ?? result._tag,
				...(result._tag === "Falsified"
					? [
							`Reproduce: ORACLE_REPLAY='${result.replay}' with -t ${testNamePattern(`${id} > generated: seed`)}, or Oracle.test(law, { replay }).`,
							...(survivesJson(result.shrunkInput)
								? [
										`Keep it: add this entry to ${Option.getOrElse(corpus, () => `${id}.oracle-regressions.json`)}:`,
										corpusEntry(`${heading}, shrunk`, result.shrunkInput),
									]
								: [
										"No corpus entry: JSON would change this history (-0, NaN, an infinity, undefined, a class instance, a sparse array or a cycle), so keep it as a constructed history or by its replay token.",
									]),
						]
					: []),
			],
			"\n",
		)

	/**
	 * Generated histories on one seed, then the coverage `states` asks of the passing ones. While a
	 * state is short, each of `extraRounds` draws a quarter of `runs` more histories that may reach it.
	 */
	const generated = (
		runSeed: number,
		runs: number,
		replay: Option.Option<string>,
		extraRounds: ReadonlyArray<number>,
	) =>
		Effect.gen(function* () {
			const counts = new Map<string, number>()
			const checked = (where: string, settings: Arbitrary.CheckOptions) =>
				Effect.flatMap(
					Arbitrary.checkEffect(histories.arbitrary, holds(counts), settings),
					(result) =>
						result._tag === "Passed"
							? Effect.succeed(result.runs)
							: Effect.fail(failure(reportCheck(where, result))),
				)
			if (Option.isSome(replay)) {
				yield* checked("replay", { replay: replay.value })
				return
			}
			const minimum = histories.minimum
			const need = (s: string) => (typeof minimum === "number" ? minimum : (minimum?.[s] ?? 1))
			const owed = Arr.difference(states, constructedOnly)
			const shortStates = () => Arr.filter(owed, (s) => (counts.get(s) ?? 0) < need(s))
			const first = yield* checked(`seed ${runSeed}`, { runs, seed: runSeed })
			// Each round has its own seed: the first one's would only repeat its histories.
			const extra = yield* Effect.forEach(extraRounds, (round) =>
				Effect.suspend(() =>
					Arr.isReadonlyArrayNonEmpty(shortStates())
						? checked(`seed ${runSeed}, extra round ${round}`, {
								runs: Math.ceil(Num.multiply(runs, 0.25)),
								seed: `${runSeed}+${round}`,
							})
						: Effect.succeed(0),
				),
			)
			const total = Num.sum(first, Num.sumAll(extra))
			const short = shortStates()
			if (Arr.isReadonlyArrayNonEmpty(short)) {
				const lines = Arr.map(states, (s) =>
					Arr.contains(constructedOnly, s)
						? `  ${s}: ${counts.get(s) ?? 0} (constructed only)`
						: `  ${s}: ${counts.get(s) ?? 0} of ${need(s)}${Arr.contains(short, s) ? "  <- short" : ""}`,
				)
				return yield* failure(
					Arr.join(
						[
							`seed ${runSeed}: ${total} passing generated histories reached too few of ${Arr.join(short, ", ")}`,
							...lines,
							"Constructed edges do not count here. Widen the arbitrary or raise runs; a state only a constructed edge can reach belongs in histories.constructedOnly.",
						],
						"\n",
					),
				)
			}
		})

	/** The edge on the fixed base (or the first sampled history when there is none). */
	const fixed = (c: Constructed<H>): Effect.Effect<H, OracleFailure> =>
		"history" in c
			? Effect.succeed(c.history)
			: histories.base !== undefined
				? Effect.succeed(c.build(histories.base))
				: Arbitrary.sampleEffect(histories.arbitrary, { count: 1, seed }).pipe(
						Effect.flatMap((sampled) => Effect.fromOption(Arr.head(sampled))),
						Effect.mapBoth({
							onFailure: () => failure(`cannot sample a base history (seed ${seed})`),
							onSuccess: c.build,
						}),
					)
	const constructed = (name: string) =>
		Effect.fromOption(Arr.findFirst(histories.constructed, (c) => c.name === name)).pipe(
			Effect.mapError(() => failure(`no constructed history named "${name}"`)),
			Effect.flatMap(fixed),
		)
	/** The edge holds, and reaches the states it `enters`. */
	const edgeHolds = (edge: Constructed<H>) => (history: H) =>
		Effect.flatMap(settle(history), (e) => {
			if (Option.isSome(e.verdict)) return Effect.fail(e.verdict.value)
			const missing = Arr.difference(edge.enters ?? [], reachedBy(e))
			return Arr.isReadonlyArrayNonEmpty(missing)
				? Effect.fail(
						new Violation({
							label: `"${edge.name}" enters`,
							path: "",
							actual: reachedBy(e),
							expected: edge.enters,
						}),
					)
				: Effect.succeed(true)
		})
	const breaksOn = (edge: Constructed<H>, where: string) => (history: H) =>
		Effect.mapError(edgeHolds(edge)(history), (e) =>
			failure(
				`breaks on "${edge.name}"${where}: ${explain(e)}\nhistory: ${Formatter.format(history, { space: 2 })}`,
			),
		)
	/** A built edge planted into sampled bases, checked so a failure shrinks its base. */
	const onBases = (edge: Constructed<H> & { readonly build: (base: H) => H }, runSeed: number) => {
		const bases = histories.bases ?? DEFAULT_BASES
		// The checker refuses zero runs, and zero bases asks for none.
		if (bases === 0) return Effect.void
		return Effect.flatMap(
			Arbitrary.checkEffect(Arbitrary.map(histories.arbitrary, edge.build), edgeHolds(edge), {
				runs: bases,
				seed: runSeed,
			}),
			(result) =>
				result._tag === "Passed"
					? Effect.void
					: Effect.fail(
							failure(
								Arr.join(
									[
										`"${edge.name}" on sampled bases, seed ${runSeed} (ORACLE_SEED=${runSeed} reproduces the random one)`,
										Arbitrary.formatCheckFailure(result) ?? result._tag,
									],
									"\n",
								),
							),
						),
		)
	}

	/** A planted wrong `run`, on the law's own runs and fixed seed (never `ORACLE_*`), so it is a fixed proof. */
	const mutantCase = (mutant: Mutant<P, O, E, R>): Case<S> => {
		const once = settleWith(wire({ ...definition, run: mutant.run }))
		const kept = (history: H) => Effect.map(once(history), (e) => Option.isNone(e.verdict))
		const caught = (effect: Effect.Effect<boolean, F | Violation, S>) =>
			Effect.match(effect, { onFailure: () => true, onSuccess: (k) => !k })
		const runs = histories.runs ?? DEFAULT_RUNS
		const bases = histories.bases ?? DEFAULT_BASES
		const byGenerated = Effect.map(
			Arbitrary.checkEffect(histories.arbitrary, kept, { runs, seed, maxShrinks: 0 }),
			(result) => result._tag === "Falsified",
		)
		/** A built edge on the fixed seed's sampled bases. */
		const onSampled = (c: Constructed<H>) =>
			"build" in c && bases > 0
				? Effect.map(
						Arbitrary.checkEffect(Arbitrary.map(histories.arbitrary, c.build), kept, {
							runs: bases,
							seed,
							maxShrinks: 0,
						}),
						(result) => result._tag === "Falsified",
					)
				: Effect.succeed(false)
		const byConstructed = Effect.map(
			Effect.forEach(histories.constructed, (c) =>
				Effect.flatMap(fixed(c), (history) =>
					Effect.filterOrElse(
						caught(kept(history)),
						(onFixed) => onFixed,
						() => onSampled(c),
					),
				),
			),
			Arr.some((c) => c),
		)
		const generatedMiss = `mutant "${mutant.name}" survived ${runs} generated histories on seed ${seed}`
		const constructedMiss = `mutant "${mutant.name}" survived ${histories.constructed.length} constructed histories (sampled bases on seed ${seed})`
		return {
			name: `mutant: ${mutant.name}`,
			test: Effect.gen(function* () {
				// Under a mutation run the planted mutant could only kill a code mutant by accident.
				if (globalThis.__stryker__ !== undefined) return
				const by = mutant.caughtBy ?? "generated"
				if (by === "constructed") {
					if (!(yield* byConstructed)) return yield* failure(constructedMiss)
					if (yield* byGenerated)
						return yield* failure(
							`mutant "${mutant.name}" is caught by the generated histories on seed ${seed}: drop caughtBy "constructed"`,
						)
					return
				}
				if (yield* byGenerated) return
				if (by === "either" && (yield* byConstructed)) return
				return yield* failure(
					by === "either"
						? `${generatedMiss}, and ${constructedMiss}`
						: `${generatedMiss}. Widen the arbitrary until it reaches the bug, or set caughtBy: "constructed" with the reason.`,
				)
			}),
		}
	}

	const definitionProblems = problems(definition)
	const regressions: ReadonlyArray<Case<S>> = Option.match(
		Option.filter(corpus, (path) => existsSync(path)),
		{
			onNone: () => [],
			onSome: (path) =>
				Exit.match(Schema.decodeExit(RegressionEntries)(readFileSync(path, "utf8")), {
					onFailure: (cause) => [
						{
							name: "regressions",
							test: Effect.fail(failure(`${path} is not a corpus: ${Cause.pretty(cause)}`)),
						},
					],
					onSuccess: (entries) =>
						Arr.flatMap(entries, (entry): ReadonlyArray<Case<S>> =>
							isHistory<H>(entry.history)
								? [
										{
											name: `regression: ${entry.name}`,
											test: Effect.asVoid(
												breaksOn(
													{ name: entry.name, history: entry.history },
													` (regression in ${path})`,
												)(entry.history),
											),
										},
									]
								: [],
						),
				}),
		},
	)

	return [
		...(Arr.isReadonlyArrayNonEmpty(definitionProblems)
			? [{ name: "law definition", test: Effect.fail(failure(Arr.join(definitionProblems, "\n"))) }]
			: []),
		...regressions,
		...Arr.flatMap(histories.constructed, (c): ReadonlyArray<Case<S>> => [
			{
				name: `constructed: ${c.name}`,
				test: judged(
					`constructed: ${c.name}`,
					Effect.flatMap(fixed(c), (h) =>
						Effect.asVoid(
							breaksOn(
								c,
								"build" in c && histories.base === undefined
									? ` (base sampled on seed ${seed})`
									: "",
							)(h),
						),
					),
				),
			},
			...("build" in c
				? [
						{
							name: `constructed: ${c.name}, on sampled bases`,
							// The fixed seed's bases, then a random seed's.
							test: Effect.gen(function* () {
								const o = yield* settings
								const random = yield* randomSeed(o)
								yield* Effect.forEach([seed, random], (s) => onBases(c, s), { discard: true })
							}),
						},
					]
				: []),
		]),
		...(Arr.isReadonlyArrayNonEmpty(constructedOnly)
			? [
					{
						name: "constructed: reaches its constructed-only states",
						test: Effect.gen(function* () {
							const seen = yield* Effect.forEach(histories.constructed, (c) =>
								fixed(c).pipe(
									Effect.flatMap(settle),
									Effect.mapBoth({
										onSuccess: (e) => (Option.isNone(e.verdict) ? reachedBy(e) : []),
										onFailure: (e) =>
											Schema.is(OracleFailure)(e) ? e : failure(explain(e)),
									}),
								),
							)
							const missing = Arr.difference(constructedOnly, Arr.flatten(seen))
							if (Arr.isReadonlyArrayNonEmpty(missing))
								return yield* failure(
									`no passing constructed edge reached ${Arr.join(missing, ", ")} (seed ${seed} for sampled bases)`,
								)
						}),
					},
				]
			: []),
		{
			name: `generated: seed ${seed}`,
			test: judged(
				`generated: seed ${seed}`,
				Effect.gen(function* () {
					const o = yield* settings
					const runs = yield* Effect.fromOption(
						runsWith(histories.runs ?? DEFAULT_RUNS, o.runs),
					).pipe(Effect.mapError(() => failure("ORACLE_RUNS must be N or Nx, a positive integer")))
					yield* generated(
						seed,
						runs,
						Option.orElse(Option.fromNullishOr(options.replay), () => o.replay),
						[],
					)
				}),
			),
		},
		{
			name: "generated: random seed",
			test: Effect.gen(function* () {
				const o = yield* settings
				const runs = yield* Effect.fromOption(runsWith(histories.runs ?? DEFAULT_RUNS, o.runs)).pipe(
					Effect.mapError(() => failure("ORACLE_RUNS must be N or Nx, a positive integer")),
				)
				const random = yield* randomSeed(o)
				yield* generated(random, runs, Option.none(), EXTRA_ROUNDS)
			}),
		},
		...Arr.map(definition.calibrations, (calibration) => ({
			name: `calibration: ${calibration.name}`,
			test: Effect.gen(function* () {
				const history = yield* constructed(calibration.history)
				const { plan, expected, observed, verdict } = yield* Effect.mapError(settle(history), (e) =>
					failure(`calibration history "${calibration.history}" fails: ${explain(e)}`),
				)
				if (Option.isSome(verdict)) {
					return yield* failure(
						`calibration history "${calibration.history}" already breaks the law: ${verdict.value.message}`,
					)
				}
				// A copy, so a corruption made in place still counts as a change. With no faithful copy
				// (a class instance, a cycle) the check alone judges the corruption.
				const before = snapshot(observed)
				const corrupted = yield* Effect.try({
					try: () => calibration.corrupt(observed, plan),
					catch: (e) =>
						failure(`calibration "${calibration.name}": corrupt threw ${Formatter.format(e)}`),
				})
				if (Option.exists(before, (copy) => Option.isNone(firstDifference(corrupted, copy)))) {
					return yield* failure(
						`ineffective calibration "${calibration.name}": corrupt returned a value equal to the observation, so it plants no wrong answer`,
					)
				}
				const rejected = yield* Effect.try({
					try: () => definition.check(plan, corrupted, expected),
					catch: (e) =>
						failure(
							`calibration "${calibration.name}": the check threw on the wrong answer: ${Formatter.format(e)}`,
						),
				})
				if (Option.isNone(rejected))
					return yield* failure(`the check accepts the planted wrong answer "${calibration.name}"`)
				if (calibration.label !== undefined && rejected.value.label !== calibration.label) {
					return yield* failure(
						`"${calibration.name}" failed "${rejected.value.label}", expected "${calibration.label}"`,
					)
				}
			}),
		})),
		...Arr.map(definition.mutants ?? [], mutantCase),
	]
}

/** One checkpoint in an ordered trace, including repeated observations at the same checkpoint. */
export interface Observation {
	readonly checkpoint: string
	readonly value: unknown
}
export type Driver<P> = (plan: P, observe: (checkpoint: string, value: Observation["value"]) => void) => void

/** Collect a synchronous driver's checkpoints as the observed value of a law. */
export const trace =
	<P>(drive: Driver<P>) =>
	(plan: P): Effect.Effect<ReadonlyArray<Observation>> =>
		Effect.sync(() => {
			const observations: Observation[] = []
			drive(plan, (checkpoint, value) => observations.push({ checkpoint, value }))
			return observations
		})
