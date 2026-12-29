import { type DashboardDocument, IsoDateTimeString } from "@maple/domain/http"
import { displayError, isUnexpectedError } from "@maple/web-data/lib/error-messages"
import { Number as Num, DateTime, Effect, Option, Schema, Semaphore, String as Str } from "effect"
import { OrgCollections } from "../../../../data/collections/org-collections"
import { rowToDocument } from "../../../../data/collections/dashboards"
import type { DashboardRow } from "@maple/web-data/collections/dashboards"
import type { Collection } from "@tanstack/db"

// Writes go through the collection's optimistic update, so live queries show them at once.

/** The fallback when no failure in the chain carries a message. */
export const PERSISTENCE_UNAVAILABLE = "Dashboard persistence is temporarily unavailable"

/** A document's fields as a plain object: what an updater spreads and returns. */
export type DocumentFields = { readonly [K in keyof DashboardDocument]: DashboardDocument[K] }

/** The dashboard is not in the collection, or its payload does not decode. */
export class DashboardUnreadableError extends Schema.TaggedError<DashboardUnreadableError>()(
	"@maple/web/dashboards/DashboardUnreadableError",
	{ message: Schema.String, rawId: Schema.String },
) {}

/** The save was refused because someone else's change landed first. */
export class DashboardConflictError extends Schema.TaggedError<DashboardConflictError>()(
	"@maple/web/dashboards/DashboardConflictError",
	{ message: Schema.String, rawId: Schema.String },
) {}

/** A rejected write, with the cause the collection or API reported. */
export class DashboardWriteError extends Schema.TaggedError<DashboardWriteError>()(
	"@maple/web/dashboards/DashboardWriteError",
	{ message: Schema.String, cause: Schema.Defect() },
) {}

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))

const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))

const messageField = (value: unknown): Option.Option<string> =>
	typeof value === "object" && value !== null && "message" in value && typeof value.message === "string"
		? Option.some(value.message).pipe(Option.filter((message) => Str.trim(message).length > 0))
		: Option.none()

/** The wrapped failure an error carries, if any. */
const causeOf = (value: unknown): Option.Option<object> =>
	typeof value === "object" && value !== null && "cause" in value && typeof value.cause === "object"
		? Option.fromNullishOr(value.cause)
		: Option.none()

/** The most specific message down the `cause` chain when `displayError` had no contract body. */
const fallbackMessageOf = (error: unknown, depth = 0): string => {
	if (depth > 5) return PERSISTENCE_UNAVAILABLE
	const nested = Option.map(causeOf(error), (inner) => fallbackMessageOf(inner, Num.increment(depth)))
	return Option.getOrElse(
		Option.orElse(
			Option.filter(nested, (message) => message !== PERSISTENCE_UNAVAILABLE),
			() => messageField(error),
		),
		() => PERSISTENCE_UNAVAILABLE,
	)
}

/** The displayable failure message: v2 envelopes and transport errors via `displayError`, else the `cause` chain. */
export const errorMessageOf = (error: unknown): string => {
	const displayed = displayError(error)
	return isUnexpectedError(displayed) ? fallbackMessageOf(error) : displayed.message
}

/** The org's dashboards collection. */
export const dashboardsOf = (orgId: string) =>
	Effect.gen(function* () {
		const collections = yield* OrgCollections
		const set = yield* collections.forOrg(orgId)
		return set.dashboards
	})

/** What the write path needs of the org's dashboards collection; a local-only one in tests. */
export type DashboardsWriter = Pick<Collection<DashboardRow>, "get" | "update" | "subscribeChanges">

const readFrom = (collection: DashboardsWriter, id: string) =>
	Effect.fromOption(
		Option.flatMap(Option.fromNullishOr(collection.get(id)), rowToDocument),
		() =>
			new DashboardUnreadableError({
				message: "This dashboard hasn't finished loading. Try again in a moment",
				rawId: id,
			}),
	)

/** The decoded document the collection holds (optimistic state included). */
export const readDocument = (orgId: string, id: string) =>
	Effect.flatMap(dashboardsOf(orgId), (collection) => readFrom(collection, id))

