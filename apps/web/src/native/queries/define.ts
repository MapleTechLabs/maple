// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Native queries whose fetch goes through the app's `ReadCache`, under the request key a Foldkit
 * page builds. Each island has its own Effect UI cache; `ReadCache` is the one shared across pages
 * (and with link preload) until the root swap gives the app a single query cache.
 */
import { type RequestKey, requestKey } from "@maple/views/data/request-key"
import { Effect, HashSet, Ref, type Schema } from "effect"
import { ReadCache } from "../../data/read-cache"

export interface CachedReadSpec<Args, S extends Schema.Top, E, R> {
	/** The request key's operation, spelt as the Foldkit page spells it. */
	readonly operation: string
	readonly idleTtlMs: number
	/** What a cached answer must pass; the query's `success` Schema. */
	readonly schema: S
	readonly orgId: (args: Args) => string
	/** The request key's input, built as the Foldkit page builds it. */
	readonly input: (args: Args) => object
	readonly load: (args: Args) => Effect.Effect<S["Type"], E, R>
}

/** A warmed read for `defineNativePage`'s `preload`: the key it holds and the read itself. */
export interface NativePreload<R> {
	readonly key: RequestKey
	readonly run: Effect.Effect<void, never, R>
}

export interface CachedRead<Args, S extends Schema.Top, E, R> extends CachedReadSpec<Args, S, E, R> {
	readonly keyOf: (args: Args) => RequestKey
	/** One read through the cache; `refresh` reads again even when an answer is cached. */
	readonly read: (args: Args, refresh: boolean) => Effect.Effect<S["Type"], E, R | ReadCache>
	/**
	 * The fetcher for `Query.Service.toLayer`. A key's first fetch in a mount joins or reuses the
	 * cached answer; every later one (stale, invalidated, retried) refreshes it for every page.
	 */
	readonly fetcher: Effect.Effect<(args: Args) => Effect.Effect<S["Type"], E, R>, never, ReadCache>
	/** The same read, warmed on link intent; a failure is left for the page to show. */
	readonly preload: (args: Args) => NativePreload<R | ReadCache>
}

export const cachedRead = <Args, S extends Schema.Top, E, R>(
	spec: CachedReadSpec<Args, S, E, R>,
): CachedRead<Args, S, E, R> => {
	const keyOf = (args: Args) => requestKey(spec.orgId(args), spec.operation, spec.input(args))
	const readWith = (cache: ReadCache["Service"], args: Args, refresh: boolean) =>
		cache.read(
			{ key: keyOf(args), idleTtlMs: spec.idleTtlMs, schema: spec.schema, refresh },
			spec.load(args),
		)
	const read = (args: Args, refresh: boolean) =>
		Effect.flatMap(Effect.service(ReadCache), (cache) => readWith(cache, args, refresh))
	const fetcher = Effect.gen(function* () {
		const cache = yield* ReadCache
		const fetched = yield* Ref.make(HashSet.empty<RequestKey>())
		return (args: Args) =>
			Effect.flatMap(
				Ref.modify(fetched, (keys) => [
					HashSet.has(keys, keyOf(args)),
					HashSet.add(keys, keyOf(args)),
				]),
				(isRefetch) => readWith(cache, args, isRefetch),
			)
	})
	return {
		...spec,
		keyOf,
		read,
		fetcher,
		preload: (args) => ({ key: keyOf(args), run: Effect.ignore(read(args, false)) }),
	}
}
