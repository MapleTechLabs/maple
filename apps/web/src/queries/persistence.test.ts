// The saved query answers: the opted-in non-telemetry reads come back after a reload, telemetry and
// people reads are never written, and sign-out clears what was saved and stops further writes.
import { Query } from "effect/ui"
import { Array as Arr, Effect, Layer, Option, Order, Schema, String as Str } from "effect"
import { KeyValueStore } from "effect/persistence"

import { describe, expect, it } from "vitest"
import { PRESENT } from "../pages/overview/fixture-data"
import { ListSlos } from "./alerts-core"
import { ListSloRows } from "./alerts-hub"
import { ListOrgMembers } from "./oncall"
import { GetLogVolume, GetOverviewSeries, ReadOverviewPresence } from "./overview"
import { clearPersistedQueriesIn, queryPersistenceOver, storedKeyPrefix } from "./persistence"
import { ReadSessionGrants } from "./session-grants"
import { ListSources } from "./sources"
import { ReadSignalPresence } from "./users"

const ORG = { orgId: "org_persist" }
const WINDOW = {
	...ORG,
	startTime: "2026-12-01 10:00:00",
	endTime: "2026-12-01 11:00:00",
	environments: undefined,
}

/** Every query on a fake fetcher, the persisted ones and the never-persisted ones. */
const fetchers = Layer.mergeAll(
	ReadSessionGrants.toLayer(() => Effect.succeed(["dashboards:edit" as const])),
	ReadOverviewPresence.toLayer(() => Effect.succeed(PRESENT)),
	ReadSignalPresence.toLayer(() => Effect.succeed(PRESENT)),
	ListSources.toLayer(() => Effect.succeed([])),
	ListSloRows.toLayer(() => Effect.succeed([])),
	ListSlos.toLayer(() => Effect.succeed([])),
	GetOverviewSeries.toLayer(() => Effect.succeed([])),
	GetLogVolume.toLayer(() => Effect.succeed([])),
	ListOrgMembers.toLayer(() => Effect.succeed([])),
)

const readAll = Effect.all([
	ReadSessionGrants.get(ORG),
	ReadOverviewPresence.get(ORG),
	ReadSignalPresence.get(ORG),
	ListSources.get(ORG),
	ListSloRows.get(ORG),
	ListSlos.get(ORG),
	GetOverviewSeries.get(WINDOW),
	GetLogVolume.get({ ...WINDOW, namespaces: undefined }),
	ListOrgMembers.get(ORG),
])

/** One app session over `store`: its own cache, the persistence layer restoring on build. */
const session = <A, E, R>(
	store: KeyValueStore.KeyValueStore,
	isOpen: () => boolean,
	body: Effect.Effect<A, E, R>,
	startedAt = 0,
) =>
	Effect.scoped(
		Effect.provide(
			body,
			Layer.merge(fetchers, Query.layer()).pipe(
				Layer.provide(
					queryPersistenceOver(
						Layer.succeed(KeyValueStore.KeyValueStore, store),
						isOpen,
						"test",
						startedAt,
					),
				),
			),
		),
	)

/** `layerKvs` keys an entry `["maple.query",<query name>,<args key>]`. */
const decodeKey = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String, Schema.String])),
)

/** The query names the store holds an entry for. */
const savedNames = (store: KeyValueStore.KeyValueStore) =>
	Effect.map(store.keys, (keys) =>
		Arr.sort(
			Arr.dedupe(
				Arr.flatMap(Arr.filter(keys, Str.startsWith(storedKeyPrefix)), (key) =>
					Option.toArray(Option.map(decodeKey(key), ([, name]) => name)),
				),
			),
			Order.String,
		),
	)

const run = <A, E>(body: (store: KeyValueStore.KeyValueStore) => Effect.Effect<A, E>) =>
	Effect.runPromise(
		Effect.provide(
			Effect.flatMap(Effect.service(KeyValueStore.KeyValueStore), body),
			KeyValueStore.layerMemory,
		),
	)

describe("saved query answers", () => {
	it("writes only the opted-in reads: no telemetry, no members, no grants", () =>
		run((store) =>
			Effect.gen(function* () {
				yield* session(store, () => true, readAll)
				expect(yield* savedNames(store)).toEqual([
					"maple/ListSloRows",
					"maple/ListSlos",
					"maple/ListSources",
					"maple/ReadOverviewPresence",
					"maple/ReadSignalPresence",
				])
			}),
		))

	it("a sign-out landing between another tab's check and its write still leaves nothing saved", () =>
		run((store) =>
			Effect.gen(function* () {
				// The marker's first read is the boot's (its version); the second is the write's check. That
				// check sees the old marker, then the sign-out runs before the write lands.
				let markerReads = 0
				const racing = KeyValueStore.KeyValueStore.of({
					...store,
					get: (key) =>
						Effect.tap(store.get(key), () => {
							if (key !== "maple.query.signedOutAt") return Effect.void
							markerReads += 1
							return markerReads === 2 ? clearPersistedQueriesIn(store) : Effect.void
						}),
				})
				yield* session(racing, () => true, ReadOverviewPresence.get(ORG), 0)
				expect(markerReads).toBeGreaterThanOrEqual(3)
				expect(yield* savedNames(store)).toEqual([])
			}),
		))
})
