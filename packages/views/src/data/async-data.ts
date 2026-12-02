import { Array as Arr, Function, Option, Record as Rec, Result, Schema as EffectSchema } from "effect"
import { taggedStruct } from "./tagged-union"

/**
 * A request's state in a Model: nothing asked (`Idle`), first load (`Loading`), reload over data
 * (`Refreshing`), failed with nothing to show (`Failure`), failed reload over data (`Stale`), or
 * loaded (`Success`). Same shape and helpers as the Foldkit `AsyncData` it replaced. Import as
 * `import * as AsyncData from "@maple/views/data/async-data"`.
 */
export type Idle = Readonly<{ _tag: "Idle" }>
export type Loading = Readonly<{ _tag: "Loading" }>
export type Refreshing<A> = Readonly<{ _tag: "Refreshing"; data: A }>
export type Failure<E> = Readonly<{ _tag: "Failure"; error: E }>
export type Stale<A, E> = Readonly<{ _tag: "Stale"; error: E; data: A }>
export type Success<A> = Readonly<{ _tag: "Success"; data: A }>
export type AsyncData<A, E> = Idle | Loading | Refreshing<A> | Failure<E> | Stale<A, E> | Success<A>

/** Parameter-free callable Schemas, so they also serve as union members. */
export const Idle = taggedStruct("Idle")
export const Loading = taggedStruct("Loading")

export const Refreshing = <A>(payload: Readonly<{ data: A }>): AsyncData<A, never> => ({
	_tag: "Refreshing",
	data: payload.data,
})
export const Failure = <E>(payload: Readonly<{ error: E }>): AsyncData<never, E> => ({
	_tag: "Failure",
	error: payload.error,
})
export const Stale = <A, E>(payload: Readonly<{ error: E; data: A }>): AsyncData<A, E> => ({
	_tag: "Stale",
	error: payload.error,
	data: payload.data,
})
export const Success = <A>(payload: Readonly<{ data: A }>): AsyncData<A, never> => ({
	_tag: "Success",
	data: payload.data,
})
export const succeed = <A, E = never>(data: A): AsyncData<A, E> => Success({ data })
export const fail = <E, A = never>(error: E): AsyncData<A, E> => Failure({ error })

export type AsyncDataEncoded<AI, EI> =
	| Readonly<{ _tag: "Idle" }>
	| Readonly<{ _tag: "Loading" }>
	| Readonly<{ _tag: "Refreshing"; data: AI }>
	| Readonly<{ _tag: "Failure"; error: EI }>
	| Readonly<{ _tag: "Stale"; error: EI; data: AI }>
	| Readonly<{ _tag: "Success"; data: AI }>

export type AsyncDataSchema<A, AI, E, EI> = Readonly<{
	schema: EffectSchema.Codec<AsyncData<A, E>, AsyncDataEncoded<AI, EI>>
	Idle: typeof Idle
	Loading: typeof Loading
	Refreshing: (payload: Readonly<{ data: A }>) => AsyncData<A, E>
	Failure: (payload: Readonly<{ error: E }>) => AsyncData<A, E>
	Stale: (payload: Readonly<{ error: E; data: A }>) => AsyncData<A, E>
	Success: (payload: Readonly<{ data: A }>) => AsyncData<A, E>
}>

/** The six-state Schema for the given data and error Schemas, with constructors typed to it. */
export const Schema = <A, AI, E, EI>(
	dataSchema: EffectSchema.Codec<A, AI>,
	errorSchema: EffectSchema.Codec<E, EI>,
): AsyncDataSchema<A, AI, E, EI> => {
	const RefreshingSchema = taggedStruct("Refreshing", { data: dataSchema })
	const FailureSchema = taggedStruct("Failure", { error: errorSchema })
	const StaleSchema = taggedStruct("Stale", { error: errorSchema, data: dataSchema })
	const SuccessSchema = taggedStruct("Success", { data: dataSchema })
	return {
		schema: EffectSchema.Union([
			Idle,
			Loading,
			RefreshingSchema,
			FailureSchema,
			StaleSchema,
			SuccessSchema,
		]),
		Idle,
		Loading,
		Refreshing: RefreshingSchema,
		Failure: FailureSchema,
		Stale: StaleSchema,
		Success: SuccessSchema,
	}
}

