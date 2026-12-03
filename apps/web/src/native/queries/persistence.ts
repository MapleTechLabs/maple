// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Saved query answers across reloads: the few non-telemetry reads that opt in with `persist: true`
 * (presence, grants, sources, integration statuses, the SLO lists) restore from `localStorage` on
 * boot, stale, so the first frame draws them while they refetch. A deploy (new build id) or a day
 * drops them; sign-out stops the writes and clears them.
 */
import { QueryPersistence } from "@effect/ui"
import { trySync } from "@maple/ui/lib/try-sync"
import { Context, Effect, Layer, MutableRef } from "effect"
import { KeyValueStore } from "effect/persistence"

/** The keys' namespace in `localStorage`. */
export const QUERY_STORE_PREFIX = "maple.query"

/** `layerKvs` keys an entry `["<prefix>",<query>,<args>]` (JSON); every one starts with this. */
export const storedKeyPrefix = `["${QUERY_STORE_PREFIX}",`

/** A saved answer older than this is dropped on boot. */
const MAX_AGE = "1 day"

/** The build: a deploy may change a query's Schemas, so its answers are not restored. */
const BUILD_ID: string = import.meta.env.VITE_COMMIT_SHA ?? "dev"

/** Cleared on sign-out: the persistence layer's pending and later writes go nowhere for the tab. */
const isSaving = MutableRef.make(true)

/** `store` with its writes dropped once the session ended. */
export const gatedStore = (
	store: KeyValueStore.KeyValueStore,
	isOpen: () => boolean,
): KeyValueStore.KeyValueStore =>
	KeyValueStore.KeyValueStore.of({
		...store,
		set: (key, value) => (isOpen() ? store.set(key, value) : Effect.void),
	})

/** Persistence over a store: the layer the root mounts on, and the tests run over memory. */
export const queryPersistenceOver = (
	store: Layer.Layer<KeyValueStore.KeyValueStore>,
	isOpen: () => boolean = () => MutableRef.get(isSaving),
	version: string = BUILD_ID,
) =>
	QueryPersistence.layerKvs({ prefix: QUERY_STORE_PREFIX, maxAge: MAX_AGE, version }).pipe(
		Layer.provide(
			Layer.effect(
				KeyValueStore.KeyValueStore,
				Effect.map(Effect.service(KeyValueStore.KeyValueStore), (inner) => gatedStore(inner, isOpen)),
			).pipe(Layer.provide(store)),
		),
	)

/** `localStorage`, when the browser lets the page read it (private modes and previews may not). */
const localStorageOption = Effect.sync(() => trySync(() => window.localStorage))

/** The app's persistence on `localStorage`; without storage, nothing is saved or restored. */
export const queryPersistenceLayer: Layer.Layer<never> = Layer.unwrap(
	Effect.map(localStorageOption, (storage) =>
		storage._tag === "Some"
			? queryPersistenceOver(KeyValueStore.layerStorage(() => storage.value))
			: Layer.empty,
	),
)

/** Clears the saved answers under `store` and stops later writes for this tab. */
export const clearPersistedQueriesIn = (store: KeyValueStore.KeyValueStore) =>
	Effect.andThen(
		Effect.sync(() => MutableRef.set(isSaving, false)),
		Effect.ignore(store.clearPrefix(storedKeyPrefix)),
	)

/** Sign-out: the saved answers are the signed-in user's, so they leave with the session. */
export const clearPersistedQueries: Effect.Effect<void> = Effect.flatMap(localStorageOption, (storage) =>
	storage._tag === "Some"
		? Effect.scoped(
				Effect.flatMap(Layer.build(KeyValueStore.layerStorage(() => storage.value)), (context) =>
					clearPersistedQueriesIn(Context.get(context, KeyValueStore.KeyValueStore)),
				),
			)
		: Effect.sync(() => MutableRef.set(isSaving, false)),
)