/** The write reached the server, only this tab's sync-back timed out. */
const isTxidAwaitTimeout = (error: unknown, depth = 0): boolean => {
	if (depth > 5 || typeof error !== "object" || error === null) return false
	if ("name" in error && error.name === "TimeoutWaitingForTxIdError") return true
	if (Option.exists(messageField(error), (message) => Str.includes("Timeout waiting for txId")(message)))
		return true
	return Option.exists(causeOf(error), (inner) => isTxidAwaitTimeout(inner, Num.increment(depth)))
}

/** How a write settled: synced back, or saved while this tab's live sync did not catch up. */
export const WriteSync = Schema.Literals(["Synced", "Behind"])

export type WriteSync = typeof WriteSync.Type

/**
 * The toast for a txid timeout: the edit reached the server, but the optimistic copy rolled back.
 */
export const behindToastContent = {
	type: "warning",
	title: "Saved, but this tab is behind",
	description:
		"The change reached the server; this tab's live sync didn't catch up, so it isn't shown yet.",
	timeoutMs: 10000,
	rootAction: { label: "Reconnect", action: { _tag: "ReconnectOrgCollections" } },
} as const

/** A transaction's settlement as an Effect; a rejection keeps its cause for the message. */
export const settled = <A>(promise: () => Promise<A>): Effect.Effect<WriteSync, DashboardWriteError> =>
	Effect.tryPromise({
		try: promise,
		catch: (cause) => new DashboardWriteError({ message: errorMessageOf(cause), cause }),
	}).pipe(
		Effect.as<WriteSync>("Synced"),
		Effect.catchIf(
			(error) => isTxidAwaitTimeout(error.cause),
			() => Effect.succeed<WriteSync>("Behind"),
		),
	)

/** The API's 409: the PATCH was based on a version someone else's save has replaced. */
/** The v2 client fails with the decoded public envelope, not the error class: match its stable code. */
const isConflictEnvelope = Schema.is(
	Schema.Struct({ error: Schema.Struct({ code: Schema.Literal("dashboard_concurrent_update") }) }),
)

const isVersionConflict = (error: unknown, depth = 0): boolean => {
	if (depth > 5 || typeof error !== "object" || error === null) return false
	if (isConflictEnvelope(error)) return true
	if ("_tag" in error && error._tag === "@maple/http/errors/DashboardConcurrencyError") return true
	return Option.exists(causeOf(error), (inner) => isVersionConflict(inner, Num.increment(depth)))
}

/** How long a conflicted save waits for the newer version to sync before giving up. */
const CONFLICT_SYNC_WAIT = "3 seconds"

const isConflict = Schema.is(DashboardConflictError)

const conflictError = (id: string) =>
	new DashboardConflictError({
		message:
			"This dashboard changed before your edit was saved, in another tab or by someone else. Your change was not saved; try again.",
		rawId: id,
	})

/** Resolves once the synced row's version differs from `from`. */
const awaitVersionChange = (collection: DashboardsWriter, id: string, from: number | undefined) =>
	Effect.callback<void>((resume) => {
		const changed = () => collection.get(id)?.version !== from
		if (changed()) return resume(Effect.void)
		const subscription = collection.subscribeChanges(() => {
			if (!changed()) return
			subscription.unsubscribe()
			resume(Effect.void)
		})
		return Effect.sync(() => subscription.unsubscribe())
	})

/** An edit of the current document; it answers a `DashboardConflictError` to refuse one it no longer fits. */
export type DocumentUpdater = (
	document: DashboardDocument,
	nowIso: IsoDateTimeString,
) => DocumentFields | DashboardConflictError