export const isIdle = <A, E>(self: AsyncData<A, E>): self is Idle => self._tag === "Idle"
/** Only the empty `Loading`, not `Refreshing`. */
export const isLoading = <A, E>(self: AsyncData<A, E>): self is Loading => self._tag === "Loading"
export const isRefreshing = <A, E>(self: AsyncData<A, E>): self is Refreshing<A> => self._tag === "Refreshing"
/** Only `Failure`, not `Stale`. */
export const isFailure = <A, E>(self: AsyncData<A, E>): self is Failure<E> => self._tag === "Failure"
export const isStale = <A, E>(self: AsyncData<A, E>): self is Stale<A, E> => self._tag === "Stale"
/** Only `Success`, not `Refreshing` or `Stale`. */
export const isSuccess = <A, E>(self: AsyncData<A, E>): self is Success<A> => self._tag === "Success"

/** The data of `Success`, `Refreshing` or `Stale`. */
export const getData = <A, E>(self: AsyncData<A, E>): Option.Option<A> =>
	isSuccess(self) || isRefreshing(self) || isStale(self) ? Option.some(self.data) : Option.none()

/** The error of `Failure` or `Stale`. */
export const getError = <A, E>(self: AsyncData<A, E>): Option.Option<E> =>
	isFailure(self) || isStale(self) ? Option.some(self.error) : Option.none()

export const hasData = <A, E>(self: AsyncData<A, E>): boolean => Option.isSome(getData(self))
export const hasError = <A, E>(self: AsyncData<A, E>): boolean => Option.isSome(getError(self))
/** A request in flight: `Loading` or `Refreshing` (a `Stale` fetch already failed). */
export const isPending = <A, E>(self: AsyncData<A, E>): boolean => isLoading(self) || isRefreshing(self)

const stateTags: ReadonlyArray<string> = ["Idle", "Loading", "Refreshing", "Failure", "Stale", "Success"]

export const isAsyncData = (input: unknown): input is AsyncData<unknown, unknown> =>
	typeof input === "object" &&
	input !== null &&
	"_tag" in input &&
	typeof input._tag === "string" &&
	stateTags.includes(input._tag)

type MatchHandlers<A, E, B, C, D, F, G, H> = Readonly<{
	onIdle: Function.LazyArg<B>
	onLoading: Function.LazyArg<C>
	onRefreshing: (data: A) => D
	onFailure: (error: E) => F
	onStale: (payload: Readonly<{ error: E; data: A }>) => G
	onSuccess: (data: A) => H
}>

/** All six states, each handler given its payload (`onStale` the whole `{ error, data }`). */
export const match: {
	<A, E, B, C = B, D = B, F = B, G = B, H = B>(
		handlers: MatchHandlers<A, E, B, C, D, F, G, H>,
	): (self: AsyncData<A, E>) => B | C | D | F | G | H
	<A, E, B, C = B, D = B, F = B, G = B, H = B>(
		self: AsyncData<A, E>,
		handlers: MatchHandlers<A, E, B, C, D, F, G, H>,
	): B | C | D | F | G | H
} = Function.dual(
	2,
	<A, E, B, C, D, F, G, H>(
		self: AsyncData<A, E>,
		handlers: MatchHandlers<A, E, B, C, D, F, G, H>,
	): B | C | D | F | G | H => {
		switch (self._tag) {
			case "Idle":
				return handlers.onIdle()
			case "Loading":
				return handlers.onLoading()
			case "Refreshing":
				return handlers.onRefreshing(self.data)
			case "Failure":
				return handlers.onFailure(self.error)
			case "Stale":
				return handlers.onStale({ error: self.error, data: self.data })
			case "Success":
				return handlers.onSuccess(self.data)
		}
	},
)

type MatchDataHandlers<A, E, B, C, D> = {
	readonly onEmpty: Function.LazyArg<B>
	readonly onFailure: (error: E) => C
	readonly onData: (data: A) => D
}

