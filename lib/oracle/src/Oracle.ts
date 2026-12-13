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
import { describe, it, type Vitest } from "@effect/vitest"
import { Number as Num, Arbitrary, Array as Arr, Effect, Layer, Option, Random, Schema } from "effect"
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

/** A law the code keeps, and how to hold it to account. */
export interface Law<H, P, X, O, E = never, R = never> {
	readonly id: string
	/** "For every …": what the code promises. */
	readonly statement: string
	/** Where the promise is written: docs, JSDoc, a test, or a maintainer's decision. */
	readonly authority: string
	/** What the law leaves out, said out loud. */
	readonly limits?: string
	/** The code the law speaks for, as `path#function` (what a mutation run should mutate). */
	readonly owns?: ReadonlyArray<string>
	readonly histories: {
		readonly arbitrary: Arbitrary.Arbitrary<H>
		readonly constructed: ReadonlyArray<Constructed<H>>
		/** Generated runs per seed (default 100). */
		readonly runs?: number
		/** The fixed seed every run checks (default 1); a random seed runs beside it. */
		readonly seed?: number
		/** States the histories must reach between them, as named by `reached`. */
		readonly states?: ReadonlyArray<string>
		/** The base a built edge starts from in its fixed test and in calibrations. */
		readonly base?: H
		/** Sampled bases each built edge also runs on (default 3). */
		readonly bases?: number
	}
	/** A history as the code's input (`Function.identity` when they are the same). */
	readonly resolve: (history: H) => P
	/** What the law owes, from the plan alone. Must not import the code under test. */
	readonly model: (plan: P) => X
	/** The real code on the plan. A failure here falsifies the law; observe errors with `Effect.result` instead. */
	readonly run: (plan: P) => Effect.Effect<O, E, R>
	/** `none` when the observation keeps the law, else where it breaks. */
	readonly check: (plan: P, observed: O, expected: X) => Option.Option<Violation>
	/** Names of the states this history reached, for `histories.states`. */
	readonly reached?: (plan: P, observed: O, expected: X) => ReadonlyArray<string>
	readonly calibrations: Arr.NonEmptyReadonlyArray<Calibration<P, O>>
	/**
	 * A work bound, for code with shortcuts that change no answer: under a mutation run (see `Work`),
	 * a change doing more than `ratio` times the unmodified code's work on a judged test fails it,
	 * so dropping a shortcut is caught. Judges the constructed, fixed-seed and reach tests; random
	 * seeds and calibrations are never judged. `ratio` is at least 1; 1 rejects any extra work.
	 */
	readonly work?: { readonly ratio: number }
}

