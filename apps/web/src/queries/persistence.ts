/**
 * Saved query answers across reloads: the few non-telemetry reads that opt in with `persist: true`
 * (presence, sources, integration statuses, the SLO lists) restore from `localStorage` on boot,
 * stale, so the first frame draws them while they refetch. A deploy (new build id) or a day drops
 * them; sign-out clears them and stops the writes of every tab opened before it.
 */
import { QueryPersistence } from "effect/ui"
import { trySync } from "@maple/ui/lib/try-sync"
import { DateTime, Clock, Context, Effect, Layer, MutableRef } from "effect"
import { KeyValueStore } from "effect/persistence"
import { clearRememberedBilling } from "../kit/billing/remembered-billing"
import { signOutOfClerk } from "../platform/clerk"

/** The keys' namespace in `localStorage`. */
const QUERY_STORE_PREFIX = "maple.query"

/** `layerKvs` keys an entry `["<prefix>",<query>,<args>]` (JSON); every one starts with this. */
export const storedKeyPrefix = `["${QUERY_STORE_PREFIX}",`

/** A saved answer older than this is dropped on boot. */
const MAX_AGE = "1 day"

/** The build: a deploy may change a query's Schemas, so its answers are not restored. */
const BUILD_ID: string = import.meta.env.VITE_COMMIT_SHA ?? "dev"

/** Cleared on sign-out: the persistence layer's pending and later writes go nowhere for the tab. */
const isSaving = MutableRef.make(true)

/** When a sign-out last ran, in any tab: a tab opened before it writes nothing more. */
const SIGNED_OUT_KEY = "maple.query.signedOutAt"

/** When this tab's app started; a sign-out after it closes this tab's writes too. */
const TAB_STARTED_AT = DateTime.nowUnsafe().epochMilliseconds

/** Whether the session is still open for a tab started at `startedAt`, by the shared sign-out marker. */
const isOpenIn = (store: KeyValueStore.KeyValueStore, isOpen: () => boolean, startedAt: number) =>
	Effect.map(
		store.get(SIGNED_OUT_KEY),
		(signedOutAt) => isOpen() && (signedOutAt === undefined || Number(signedOutAt) < startedAt),
	)

/**
 * `store` with its writes dropped once the session ended, here or in another tab. Storage has no
 * lock across tabs, so a write checks again after it: a sign-out that landed in between (marker
 * first, then the clear) is seen, and the write is taken back.
 */
const gatedStore = (
	store: KeyValueStore.KeyValueStore,
	isOpen: () => boolean,
	startedAt: number,
): KeyValueStore.KeyValueStore =>
	KeyValueStore.KeyValueStore.of({
		...store,
		set: (key, value) =>
			Effect.gen(function* () {
				if (!(yield* isOpenIn(store, isOpen, startedAt))) return
				yield* store.set(key, value)
				if (!(yield* isOpenIn(store, isOpen, startedAt))) yield* store.remove(key)
			}),
	})

/** Persistence over a store: the layer the root mounts on, and the tests run over memory. */
export const queryPersistenceOver = (
	store: Layer.Layer<KeyValueStore.KeyValueStore>,
	isOpen: () => boolean = () => MutableRef.get(isSaving),
	version: string = BUILD_ID,
	startedAt: number = TAB_STARTED_AT,
) => {
	const gated = Layer.effect(
		KeyValueStore.KeyValueStore,
		Effect.map(Effect.service(KeyValueStore.KeyValueStore), (inner) =>
			gatedStore(inner, isOpen, startedAt),
		),
	).pipe(Layer.provide(store))
	// The version carries the last sign-out: an answer an older session wrote, even one that slipped
	// past the clear, is under another version and never restored.
	return Layer.unwrap(
		Effect.map(
			// An unreadable marker restores nothing: no version an entry was saved under matches it.
			Effect.flatMap(Effect.service(KeyValueStore.KeyValueStore), (inner) =>
				Effect.orElseSucceed(inner.get(SIGNED_OUT_KEY), () => "unreadable"),
			),
			(signedOutAt) =>
				QueryPersistence.layerKvs({
					prefix: QUERY_STORE_PREFIX,
					maxAge: MAX_AGE,
					version: `${version}:${signedOutAt ?? "0"}`,
				}),
		),
	).pipe(Layer.provide(gated))
}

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

/** Clears the saved answers under `store`, stops this tab's writes and marks the sign-out for the others. */
export const clearPersistedQueriesIn = (store: KeyValueStore.KeyValueStore) =>
	Effect.gen(function* () {
		yield* Effect.sync(() => MutableRef.set(isSaving, false))
		const now = yield* Clock.currentTimeMillis
		yield* Effect.ignore(store.set(SIGNED_OUT_KEY, String(now)))
		yield* Effect.ignore(store.clearPrefix(storedKeyPrefix))
	})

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

/** Every sign-out goes through here: the saved answers are the user's, so they go before the session does. */
export const signOutClearingSaved: Effect.Effect<void> = clearPersistedQueries.pipe(
	Effect.andThen(clearRememberedBilling),
	Effect.andThen(signOutOfClerk),
)