/** Three channels: `onData` (`Success`, `Refreshing`, `Stale`), `onFailure`, `onEmpty` (`Idle`, `Loading`). */
export const matchData: {
	<A, E, B, C = B, D = B>(handlers: MatchDataHandlers<A, E, B, C, D>): (self: AsyncData<A, E>) => B | C | D
	<A, E, B, C = B, D = B>(self: AsyncData<A, E>, handlers: MatchDataHandlers<A, E, B, C, D>): B | C | D
} = Function.dual(
	2,
	<A, E, B, C, D>(self: AsyncData<A, E>, handlers: MatchDataHandlers<A, E, B, C, D>): B | C | D => {
		const maybeData = getData(self)
		if (Option.isSome(maybeData)) return handlers.onData(maybeData.value)
		if (isFailure(self)) return handlers.onFailure(self.error)
		return handlers.onEmpty()
	},
)

type MatchDataSplitEmptyHandlers<A, E, B, C, D, F> = {
	readonly onIdle: Function.LazyArg<B>
	readonly onLoading: Function.LazyArg<C>
	readonly onFailure: (error: E) => D
	readonly onData: (data: A) => F
}

/** `matchData` with `onEmpty` split into `onIdle` and `onLoading`. */
export const matchDataSplitEmpty: {
	<A, E, B, C = B, D = B, F = B>(
		handlers: MatchDataSplitEmptyHandlers<A, E, B, C, D, F>,
	): (self: AsyncData<A, E>) => B | C | D | F
	<A, E, B, C = B, D = B, F = B>(
		self: AsyncData<A, E>,
		handlers: MatchDataSplitEmptyHandlers<A, E, B, C, D, F>,
	): B | C | D | F
} = Function.dual(
	2,
	<A, E, B, C, D, F>(
		self: AsyncData<A, E>,
		handlers: MatchDataSplitEmptyHandlers<A, E, B, C, D, F>,
	): B | C | D | F => {
		const maybeData = getData(self)
		if (Option.isSome(maybeData)) return handlers.onData(maybeData.value)
		if (isFailure(self)) return handlers.onFailure(self.error)
		if (isLoading(self)) return handlers.onLoading()
		return handlers.onIdle()
	},
)

/** Maps the data of the three data-bearing states, keeping each tag (and a `Stale` error). */
export const map: {
	<A, B>(f: (data: A) => B): <E>(self: AsyncData<A, E>) => AsyncData<B, E>
	<A, E, B>(self: AsyncData<A, E>, f: (data: A) => B): AsyncData<B, E>
} = Function.dual(2, <A, E, B>(self: AsyncData<A, E>, f: (data: A) => B): AsyncData<B, E> => {
	switch (self._tag) {
		case "Refreshing":
			return Refreshing({ data: f(self.data) })
		case "Stale":
			return Stale({ error: self.error, data: f(self.data) })
		case "Success":
			return Success({ data: f(self.data) })
		default:
			return self
	}
})

/** Maps the error of `Failure` and `Stale` (which keeps its data). */
export const mapError: {
	<E, E2>(f: (error: E) => E2): <A>(self: AsyncData<A, E>) => AsyncData<A, E2>
	<A, E, E2>(self: AsyncData<A, E>, f: (error: E) => E2): AsyncData<A, E2>
} = Function.dual(2, <A, E, E2>(self: AsyncData<A, E>, f: (error: E) => E2): AsyncData<A, E2> => {
	switch (self._tag) {
		case "Failure":
			return Failure({ error: f(self.error) })
		case "Stale":
			return Stale({ error: f(self.error), data: self.data })
		default:
			return self
	}
})

type MapBothHandlers<A, E, B, E2> = {
	readonly onData: (data: A) => B
	readonly onError: (error: E) => E2
}

/** `map` and `mapError` together; a `Stale` takes both. */
export const mapBoth: {
	<A, E, B, E2>(handlers: MapBothHandlers<A, E, B, E2>): (self: AsyncData<A, E>) => AsyncData<B, E2>
	<A, E, B, E2>(self: AsyncData<A, E>, handlers: MapBothHandlers<A, E, B, E2>): AsyncData<B, E2>
} = Function.dual(
	2,
	<A, E, B, E2>(self: AsyncData<A, E>, handlers: MapBothHandlers<A, E, B, E2>): AsyncData<B, E2> => {
		switch (self._tag) {
			case "Idle":
			case "Loading":
				return self
			case "Refreshing":
				return Refreshing({ data: handlers.onData(self.data) })
			case "Failure":
				return Failure({ error: handlers.onError(self.error) })
			case "Stale":
				return Stale({ error: handlers.onError(self.error), data: handlers.onData(self.data) })
			case "Success":
				return Success({ data: handlers.onData(self.data) })
		}
	},
)

