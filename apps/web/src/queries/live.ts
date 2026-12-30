/**
 * Live data for native pages: a `Query.StreamService` whose entry follows an Electric collection.
 * Every watcher of an entry shares one open live query; each change replaces the entry's rows and
 * re-renders the instances that read it. The stream closes `idleTimeToLive` after the last watcher.
 */
import type { Context, GetResult, InitialQueryBuilder, QueryBuilder } from "@tanstack/db"
import { Effect, Schema, Stream } from "effect"
import { type OrgCollectionSet, OrgCollections } from "../data/collections/org-collections"
import { liveQueryStream } from "../data/live-query"
import { collectionLoadFailed } from "../kit/collection-load"

/** A TanStack live query's rows: once when ready, then after every change. */
export const liveRows = <TContext extends Context>(
	query: (q: InitialQueryBuilder) => QueryBuilder<TContext>,
): Stream.Stream<ReadonlyArray<GetResult<TContext>>> => liveQueryStream(query, (rows) => rows)

/** Live rows, or `Unavailable` when the sync failed or stalled before it delivered any. */
export const liveRowsSchema = <S extends Schema.Top>(row: S) =>
	Schema.Union([
		Schema.TaggedStruct("Rows", { rows: Schema.Array(row) }),
		Schema.TaggedStruct("Unavailable", {}),
	])

export type LiveRows<A> =
	| Readonly<{ _tag: "Rows"; rows: ReadonlyArray<A> }>
	| Readonly<{ _tag: "Unavailable" }>

/** The answers, or `givesUp`'s end state while there is none yet; the first answer wins from then on. */
export const untilAnswered = <A>(answers: Stream.Stream<A>, givesUp: Stream.Stream<A>): Stream.Stream<A> =>
	Stream.merge(
		Stream.map(answers, (item) => ({ item, isAnswer: true })),
		Stream.map(givesUp, (item) => ({ item, isAnswer: false })),
	).pipe(
		Stream.mapAccum(
			() => false,
			(hasAnswered, { item, isAnswer }): readonly [boolean, ReadonlyArray<A>] => [
				hasAnswered || isAnswer,
				isAnswer || !hasAnswered ? [item] : [],
			],
		),
	)

/**
 * The rows, with an end state for a sync that failed (`collection:sync-failed`) or stalled past
 * `loadTimeoutMs`: `Unavailable` until the first rows, which win from then on.
 */
export const watchedRows = <A>(
	collectionId: string,
	loadTimeoutMs: number,
	rows: Stream.Stream<ReadonlyArray<A>>,
): Stream.Stream<LiveRows<A>> =>
	untilAnswered(
		Stream.map(rows, (value): LiveRows<A> => ({ _tag: "Rows", rows: value })),
		collectionLoadFailed(collectionId, (): LiveRows<A> => ({ _tag: "Unavailable" }), loadTimeoutMs),
	)

export const LiveArgs = { orgId: Schema.String, loadTimeoutMs: Schema.Number }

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