/** One optimistic write of `updater` over the document as the collection holds it now. */
const writeOnce = (collection: DashboardsWriter, id: string, updater: DocumentUpdater) =>
	Effect.gen(function* () {
		const current = yield* readFrom(collection, id)
		const now = yield* DateTime.now
		const nowIso = IsoDateTimeString.make(DateTime.formatIso(now))
		const updated = updater(current, nowIso)
		if (isConflict(updated)) return yield* updated
		if (updated === current) return "Synced" satisfies WriteSync
		const plain = yield* encodeJson(updated).pipe(
			Effect.flatMap(decodeJson),
			Effect.mapError(
				(cause) => new DashboardWriteError({ message: "Dashboard is not JSON-serializable", cause }),
			),
		)
		const transaction = collection.update(id, (draft) => {
			draft.payload_json = plain
			draft.name = updated.name
			draft.updated_at = updated.updatedAt
		})
		return yield* settled(() => transaction.when("settled"))
	})

/**
 * Applies `updater` to the current document (JSON round-tripped first, so no present-`undefined` key
 * reaches the PATCH encode). A 409 waits for the other save to sync, then re-applies `updater` once;
 * a second conflict, or no sync in time, is a `DashboardConflictError`.
 */
export const mutateDocumentIn = (collection: DashboardsWriter, id: string, updater: DocumentUpdater) =>
	Effect.flatMap(laneOf(id), (lane) =>
		lane.withPermit(Effect.suspend(() => writeWithRetry(collection, id, updater))),
	)

/**
 * One save at a time per board in this tab: each waits for the previous to settle, so its
 * expected version is the synced one and a tab never conflicts with its own saves.
 */
const writeLanes = new Map<string, Semaphore.Semaphore>()

const laneOf = (id: string) =>
	Effect.sync(() => {
		const lane = writeLanes.get(id) ?? Semaphore.makeUnsafe(1)
		writeLanes.set(id, lane)
		return lane
	})

const writeWithRetry = (collection: DashboardsWriter, id: string, updater: DocumentUpdater) => {
	const baseVersion = collection.get(id)?.version
	const conflicted = (error: unknown) =>
		Schema.is(DashboardWriteError)(error) && isVersionConflict(error.cause)
	return writeOnce(collection, id, updater).pipe(
		Effect.catchIf(conflicted, () =>
			awaitVersionChange(collection, id, baseVersion).pipe(
				Effect.timeoutOrElse({
					duration: CONFLICT_SYNC_WAIT,
					orElse: () => Effect.fail(conflictError(id)),
				}),
				Effect.andThen(writeOnce(collection, id, updater)),
				Effect.catchIf(conflicted, () => Effect.fail(conflictError(id))),
			),
		),
	)
}

/** `mutateDocumentIn` over the org's dashboards collection. */
export const mutateDashboard = (orgId: string, id: string, updater: DocumentUpdater) =>
	Effect.flatMap(dashboardsOf(orgId), (collection) => mutateDocumentIn(collection, id, updater))

/** The collection's optimistic delete. */
export const deleteDashboard = (orgId: string, id: string) =>
	Effect.gen(function* () {
		const collection = yield* dashboardsOf(orgId)
		if (collection.get(id) === undefined) return "Synced" satisfies WriteSync
		const transaction = collection.delete(id)
		return yield* settled(() => transaction.when("settled"))
	})

/** Waits for a create's txid on the shape stream; reports `"Behind"` instead of silently ignoring failures. */
export const awaitTxid = (
	orgId: string,
	txid: string | undefined,
): Effect.Effect<WriteSync, never, OrgCollections> =>
	txid === undefined
		? Effect.succeed<WriteSync>("Synced")
		: Effect.flatMap(dashboardsOf(orgId), (collection) =>
				Effect.tryPromise({
					try: () => collection.utils.awaitTxId(Number(txid)),
					catch: (cause) =>
						new DashboardWriteError({ message: "Dashboard sync was not confirmed", cause }),
				}).pipe(
					Effect.as<WriteSync>("Synced"),
					Effect.catch((error) =>
						Effect.logWarning("Dashboard create sync-back did not confirm").pipe(
							Effect.annotateLogs({ orgId, txid, error: errorMessageOf(error) }),
							Effect.as<WriteSync>("Behind"),
						),
					),
				),
			)
