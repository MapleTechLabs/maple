import { randomUUID } from "node:crypto"
import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb } from "@maple/db/client"
import {
	StatusPageComponents,
	StatusPageIncidentComponents,
	StatusPageIncidents,
	StatusPageIncidentUpdates,
	StatusPages,
} from "@maple/db/tables"
import {
	type OrgId,
	type StatusPageComponentId,
	type StatusPageId,
	StatusPageIncidentId,
	type StatusPageIncidentImpact,
	type StatusPageIncidentKind,
	type StatusPageIncidentStatus,
	StatusPageIncidentUpdateId,
} from "@maple/primitives"
import {
	incidentTransitionIssue,
	StatusPageKeys,
	statusFitsKind,
	type StatusPageOverlayEntry,
	isResolvedStatus as isResolved,
} from "@maple/domain/status-page"
import {
	Number as Num,
	Clock,
	Context,
	Effect,
	Layer,
	Option,
	Order,
	Schema,
	Array as Arr,
	String as Str,
} from "effect"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { makeDbExecute, makePersistenceErrorMapper } from "@maple/backend/platform/db-execute"
import { repairMissingAutoIncidents, repairOrphanedAutoIncidents } from "./auto-incidents"
import { advanceMaintenance } from "./maintenance"
import { bumpPage } from "./outbox"
import { StatusPagePublishDbError } from "./publish-errors"
import { parseOverlayKey, StatusPageStore, type StatusPageStoreError } from "./StatusPageStore"

// Imports break-glass entries (one KV key each, posted to the status Worker while Maple was
// down) into Postgres. Each update keeps `overlay_entry_id`, unique, so an import is idempotent;
// a key is deleted only once a published snapshot carries its update.

/** KV list calls one run makes at most (1000 keys each). */
const RECONCILE_LIST_PAGES = 10
const RECONCILE_CONCURRENCY = 4
const ENTRY_READ_CONCURRENCY = 8
const OVERLAY_INCIDENT_PREFIX = "bg-"

export interface StatusPageReconcileResult {
	/** Entries imported by this run. */
	readonly imported: number
	/** Entry keys deleted because a published snapshot carries them. */
	readonly cleared: number
}

export interface StatusPageReconcileAllResult {
	readonly pages: number
	readonly imported: number
	readonly cleared: number
	readonly failed: number
}

export type StatusPageReconcileError = StatusPagePublishDbError | StatusPageStoreError

export interface StatusPageReconcilerApi {
	readonly reconcile: (
		pageId: StatusPageId,
	) => Effect.Effect<StatusPageReconcileResult, StatusPageReconcileError>
	/** Reconciles every page with break-glass entries in KV; a failing page is logged and skipped. */
	readonly reconcileAll: Effect.Effect<StatusPageReconcileAllResult, StatusPageReconcileError>
	/** Resolves auto incidents whose alert incident is resolved or gone; returns how many. */
	readonly repairAutoIncidents: Effect.Effect<number, StatusPagePublishDbError>
	/** Starts and completes maintenance whose window began or ended; returns how many moved. */
	readonly advanceMaintenance: Effect.Effect<number, StatusPagePublishDbError>
}

/** A concurrent import inserted the entry's update first; rolls this attempt back. */
class StatusPageOverlayImportRaced extends Schema.TaggedError<StatusPageOverlayImportRaced>()(
	"@maple/backend/status-pages/StatusPageOverlayImportRaced",
	{ message: Schema.String, entryId: Schema.String },
) {}

/** The target's status changed between the import's read and its write; the import retries. */
class StatusPageImportStatusRaced extends Schema.TaggedError<StatusPageImportStatusRaced>()(
	"@maple/backend/status-pages/StatusPageImportStatusRaced",
	{ message: Schema.String, entryId: Schema.String },
) {}
const STATUS_RACE_RETRIES = 2

const decodeIncidentId = Schema.decodeUnknownOption(StatusPageIncidentId)

export interface PageScope {
	readonly orgId: OrgId
	readonly pageId: StatusPageId
	readonly componentIds: ReadonlyArray<StatusPageComponentId>
}