/** Every data-bearing state becomes `f(data)` (dropping the tag and a `Stale` error). */
export const flatMap: {
	<A, B, E2>(f: (data: A) => AsyncData<B, E2>): <E>(self: AsyncData<A, E>) => AsyncData<B, E | E2>
	<A, E, B, E2>(self: AsyncData<A, E>, f: (data: A) => AsyncData<B, E2>): AsyncData<B, E | E2>
} = Function.dual(
	2,
	<A, E, B, E2>(self: AsyncData<A, E>, f: (data: A) => AsyncData<B, E2>): AsyncData<B, E | E2> => {
		switch (self._tag) {
			case "Idle":
			case "Loading":
			case "Failure":
				return self
			case "Refreshing":
			case "Stale":
			case "Success":
				return f(self.data)
		}
	},
)

/** The data of any data-bearing state, or `onEmpty()`. */
export const getOrElse: {
	<B>(onEmpty: Function.LazyArg<B>): <A, E>(self: AsyncData<A, E>) => A | B
	<A, E, B>(self: AsyncData<A, E>, onEmpty: Function.LazyArg<B>): A | B
} = Function.dual(2, <A, E, B>(self: AsyncData<A, E>, onEmpty: Function.LazyArg<B>): A | B =>
	Option.getOrElse(getData(self), onEmpty),
)

/** A keyed-cache read: a missing entry is `Idle`. */
export const fromOptionOrIdle = <A, E>(maybeEntry: Option.Option<AsyncData<A, E>>): AsyncData<A, E> =>
	Option.getOrElse(maybeEntry, (): AsyncData<A, E> => Idle())

/** `self` when it holds data, otherwise `that()`. */
export const orElse: {
	<A, E>(that: Function.LazyArg<AsyncData<A, E>>): (self: AsyncData<A, E>) => AsyncData<A, E>
	<A, E>(self: AsyncData<A, E>, that: Function.LazyArg<AsyncData<A, E>>): AsyncData<A, E>
} = Function.dual(
	2,
	<A, E>(self: AsyncData<A, E>, that: Function.LazyArg<AsyncData<A, E>>): AsyncData<A, E> =>
		hasData(self) ? self : that(),
)

/**
 * Revalidate on entry: `Success`/`Stale` move to `Refreshing`, `Idle`/`Failure` to `Loading`, and a
 * request in flight (`Loading`, `Refreshing`) is `None` (no transition, no load).
 */
export const revalidateOrLoad = <A, E>(self: AsyncData<A, E>): Option.Option<AsyncData<A, E>> => {
	switch (self._tag) {
		case "Idle":
		case "Failure":
			return Option.some(Loading())
		case "Loading":
		case "Refreshing":
			return Option.none()
		case "Stale":
		case "Success":
			return Option.some(Refreshing({ data: self.data }))
	}
}

/** Loaded-only revalidation: `Success`/`Stale` move to `Refreshing`, everything else is `None`. */
export const revalidate = <A, E>(self: AsyncData<A, E>): Option.Option<AsyncData<A, E>> =>
	isSuccess(self) || isStale(self) ? Option.some(Refreshing({ data: self.data })) : Option.none()

/** First-visit load: `Idle`/`Failure` start `Loading`, everything else is `None`. */
export const loadIfMissing = <A, E>(self: AsyncData<A, E>): Option.Option<AsyncData<A, E>> =>
	isIdle(self) || isFailure(self) ? Option.some(Loading()) : Option.none()

/**
 * Combines two values under `Failure > Loading > Idle > Stale > Refreshing > Success`: a no-data
 * state wins outright (`self`'s first), otherwise `f` combines both datas under the highest data tag.
 */
