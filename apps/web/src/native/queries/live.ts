// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Live data for native pages: a `Query.StreamService` whose entry follows an Electric collection.
 * Every watcher of an entry shares one open live query; each change replaces the entry's rows and
 * re-renders the instances that read it. The stream closes `idleTimeToLive` after the last watcher.
 */
import type { Context, GetResult, InitialQueryBuilder, QueryBuilder } from "@tanstack/db"
import { Effect, type Stream } from "effect"
import { type OrgCollectionSet, OrgCollections } from "../../data/collections/org-collections"
import { liveQueryStream } from "../../data/live-query"

/** A TanStack live query's rows: once when ready, then after every change. */
export const liveRows = <TContext extends Context>(
	query: (q: InitialQueryBuilder) => QueryBuilder<TContext>,
): Stream.Stream<ReadonlyArray<GetResult<TContext>>> => liveQueryStream(query, (rows) => rows)

/**
 * The stream function for `Query.StreamService.toLayer` over the org's collections. It follows
 * every `recreate` (Reconnect), like the Foldkit pages' `orgLive` Subscriptions.
 *
 * @public Used by page ports that read a live collection; none is ported yet.
 */
export const orgLiveQuery = <A>(build: (set: OrgCollectionSet) => Stream.Stream<A>) =>
	Effect.map(
		Effect.service(OrgCollections),
		(collections) =>
			({ orgId }: { readonly orgId: string }) =>
				collections.liveFor(orgId, build),
	)
