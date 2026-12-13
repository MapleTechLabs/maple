/**
 * Replays explorer model paths against the real system. After every action the driver's
 * observation of the system must equal the model's abstraction of its own state.
 */
import { Array as Arr, Effect, Number as Num, Option, Random, Schema, type Scope } from "effect"
import { firstDifference, type Same, show } from "./Diff"
import type { Model } from "./Explore"

/** The real system under one path: built fresh per path, driven one model action at a time. */
export interface Driver<Ctx, A, E = never, R = never> {
	/** Runs once per path, in a scope that closes when the path ends. */
	readonly setup: Effect.Effect<Ctx, E, R | Scope.Scope>
	readonly apply: (ctx: Ctx, action: string) => Effect.Effect<void, E, R>
	readonly abstract: (ctx: Ctx) => Effect.Effect<A, E, R>
}

export interface Options<S, A> {
	/** What the driver's `abstract` must observe in each model state. */
	readonly abstraction: (state: S) => A
	/** Every path of exactly this many actions, or shorter where the model has no successor. */
	readonly depth?: number
	/** Random walks of up to `length` actions, each successor picked uniformly; `seed` replays them. */
	readonly walks?: { readonly count: number; readonly length: number; readonly seed: number }
	/** Explicit action sequences, each checked to be a path of the model. */
	readonly paths?: ReadonlyArray<ReadonlyArray<string>>
	/** Exceeding this many enumerated paths aborts the check (default 10,000). */
	readonly maxPaths?: number
	readonly same?: Same
}

/** The real system parted from the model, or a driver step failed. */
export class ConformFailure extends Schema.TaggedError<ConformFailure>()("@maple/oracle/ConformFailure", {
	message: Schema.String,
	/** The actions applied so far, the failing one last. Empty when the initial states differ. */
	actions: Schema.Array(Schema.String),
	path: Schema.Array(Schema.String),
}) {}

const selection = (message: string, path: ReadonlyArray<string>) =>
	new ConformFailure({ message, actions: [], path })

export interface Step<S> {
	readonly action: string
	readonly state: S
}

type Path<S> = ReadonlyArray<Step<S>>

const successors = <S extends Schema.Json>(model: Model<S>, state: S): Path<S> =>
	Arr.map(Arr.fromIterable(model.next(state)), ([action, next]) => ({ action, state: next }))

const tip = <S extends Schema.Json>(model: Model<S>, path: Path<S>) =>
	Option.match(Arr.last(path), { onNone: () => model.initial, onSome: (step) => step.state })

const names = <S>(path: Path<S>) => Arr.map(path, (step) => step.action)

const trail = (actions: ReadonlyArray<string>) => `[${Arr.join(actions, " ")}]`

const expand = <S extends Schema.Json>(
	model: Model<S>,
	paths: ReadonlyArray<Path<S>>,
	left: number,
	limit: number,
): Effect.Effect<ReadonlyArray<Path<S>>, ConformFailure> => {
	if (left <= 0) return Effect.succeed(paths)
	const next = Arr.flatMap(paths, (path) => {
		const options = successors(model, tip(model, path))
		return options.length === 0 ? [path] : Arr.map(options, (step) => [...path, step])
	})
	if (next.length > limit) return Effect.fail(selection(`Exceeded ${limit} paths`, []))
	// Nothing grew: every path ended in a state without successors.
	const grew = next.length !== paths.length || !Arr.every(next, (path, i) => path === paths[i])
	return grew ? expand(model, next, Num.decrement(left), limit) : Effect.succeed(next)
}

const walk = <S extends Schema.Json>(
	model: Model<S>,
	path: Path<S>,
	left: number,
): Effect.Effect<Path<S>> => {
	const options = successors(model, tip(model, path))
	if (left <= 0 || options.length === 0) return Effect.succeed(path)
	return Effect.flatMap(Random.nextIntBetween(0, options.length, { halfOpen: true }), (index) =>
		Option.match(Arr.get(options, index), {
			onNone: () => Effect.succeed(path),
			onSome: (step) => walk(model, [...path, step], Num.decrement(left)),
		}),
	)
}