interface TargetIncident {
	readonly id: StatusPageIncidentId
	readonly kind: StatusPageIncidentKind
	readonly status: StatusPageIncidentStatus
	readonly impact: StatusPageIncidentImpact
	readonly resolvedAt: number | null
	readonly scheduledStart: number | null
	readonly scheduledEnd: number | null
	readonly updatedAt: number
}

const targetColumns = PG.from(StatusPageIncidents).select(($) => ({
	id: $.id,
	kind: $.kind,
	status: $.status,
	impact: $.impact,
	resolvedAt: $.resolvedAt,
	scheduledStart: $.scheduledStart,
	scheduledEnd: $.scheduledEnd,
	updatedAt: $.updatedAt,
}))

/** The real incident an entry targets, if it still exists on this page. */
const findTarget = (db: MapleDb, scope: PageScope, entry: StatusPageOverlayEntry) =>
	Effect.gen(function* () {
		if (entry.incidentId === null) return Option.none<TargetIncident>()
		const byId = (id: StatusPageIncidentId) =>
			db
				.run(
					targetColumns
						.where(($) => [$.orgId.eq(scope.orgId), $.pageId.eq(scope.pageId), $.id.eq(id)])
						.limit(1),
				)
				.pipe(Effect.map((rows) => Option.fromNullishOr(rows[0])))
		if (Str.startsWith(OVERLAY_INCIDENT_PREFIX)(entry.incidentId)) {
			// `bg-<entry>`: the incident that entry opened (or updated) holds its update.
			const openingEntryId = Str.slice(OVERLAY_INCIDENT_PREFIX.length)(entry.incidentId)
			const [opening] = yield* db.run(
				PG.from(StatusPageIncidentUpdates)
					.select(($) => ({ incidentId: $.incidentId }))
					.where(($) => [$.orgId.eq(scope.orgId), $.overlayEntryId.eq(openingEntryId)])
					.limit(1),
			)
			return opening === undefined ? Option.none<TargetIncident>() : yield* byId(opening.incidentId)
		}
		const id = decodeIncidentId(entry.incidentId)
		return Option.isNone(id) ? Option.none<TargetIncident>() : yield* byId(id.value)
	})

const linkComponents = (
	db: MapleDb,
	scope: PageScope,
	incidentId: StatusPageIncidentId,
	requested: ReadonlyArray<string>,
) => {
	const componentIds = Arr.filter(scope.componentIds, (id) => requested.includes(id))
	if (componentIds.length === 0) return Effect.void
	return db.run(
		PG.insertInto(StatusPageIncidentComponents)
			.values(Arr.map(componentIds, (componentId) => ({ incidentId, componentId, orgId: scope.orgId })))
			.onConflictDoNothing(),
	)
}