export const zipWith: {
	<A, E, B, C>(
		that: AsyncData<B, E>,
		f: (selfData: A, thatData: B) => C,
	): (self: AsyncData<A, E>) => AsyncData<C, E>
	<A, E, B, C>(
		self: AsyncData<A, E>,
		that: AsyncData<B, E>,
		f: (selfData: A, thatData: B) => C,
	): AsyncData<C, E>
} = Function.dual(
	3,
	<A, E, B, C>(
		self: AsyncData<A, E>,
		that: AsyncData<B, E>,
		f: (selfData: A, thatData: B) => C,
	): AsyncData<C, E> => {
		if (isFailure(self)) return self
		if (isFailure(that)) return that
		if (isLoading(self) || isLoading(that)) return Loading()
		if (isIdle(self) || isIdle(that)) return Idle()
		const data = f(self.data, that.data)
		if (isStale(self)) return Stale({ error: self.error, data })
		if (isStale(that)) return Stale({ error: that.error, data })
		if (isRefreshing(self) || isRefreshing(that)) return Refreshing({ data })
		return Success({ data })
	},
)

type AnyAsyncData = AsyncData<unknown, unknown>

const combineLattice = <R>(
	states: ReadonlyArray<AnyAsyncData>,
	combineData: (datas: ReadonlyArray<unknown>) => R,
): AsyncData<R, unknown> => {
	const maybeFailure = Arr.findFirst(states, isFailure)
	if (Option.isSome(maybeFailure)) return maybeFailure.value
	if (Arr.some(states, isLoading)) return Loading()
	if (Arr.some(states, isIdle)) return Idle()
	const data = combineData(Arr.getSomes(Arr.map(states, getData)))
	const maybeStale = Arr.findFirst(states, isStale)
	if (Option.isSome(maybeStale)) return Stale({ error: maybeStale.value.error, data })
	if (Arr.some(states, isRefreshing)) return Refreshing({ data })
	return Success({ data })
}

const isIterable = (
	source: Iterable<AnyAsyncData> | Record<string, AnyAsyncData>,
): source is Iterable<AnyAsyncData> => Symbol.iterator in source

type AllResult<Inputs> = [Inputs] extends [ReadonlyArray<AsyncData<unknown, unknown>>]
	? AsyncData<
			{ -readonly [K in keyof Inputs]: [Inputs[K]] extends [AsyncData<infer A, unknown>] ? A : never },
			Inputs[number] extends never
				? never
				: [Inputs[number]] extends [AsyncData<unknown, infer E>]
					? E
					: never
		>
	: [Inputs] extends [Iterable<AsyncData<infer A, infer E>>]
		? AsyncData<Array<A>, E>
		: AsyncData<
				{
					-readonly [K in keyof Inputs]: [Inputs[K]] extends [AsyncData<infer A, unknown>]
						? A
						: never
				},
				Inputs[keyof Inputs] extends never
					? never
					: [Inputs[keyof Inputs]] extends [AsyncData<unknown, infer E>]
						? E
						: never
			>

/**
 * Combines an iterable (into an in-order array) or a record (into a struct) under the `zipWith`
 * lattice; the leftmost `Failure` or `Stale` error wins.
 */
export const all = <
	const Inputs extends Iterable<AsyncData<unknown, unknown>> | Record<string, AsyncData<unknown, unknown>>,
>(
	inputs: Inputs,
): AllResult<Inputs> => {
	const source: Iterable<AnyAsyncData> | Record<string, AnyAsyncData> = inputs
	const combined: AnyAsyncData = isIterable(source)
		? combineLattice(Arr.fromIterable(source), (datas) => datas)
		: combineLattice(Rec.values(source), (datas) => Rec.fromEntries(Arr.zip(Rec.keys(source), datas)))
	// SAFETY: `combineLattice` builds the array or struct `AllResult` describes, in input order.
	// @effect-diagnostics-next-line *:off
	return combined as AllResult<Inputs>
}

/**
 * Folds a settled `Result` into the previous state: success is `Success`; failure is `Stale` over
 * the previous data, or `Failure` when there was none.
 */
export const settle: {
	<A, E>(result: Result.Result<A, E>): (self: AsyncData<A, E>) => AsyncData<A, E>
	<A, E>(self: AsyncData<A, E>, result: Result.Result<A, E>): AsyncData<A, E>
} = Function.dual(2, <A, E>(self: AsyncData<A, E>, result: Result.Result<A, E>): AsyncData<A, E> =>
	Result.match(result, {
		onSuccess: (data): AsyncData<A, E> => Success({ data }),
		onFailure: (error) =>
			Option.match(getData(self), {
				onNone: (): AsyncData<A, E> => Failure({ error }),
				onSome: (data) => Stale({ error, data }),
			}),
	}),
)
