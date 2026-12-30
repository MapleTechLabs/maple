/**
 * Reads of a query outside a watch: a hovered link's preload and a read another read or a Command
 * makes. Each goes through the app's one Effect UI query cache (the root runtime's), so the page that
 * opens, or the next reader, joins the fetch in flight or reuses its fresh answer.
 */
import type { Query } from "effect/ui"
import { Effect, Layer } from "effect"
import type { Resources } from "../platform/resources"

/** A query service with the layer that provides its fetcher (`static readonly layer`). */
export interface QueryWithLayer<Self, Args, A, E, R> {
	readonly get: (args: Args) => Effect.Effect<A, E, Self | Query.Cache>
	readonly invalidate: (args?: Args) => Effect.Effect<void, never, Query.Cache>
	readonly layer: Layer.Layer<Self, never, R>
}

/** A read warmed on link intent for `defineNativePage`'s `preload`: which entry, and the read. */
export interface NativePreload<R> {
	readonly query: object
	readonly args: unknown
	readonly run: Effect.Effect<void, never, R>
}

/** A read a page's `preload` returns: it runs on the app's resources and query cache. */
export type AppPreload = NativePreload<Resources | Query.Cache>

/**
 * The entry for `args` from the cache: fresh, joined while in flight, or fetched and stored;
 * `refresh` marks it stale first, so every reader sees the new answer.
 */
export const readQuery = <Self, Args, A, E, R>(
	query: QueryWithLayer<Self, Args, A, E, R>,
	args: Args,
	refresh = false,
): Effect.Effect<A, E, R | Query.Cache> =>
	Effect.scoped(
		Effect.flatMap(Layer.build(query.layer), (fetcher) =>
			Effect.provideContext(
				Effect.andThen(refresh ? query.invalidate(args) : Effect.void, query.get(args)),
				fetcher,
			),
		),
	)

/** `Args` from the query alone, so a field it does not have is an error; `{}` would otherwise take any. */
type ExactArgs<Args> = NoInfer<Args> & (keyof Args extends never ? Record<string, never> : unknown)

/** The same read, warmed on link intent; a failure is left for the page to show. */
export const preloadQuery = <Self, Args, A, E, R>(
	query: QueryWithLayer<Self, Args, A, E, R>,
	args: ExactArgs<Args>,
): NativePreload<R | Query.Cache> => ({ query, args, run: Effect.ignore(readQuery(query, args)) })

/** Runs reads together; a failed one is left for the page to show. */
export const runPreloads = <R>(preloads: ReadonlyArray<NativePreload<R>>): Effect.Effect<void, never, R> =>
	Effect.forEach(preloads, (preload) => preload.run, { concurrency: "unbounded", discard: true })

/**
 * A read whose answer gives the page's next args (an entry clock, a resolved window): `next` is the
 * page's own derivation from that answer, so the reads it warms are the ones the page watches.
 */
export const preloadThen = <Self, Args, A, E, R, R2>(
	query: QueryWithLayer<Self, Args, A, E, R>,
	args: ExactArgs<Args>,
	next: (value: A) => ReadonlyArray<NativePreload<R2>>,
): NativePreload<R | R2 | Query.Cache> => ({
	query,
	args,
	run: Effect.ignore(Effect.flatMap(readQuery(query, args), (value) => runPreloads(next(value)))),
})