/** Where an observation breaks its law. */
export class Violation extends Schema.TaggedError<Violation>()("@maple/oracle/Violation", {
	label: Schema.String,
	path: Schema.String,
	actual: Schema.Unknown,
	expected: Schema.Unknown,
}) {
	override get message() {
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

/** The first violation among several checks. */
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
	definition: Law<H, P, X, O, E, R>,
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
}

/**
 * Register the law as a Vitest suite: each constructed history, the generated histories on the
 * fixed seed and on a random one, each calibration, and (with `states`) the reach check.
 */
export const test = <H, P, X, O, E>(definition: Law<H, P, X, O, E>, options: TestOptions = {}) =>
	register(definition, (history) => evaluate(definition, history), options, plainSuite)

/**
 * `test` for a law whose code needs services. The layer is built fresh for every evaluation, so a
 * stateful service (a test database) never carries one history into the next.
 */
export const testLayer = <H, P, X, O, E, R, LE>(
	definition: Law<H, P, X, O, E, R>,
	layer: Layer.Layer<R, LE>,
	options: TestOptions = {},
) =>
	register(
		definition,
		// A test is an entry point: each evaluation gets its own fresh services.
		// @effect-diagnostics-next-line strictEffectProvide:off
		(history) => Effect.provide(evaluate(definition, history), Layer.fresh(layer)),
		options,
		plainSuite,
	)

/**
 * `test` inside an `@effect/vitest` `layer` block, for laws whose services are too costly to build
 * per history (a warehouse seeded with a world of rows). The block builds the layer once for every
 * law registered in it, so each history reads the same services: a law must leave them as it found
 * them.
 *
 * ```ts
 * layer(warehouseLayer, { timeout: 240_000 })("metrics", (it) => {
 *   Oracle.testIn(it, timeseries)
 *   Oracle.testIn(it, breakdown)
 * })
 * ```
 */
export const testIn = <H, P, X, O, E, R>(
	it: Vitest.MethodsNonLive<R>,
	definition: Law<H, P, X, O, E, R>,
	options: TestOptions = {},
) => register(definition, (history) => evaluate(definition, history), options, suiteOn(it))

const DEFAULT_TIMEOUT = 60_000

/** Where a law's tests are registered: a plain `describe`, or a block sharing a layer's services. */
type Suite<R> = (name: string, body: (it: Vitest.MethodsNonLive<R>) => void) => void

const suiteOn =
	<R>(methods: Vitest.MethodsNonLive<R>): Suite<R> =>
	(name, body) =>
		describe(name, () => body(methods))

const plainSuite: Suite<never> = suiteOn(it)

const register = <H, P, X, O, E, R, F, S>(
	definition: Law<H, P, X, O, E, R>,
	once: (history: H) => Effect.Effect<Evaluation<P, X, O>, F, S>,
	options: TestOptions,
	suite: Suite<S>,
) => {
	const id = definition.id
	const failure = (message: string) => new OracleFailure({ law: id, message })
	const histories = definition.histories
	const seed = histories.seed ?? 1
	const runs = histories.runs ?? 100
	const timeout = options.timeout ?? DEFAULT_TIMEOUT
	/** A test the work bound judges: its work recorded under the dry run, bounded under a mutant. */
	const judged = <E2>(name: string, effect: Effect.Effect<void, E2, S>) =>
		definition.work === undefined
			? effect
			: Effect.flatMap(
					Work.bounded(`${id} > ${name}`, definition.work.ratio, effect),
					([, judgement]) =>
						judgement._tag === "Exceeded"
							? Effect.fail(
									failure(
										`work bound: ${judgement.work} site evaluations, more than ${definition.work?.ratio ?? 1} × the unmodified code's ${judgement.baseline}`,
									),
								)
							: Effect.void,
				)

	const holds = (history: H) =>
		Effect.flatMap(once(history), ({ verdict }) =>
			Option.match(verdict, { onNone: () => Effect.succeed(true), onSome: Effect.fail }),
		)
	const generated = (runSeed: number) =>
		Effect.flatMap(Arbitrary.checkEffect(histories.arbitrary, holds, { runs, seed: runSeed }), (result) =>
			result._tag === "Passed"
				? Effect.void
				: Effect.fail(
						failure(`seed ${runSeed}\n${Arbitrary.formatCheckFailure(result) ?? result._tag}`),
					),
		)
	/** The edge on the fixed base (or the first sampled history when there is none). */
	const fixed = (c: Constructed<H>): Effect.Effect<H, OracleFailure> =>
		"history" in c
			? Effect.succeed(c.history)
			: histories.base !== undefined
				? Effect.succeed(c.build(histories.base))
				: Arbitrary.sampleEffect(histories.arbitrary, { count: 1, seed }).pipe(
						Effect.flatMap((sampled) => Effect.fromOption(Arr.head(sampled))),
						Effect.mapBoth({
							onFailure: () => failure("cannot sample a base history"),
							onSuccess: c.build,
						}),
					)
	/** The edge planted into sampled bases (none for a fixed history). */
	const varied = (c: Constructed<H>, runSeed: number): Effect.Effect<ReadonlyArray<H>, OracleFailure> =>
		"history" in c
			? Effect.succeed([])
			: Arbitrary.sampleEffect(histories.arbitrary, {
					count: histories.bases ?? 3,
					seed: runSeed,
				}).pipe(
					Effect.mapBoth({
						onFailure: () => failure("cannot sample base histories"),
						onSuccess: Arr.map(c.build),
					}),
				)
	const constructed = (name: string) =>
		Effect.fromOption(Arr.findFirst(histories.constructed, (c) => c.name === name)).pipe(
			Effect.mapError(() => failure(`no constructed history named "${name}"`)),
			Effect.flatMap(fixed),
		)
	const breaksOn = (edge: Constructed<H>) => (history: H) =>
		Effect.flatMap(once(history), ({ verdict, plan, observed, expected }) => {
			if (Option.isSome(verdict))
				return Effect.fail(
					failure(`breaks on "${edge.name}": ${verdict.value.message}\nhistory: ${show(history)}`),
				)
			if (edge.enters === undefined) return Effect.void
			const seen = definition.reached?.(plan, observed, expected) ?? []
			const missing = Arr.difference(edge.enters, seen)
			return Arr.isReadonlyArrayNonEmpty(missing)
				? Effect.fail(failure(`"${edge.name}" missed ${Arr.join(missing, ", ")}`))
				: Effect.void
		})

	suite(id, (it) => {
		Arr.forEach(histories.constructed, (c) => {
			it.effect(
				`constructed: ${c.name}`,
				() => judged(`constructed: ${c.name}`, Effect.flatMap(fixed(c), breaksOn(c))),
				timeout,
			)
			if ("build" in c) {
				it.effect(
					`constructed: ${c.name}, on sampled bases`,
					() =>
						// The fixed seed's bases, then a random seed's.
						Random.nextIntBetween(1, Num.decrement(2 ** 31)).pipe(
							Effect.flatMap((random) => Effect.forEach([seed, random], (s) => varied(c, s))),
							Effect.flatMap((all) =>
								Effect.forEach(Arr.flatten(all), breaksOn(c), { discard: true }),
							),
						),
					timeout,
				)
			}
		})

		it.effect(
			`generated: seed ${seed}`,
			() => judged(`generated: seed ${seed}`, generated(seed)),
			timeout,
		)

		it.effect(
			"generated: random seed",
			() => Effect.flatMap(Random.nextIntBetween(0, Num.decrement(2 ** 31)), generated),
			timeout,
		)

		Arr.forEach(definition.calibrations, (calibration) => {
			it.effect(
				`calibration: ${calibration.name}`,
				() =>
					Effect.gen(function* () {
						const history = yield* constructed(calibration.history)
						const { plan, expected, observed, verdict } = yield* once(history)
						if (Option.isSome(verdict)) {
							return yield* failure(
								`calibration history "${calibration.history}" already breaks the law: ${verdict.value.message}`,
							)
						}
						const rejected = definition.check(plan, calibration.corrupt(observed, plan), expected)
						if (Option.isNone(rejected))
							return yield* failure(
								`the check accepts the planted wrong answer "${calibration.name}"`,
							)
						if (calibration.label !== undefined && rejected.value.label !== calibration.label) {
							return yield* failure(
								`"${calibration.name}" failed "${rejected.value.label}", expected "${calibration.label}"`,
							)
						}
					}),
				timeout,
			)
		})

		const states = histories.states
		const reached = definition.reached
		if (states !== undefined && reached !== undefined) {
			it.effect(
				"reaches every state",
				() =>
					judged(
						"reaches every state",
						Effect.gen(function* () {
							const sampled = yield* Arbitrary.sampleEffect(histories.arbitrary, {
								count: runs,
								seed,
							})
							const edges = yield* Effect.forEach(histories.constructed, fixed)
							const all = [...edges, ...sampled]
							const seen = yield* Effect.forEach(all, (history) =>
								Effect.map(once(history), (e) => reached(e.plan, e.observed, e.expected)),
							)
							const missing = Arr.difference(states, Arr.flatten(seen))
							if (Arr.isReadonlyArrayNonEmpty(missing)) {
								return yield* failure(`no history reached ${Arr.join(missing, ", ")}`)
							}
						}),
					),
				timeout,
			)
		}
	})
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