/** Writes the incident change for an entry; returns the incident and the status its update records. */
const applyToIncident = (db: MapleDb, scope: PageScope, entry: StatusPageOverlayEntry) =>
	Effect.gen(function* () {
		const target = yield* findTarget(db, scope, entry)
		if (Option.isSome(target)) {
			const existing = target.value
			const now = yield* Clock.currentTimeMillis
			const allowedAt = (at: number) =>
				entry.status !== null &&
				incidentTransitionIssue(existing.kind, existing.status, entry.status, {
					scheduledStart: existing.scheduledStart,
					scheduledEnd: existing.scheduledEnd,
					now: at,
				}) === null
			// Judged when posted, so a late import keeps a valid start; a change that only held
			// then reaches the row only if nothing touched it since. A refused one still posts its words.
			const allowedWhenPosted = allowedAt(Num.ReducerMin.combine(entry.at, now))
			const status =
				entry.status !== null &&
				(allowedAt(now) || (allowedWhenPosted && existing.updatedAt <= entry.at))
					? entry.status
					: existing.status
			const recordedStatus = entry.status !== null && allowedWhenPosted ? entry.status : status
			const written = yield* db.run(
				PG.update(StatusPageIncidents)
					.set({
						status,
						impact: entry.impact ?? existing.impact,
						resolvedAt: isResolved(status) ? (existing.resolvedAt ?? entry.at) : null,
						// Never moves back: an older entry must not make a newer change look stale.
						updatedAt: Num.ReducerMax.combine(existing.updatedAt, entry.at),
						...(entry.title === null ? undefined : { title: entry.title }),
					})
					// Compare-and-set on what was read: any concurrent post or sweep retries this.
					.where(($) => [
						$.orgId.eq(scope.orgId),
						$.id.eq(existing.id),
						$.status.eq(existing.status),
						$.updatedAt.eq(existing.updatedAt),
					])
					.returning("id"),
			)
			if (written.length === 0)
				return yield* new StatusPageImportStatusRaced({
					message: `Incident ${existing.id} changed while importing entry ${entry.id}`,
					entryId: entry.id,
				})
			return { incidentId: existing.id, status: recordedStatus }
		}
		// No target (or it is gone): open an incident rather than lose the customer's words.
		const id = StatusPageIncidentId.make(randomUUID())
		const status =
			entry.status !== null && statusFitsKind("incident", entry.status) ? entry.status : "investigating"
		yield* db.run(
			PG.insertInto(StatusPageIncidents).values({
				id,
				orgId: scope.orgId,
				pageId: scope.pageId,
				kind: "incident",
				title: entry.title ?? "Service disruption",
				impact: entry.impact ?? "major",
				status,
				published: true,
				alertIncidentId: null,
				scheduledStart: null,
				scheduledEnd: null,
				startedAt: entry.at,
				resolvedAt: isResolved(status) ? entry.at : null,
				createdBy: null,
				createdAt: entry.at,
				updatedAt: entry.at,
			}),
		)
		return { incidentId: id, status }
	})

/**
 * Imports one entry in one transaction. The update insert is the claim: when a concurrent
 * import already holds `overlay_entry_id`, the transaction rolls back, incident writes included.
 */
export const importEntry = (db: MapleDb, scope: PageScope, entry: StatusPageOverlayEntry) =>
	db
		.transaction(
			Effect.gen(function* () {
				const { incidentId, status } = yield* applyToIncident(db, scope, entry)
				yield* linkComponents(db, scope, incidentId, entry.componentIds)
				const claimed = yield* db.run(
					PG.insertInto(StatusPageIncidentUpdates)
						.values({
							id: StatusPageIncidentUpdateId.make(randomUUID()),
							orgId: scope.orgId,
							incidentId,
							status,
							body: entry.body,
							source: "break_glass",
							createdBy: null,
							overlayEntryId: entry.id,
							createdAt: entry.at,
						})
						.onConflictDoNothing()
						.returning("id"),
				)
				if (claimed.length === 0) {
					return yield* new StatusPageOverlayImportRaced({
						message: `Break-glass entry ${entry.id} was imported concurrently`,
						entryId: entry.id,
					})
				}
				yield* bumpPage(db, scope.orgId, scope.pageId)
			}),
		)
		.pipe(
			Effect.retry({
				times: STATUS_RACE_RETRIES,
				while: (error) => error._tag === "@maple/backend/status-pages/StatusPageImportStatusRaced",
			}),
			Effect.as(true),
			// Still racing after the retries: the key stays in KV and the next run imports it.
			Effect.catchTags({
				"@maple/backend/status-pages/StatusPageOverlayImportRaced": () => Effect.succeed(false),
				// Not a duplicate import: the incident kept changing, so say so before the next run tries again.
				"@maple/backend/status-pages/StatusPageImportStatusRaced": (error) =>
					Effect.annotateCurrentSpan({
						"maple.status_page.import_status_raced": error.entryId,
					}).pipe(
						Effect.andThen(
							Effect.logWarning("Status page overlay import lost every status race").pipe(
								Effect.annotateLogs({
									"maple.status_page.id": scope.pageId,
									"maple.status_page.entry_id": error.entryId,
									"maple.status_page.race_retries": STATUS_RACE_RETRIES,
								}),
							),
						),
						Effect.as(false),
					),
			}),
		)

