/**
 * Replays explorer model paths against the real system. After every action the driver's
 * observation of the system must equal the model's abstraction of its own state.
 */
import { Array as Arr, Effect, Number as Num, Option, Random, Result, Schema, type Scope } from "effect"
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

const names = <S>(path: Path<S>) => Arr.map(path, (step) => step.action)

const trail = (actions: ReadonlyArray<string>) => `[${Arr.join(actions, " ")}]`

/**
 * A state's successors, pulled lazily until more than `cap` are found. One action name leading
 * to two different states is ambiguous: a replay could only ever follow one of them.
 */
const successors = <S extends Schema.Json>(
	model: Model<S>,
	state: S,
	where: () => ReadonlyArray<string>,
	cap = Number.POSITIVE_INFINITY,
): Result.Result<ReadonlyArray<Step<S>>, ConformFailure> => {
	const steps: Array<Step<S>> = []
	const byAction = new Map<string, S>()
	for (const [action, next] of model.next(state)) {
		if (byAction.has(action)) {
			if (Option.isSome(firstDifference(byAction.get(action), next)))
				return Result.fail(
					selection(
						`${action} leads to two different states after ${trail(where())}; give each successor its own action name`,
						[...where(), action],
					),
				)
			continue
		}
		byAction.set(action, next)
		steps.push({ action, state: next })
		if (steps.length > cap) break
	}
	return Result.succeed(steps)
}

const tip = <S extends Schema.Json>(model: Model<S>, path: Path<S>) =>
	Option.match(Arr.last(path), { onNone: () => model.initial, onSome: (step) => step.state })

interface Node<S> {
	readonly step: Step<S>
	readonly parent: Node<S> | undefined
}

const pathOf = <S>(node: Node<S> | undefined): Path<S> => {
	const steps: Array<Step<S>> = []
	for (let n = node; n !== undefined; n = n.parent) steps.push(n.step)
	return Arr.reverse(steps)
}

// Iterative over linked nodes, so a deep model needs no stack, and a wide level stops
// pulling successors as soon as it passes `limit`.
const expand = <S extends Schema.Json>(
	model: Model<S>,
	depth: number,
	limit: number,
): Result.Result<ReadonlyArray<Path<S>>, ConformFailure> => {
	const over = Result.fail(selection(`Exceeded ${limit} paths`, []))
	if (!(limit >= 1)) return over
	let frontier: ReadonlyArray<Node<S> | undefined> = [undefined]
	for (let left = depth; left > 0; left = Num.decrement(left)) {
		const next: Array<Node<S> | undefined> = []
		let grew = false
		for (const node of frontier) {
			const state = node === undefined ? model.initial : node.step.state
			const options = successors(
				model,
				state,
				() => names(pathOf(node)),
				Num.subtract(limit, next.length),
			)
			if (Result.isFailure(options)) return Result.fail(options.failure)
			if (options.success.length === 0) next.push(node)
			for (const step of options.success) next.push({ step, parent: node })
			grew ||= options.success.length > 0
			if (next.length > limit) return over
		}
		frontier = next
		// Nothing grew: every path ended in a state without successors.
		if (!grew) break
	}
	return Result.succeed(Arr.map(frontier, pathOf))
}

const walk = <S extends Schema.Json>(
	model: Model<S>,
	path: Path<S>,
	left: number,
): Effect.Effect<Path<S>, ConformFailure> =>
	Effect.flatMap(Effect.fromResult(successors(model, tip(model, path), () => names(path))), (options) => {
		if (left <= 0 || options.length === 0) return Effect.succeed(path)
		return Effect.flatMap(Random.nextIntBetween(0, options.length, { halfOpen: true }), (index) =>
			Option.match(Arr.get(options, index), {
				onNone: () => Effect.succeed(path),
				onSome: (step) => walk(model, [...path, step], Num.decrement(left)),
			}),
		)
	})

const follow = <S extends Schema.Json>(model: Model<S>, actions: ReadonlyArray<string>) =>
	Effect.reduce(actions, Arr.empty<Step<S>>, (path: Path<S>, action) =>
		Effect.flatMap(Effect.fromResult(successors(model, tip(model, path), () => names(path))), (options) =>
			Option.match(
				Arr.findFirst(options, (s) => s.action === action),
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
				: yield* Effect.fromResult(expand(model, options.depth, options.maxPaths ?? 10_000))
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
			Effect.mapError(effect, (error) => {
				// The error type is the driver's own; one that cannot be shown must not lose the trace.
				const detail = Result.merge(
					Result.try({
						try: () => `: ${show(error)}`,
						catch: () => " with an error that could not be formatted",
					}),
				)
				return new ConformFailure({
					message: `The driver failed after ${trail(done)} of ${trail(path)}${detail}`,
					actions: done,
					path,
				})
			})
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
							// A thunk: `abstract` must read the system only after `apply` succeeded.
							() => compare(ctx, step.state, done, actions),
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