const follow = <S extends Schema.Json>(model: Model<S>, actions: ReadonlyArray<string>) =>
	Effect.reduce(actions, Arr.empty<Step<S>>, (path: Path<S>, action) =>
		Option.match(
			Arr.findFirst(successors(model, tip(model, path)), (s) => s.action === action),
			{
				onNone: () =>
					Effect.fail(
						selection(`${action} is not a successor after ${trail(names(path))}`, [
							...names(path),
							action,
						]),
					),
				onSome: (step) => Effect.succeed<Path<S>>([...path, step]),
			},
		),
	)

/** The paths `options` selects, explicit ones first, then breadth-first, then walks; no repeats. */
export const paths = <S extends Schema.Json, A>(
	model: Model<S>,
	options: Options<S, A>,
): Effect.Effect<ReadonlyArray<Path<S>>, ConformFailure> =>
	Effect.gen(function* () {
		const explicit = yield* Effect.forEach(options.paths ?? [], (actions) => follow(model, actions))
		const bfs =
			options.depth === undefined
				? []
				: yield* expand(model, [[]], options.depth, options.maxPaths ?? 10_000)
		const walks =
			options.walks === undefined
				? []
				: yield* Effect.forEach(Arr.replicate(options.walks.length, options.walks.count), (length) =>
						walk(model, [], length),
					).pipe(Random.withSeed(options.walks.seed))
		const all = [...explicit, ...bfs, ...walks]
		if (all.length === 0) return yield* selection("Expected depth, walks or paths", [])
		return Arr.dedupeWith(
			all,
			(a, b) => a.length === b.length && Arr.every(a, (step, i) => step.action === b[i]?.action),
		)
	})

/**
 * Replays every selected path on a fresh `driver.setup` and compares `driver.abstract` with
 * `options.abstraction` before the first action and after each one. Fails with the first
 * divergence: the actions so far and where the observations part.
 */
export const check = <S extends Schema.Json, Ctx, A, E, R>(
	model: Model<S>,
	driver: Driver<Ctx, A, E, R>,
	options: Options<S, A>,
): Effect.Effect<{ readonly paths: number; readonly steps: number }, ConformFailure, R> => {
	// A driver failure carries the path too, so a stuck replay names where it stuck.
	const traced =
		(done: ReadonlyArray<string>, path: ReadonlyArray<string>) =>
		<X, R2>(effect: Effect.Effect<X, E, R2>) =>
			Effect.mapError(
				effect,
				(error) =>
					new ConformFailure({
						message: `The driver failed after ${trail(done)} of ${trail(path)}: ${show(error)}`,
						actions: done,
						path,
					}),
			)
	const compare = (ctx: Ctx, state: S, done: ReadonlyArray<string>, path: ReadonlyArray<string>) =>
		Effect.flatMap(traced(done, path)(driver.abstract(ctx)), (actual) =>
			Option.match(firstDifference(actual, options.abstraction(state), options.same), {
				onNone: () => Effect.void,
				onSome: (d) =>
					Effect.fail(
						new ConformFailure({
							message: `After ${trail(done)} of ${trail(path)}: at ${d.path || "the root"} the system has ${show(d.actual)}, the model ${show(d.expected)}`,
							actions: done,
							path,
						}),
					),
			}),
		)
	const replay = (path: Path<S>) =>
		Effect.scoped(
			Effect.gen(function* () {
				const actions = names(path)
				const ctx = yield* traced([], actions)(driver.setup)
				yield* compare(ctx, model.initial, [], actions)
				yield* Effect.forEach(
					path,
					(step, index) => {
						const done = Arr.take(actions, Num.increment(index))
						return Effect.andThen(
							traced(done, actions)(driver.apply(ctx, step.action)),
							compare(ctx, step.state, done, actions),
						)
					},
					{ discard: true },
				)
			}),
		)
	return Effect.flatMap(paths(model, options), (selected) =>
		Effect.as(Effect.forEach(selected, replay, { discard: true }), {
			paths: selected.length,
			steps: Num.sumAll(Arr.map(selected, Arr.length)),
		}),
	)
}