const toDbError = makePersistenceErrorMapper(StatusPagePublishDbError, "Status page overlay import failed")

export class StatusPageReconciler extends Context.Service<StatusPageReconciler, StatusPageReconcilerApi>()(
	"@maple/backend/services/status-pages/StatusPageReconciler",
	{
		make: Effect.gen(function* () {
			const database = yield* Database
			const store = yield* StatusPageStore
			const dbExecute = makeDbExecute(database, "StatusPageReconciler", toDbError)

			/** Imports the page's entries and clears the keys a published snapshot already carries. */
			const reconcileEntries = Effect.fn("StatusPageReconciler.reconcilePage")(function* (
				pageId: StatusPageId,
				entryIds: ReadonlyArray<string>,
			) {
				yield* Effect.annotateCurrentSpan({
					"maple.status_page.id": pageId,
					"maple.status_page.entry_count": entryIds.length,
				})
				const read = yield* Effect.forEach(
					entryIds,
					(entryId) => store.readOverlayEntry(StatusPageKeys.overlayEntry(pageId, entryId)),
					{ concurrency: ENTRY_READ_CONCURRENCY },
				)
				// A key names its entry; one that disagrees is not trusted.
				const entries = Arr.sort(
					Arr.flatMap(read, (entry) =>
						Option.isSome(entry) && entryIds.includes(entry.value.id) ? [entry.value] : [],
					),
					Order.mapInput(Order.Number, (entry: StatusPageOverlayEntry) => entry.at),
				)
				if (entries.length === 0) return { imported: 0, cleared: 0 }
				const page = yield* dbExecute((db) =>
					Effect.gen(function* () {
						const [row] = yield* db.run(
							PG.from(StatusPages)
								.select(($) => ({
									orgId: $.orgId,
									revision: $.revision,
									publishedRevision: $.publishedRevision,
									publishedAt: $.publishedAt,
								}))
								.where(($) => [$.id.eq(pageId)])
								.limit(1),
						)
						if (row === undefined) return null
						const components = yield* db.run(
							PG.from(StatusPageComponents)
								.select(($) => ({ id: $.id }))
								.where(($) => [$.orgId.eq(row.orgId), $.pageId.eq(pageId)]),
						)
						const existing = yield* db.run(
							PG.from(StatusPageIncidentUpdates)
								.select(($) => ({ overlayEntryId: $.overlayEntryId, createdAt: $.createdAt }))
								.where(($) => [
									$.orgId.eq(row.orgId),
									// OR of equalities: the unique index serves it on a nullable column.
									PG.or(...Arr.map(entries, (entry) => $.overlayEntryId.eq(entry.id))),
								]),
						)
						return { ...row, componentIds: Arr.map(components, (c) => c.id), existing }
					}),
				)
				// A deleted page's keys go with its edge cleanup.
				if (page === null) return { imported: 0, cleared: 0 }
				const scope: PageScope = { orgId: page.orgId, pageId, componentIds: page.componentIds }
				const imported = new Set(
					Arr.flatMap(page.existing, (row) =>
						row.overlayEntryId === null ? [] : [row.overlayEntryId],
					),
				)
				// In order: a later entry can target the incident an earlier one opened.
				const outcomes = yield* Effect.forEach(
					Arr.filter(entries, (entry) => !imported.has(entry.id)),
					(entry) => dbExecute((db) => importEntry(db, scope, entry)),
				)
				// Published at or past the revision read before this run's imports, and after the update.
				const { publishedAt } = page
				const carried =
					page.publishedRevision >= page.revision && publishedAt !== null
						? Arr.flatMap(page.existing, (row) =>
								row.overlayEntryId !== null && publishedAt > row.createdAt
									? [row.overlayEntryId]
									: [],
							)
						: []
				yield* Effect.forEach(carried, (entryId) => store.deleteOverlayEntry(pageId, entryId), {
					concurrency: ENTRY_READ_CONCURRENCY,
					discard: true,
				})
				const result = { imported: Arr.filter(outcomes, (ok) => ok).length, cleared: carried.length }
				yield* Effect.annotateCurrentSpan({
					"maple.status_page.imported_count": result.imported,
					"maple.status_page.cleared_count": result.cleared,
				})
				return result
			})

			/** Entry ids per page among the listed keys. */
			const groupByPage = (keys: ReadonlyArray<string>) =>
				Arr.reduce<string, ReadonlyMap<StatusPageId, ReadonlyArray<string>>>(
					keys,
					new Map(),
					(groups, key) => {
						const parsed = parseOverlayKey(key)
						if (Option.isNone(parsed)) return groups
						const { pageId, entryId } = parsed.value
						return new Map([...groups, [pageId, [...(groups.get(pageId) ?? []), entryId]]])
					},
				)

			const reconcile = Effect.fn("StatusPageReconciler.reconcile")(function* (pageId: StatusPageId) {
				const listing = yield* store.listKeys(
					StatusPageKeys.overlayPage(pageId),
					RECONCILE_LIST_PAGES,
				)
				const entryIds = groupByPage(listing.keys).get(pageId) ?? []
				if (entryIds.length === 0) return { imported: 0, cleared: 0 }
				return yield* reconcileEntries(pageId, entryIds)
			})

			const reconcileAll = Effect.gen(function* () {
				// Whether or not the page still has a token: entries posted before a revoke still count.
				const listing = yield* store.listKeys(StatusPageKeys.overlayAll, RECONCILE_LIST_PAGES)
				const pages = [...groupByPage(listing.keys)]
				const outcomes = yield* Effect.forEach(
					pages,
					([pageId, entryIds]) =>
						reconcileEntries(pageId, entryIds).pipe(
							Effect.asSome,
							Effect.catch((error) =>
								Effect.logWarning("Status page overlay import failed").pipe(
									Effect.annotateLogs({
										"maple.status_page.id": pageId,
										"error.type": error._tag,
										"error.message": error.message,
									}),
									Effect.as(Option.none<StatusPageReconcileResult>()),
								),
							),
						),
					{ concurrency: RECONCILE_CONCURRENCY },
				)
				const done = Arr.flatMap(outcomes, (outcome) =>
					Option.isSome(outcome) ? [outcome.value] : [],
				)
				const result: StatusPageReconcileAllResult = {
					pages: pages.length,
					imported: Arr.reduce(done, 0, (sum, r) => Num.sum(sum, r.imported)),
					cleared: Arr.reduce(done, 0, (sum, r) => Num.sum(sum, r.cleared)),
					failed: Num.subtract(outcomes.length, done.length),
				}
				yield* Effect.annotateCurrentSpan({
					"maple.status_page.page_count": result.pages,
					"maple.status_page.imported_count": result.imported,
					"maple.status_page.cleared_count": result.cleared,
					"maple.status_page.failed_count": result.failed,
					"maple.status_page.listing_complete": listing.complete,
				})
				return result
			}).pipe(Effect.withSpan("StatusPageReconciler.reconcileAll"))

			const repairAutoIncidents = Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis
				// Opens what the open hook missed, then resolves what the resolve hook missed.
				const opened = yield* dbExecute((db) => repairMissingAutoIncidents(db, nowMs))
				const resolved = yield* dbExecute((db) => repairOrphanedAutoIncidents(db, nowMs))
				const repaired = Num.sum(opened, resolved)
				yield* Effect.annotateCurrentSpan({ "maple.status_page.repaired_count": repaired })
				return repaired
			}).pipe(Effect.withSpan("StatusPageReconciler.repairAutoIncidents"))

			const advance = Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis
				const advanced = yield* dbExecute((db) => advanceMaintenance(db, nowMs))
				yield* Effect.annotateCurrentSpan({ "maple.status_page.maintenance_advanced": advanced })
				return advanced
			}).pipe(Effect.withSpan("StatusPageReconciler.advanceMaintenance"))

			return { reconcile, reconcileAll, repairAutoIncidents, advanceMaintenance: advance }
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make)
}
