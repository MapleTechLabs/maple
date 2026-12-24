import { randomUUID } from "node:crypto"
import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb, MapleDbError } from "@maple/db/client"
import {
	AlertIncidents,
	StatusPageComponents,
	StatusPageIncidentComponents,
	StatusPageIncidentUpdates,
	StatusPageIncidents,
	type StatusPageIncidentRow,
	type StatusPageRow,
} from "@maple/db/tables"
import {
	StatusPageNotFoundError,
	StatusPagePersistenceError,
	type StatusPageIncidentRecord,
} from "@maple/domain/http"
import {
	StatusPageIncidentId,
	StatusPageIncidentUpdateId,
	type AlertIncidentId,
	type OrgId,
	type StatusPageComponentId,
	type StatusPageId,
	type StatusPageIncidentImpact,
	type StatusPageIncidentKind,
	type StatusPageIncidentStatus,
	type StatusPageUpdateSource,
	type UserId,
} from "@maple/primitives"
import { incidentTransitionIssue, isResolvedStatus as isClosedStatus } from "@maple/domain/status-page"
import { Array as Arr, Clock, Effect, Number as Num, Option, Schema } from "effect"
import type { makeDbExecute } from "@maple/backend-platform/db-execute"
import { bumpPage } from "./outbox"
import {
	incidentNotFound,
	invalid,
	openMaintenanceStatus,
	toUpdateRecord,
	validateAutoComplete,
	validateName,
	validateResolvedAt,
	validateStartedAt,
	validateStatusForKind,
	validateUpdateBody,
	validateWindow,
	validateWindowEdit,
} from "./status-page-validation"

export interface ListStatusPageIncidentsOptions {
	/** Resolved incidents and completed maintenance too; open ones only by default. */
	readonly includeResolved?: boolean
}

/** One page of an org's incidents, filtered and ordered in SQL (newest first). */
export interface ListOrgStatusPageIncidentsOptions {
	/** One page, or null for every page of the org. */
	readonly pageId: StatusPageId | null
	readonly state: "open" | "closed" | "all"
	readonly limit: number
	readonly offset: number
}

/** Whether the alert behind an incident still fires. The sweep closes an incident whose alert does not. */
const isAlertOpen = (db: MapleDb, orgId: OrgId, id: AlertIncidentId) =>
	db
		.run(
			PG.from(AlertIncidents)
				.select("id")
				.where(($) => [$.orgId.eq(orgId), $.id.eq(id), $.status.neq("resolved")])
				.limit(1),
		)
		.pipe(Effect.map(Arr.isReadonlyArrayNonEmpty))

export interface CreateStatusPageIncidentInput {
	readonly kind: StatusPageIncidentKind
	readonly title: string
	readonly impact: StatusPageIncidentImpact
	readonly status: StatusPageIncidentStatus
	readonly body: string
	readonly componentIds: ReadonlyArray<StatusPageComponentId>
	readonly published?: boolean
	readonly scheduledStart?: number | null
	readonly scheduledEnd?: number | null
	/** Maintenance only: complete it when its window ends; defaults to true. */
	readonly autoComplete?: boolean
	/** Incident only: when it began, if before now; defaults to now. */
	readonly startedAt?: number
	readonly source: StatusPageUpdateSource
	readonly createdBy?: UserId | null
}

export interface PostStatusPageIncidentUpdateInput {
	readonly status: StatusPageIncidentStatus
	readonly body: string
	readonly impact?: StatusPageIncidentImpact
	readonly componentIds?: ReadonlyArray<StatusPageComponentId>
	readonly source: StatusPageUpdateSource
	readonly createdBy?: UserId | null
	/** Publishes a draft in the same write, so the update and its visibility never split. */
	readonly publish?: boolean
	/** With a closing status: when it ended; defaults to now. */
	readonly resolvedAt?: number
}

export interface UpdateStatusPageIncidentInput {
	readonly title?: string
	readonly impact?: StatusPageIncidentImpact
	readonly published?: boolean
	readonly scheduledStart?: number | null
	readonly scheduledEnd?: number | null
	/** Maintenance only. */
	readonly autoComplete?: boolean
	/** Incident only. */
	readonly startedAt?: number
	/** A closed incident or maintenance only. */
	readonly resolvedAt?: number
	readonly componentIds?: ReadonlyArray<StatusPageComponentId>
}

/** The incident's status changed between this write's read and its update; the write retries. */
class StatusPageIncidentStatusRaced extends Schema.TaggedError<StatusPageIncidentStatusRaced>()(
	"@maple/backend/status-pages/StatusPageIncidentStatusRaced",
	{ message: Schema.String, incidentId: StatusPageIncidentId },
) {}

const STATUS_RACE_RETRIES = 2

/** Newest incidents a list returns: with history included, a long-lived page stays bounded. */
const INCIDENT_LIST_LIMIT = 200

/** Incidents with their component links and updates (newest first), in two org-scoped reads. */
const loadIncidents = Effect.fnUntraced(function* (
	db: MapleDb,
	orgId: OrgId,
	rows: ReadonlyArray<StatusPageIncidentRow>,
) {
	const [first, ...rest] = Arr.map(rows, (row) => row.id)
	if (first === undefined) return []
	const links = yield* db.run(
		PG.from(StatusPageIncidentComponents)
			.select()
			.where(($) => [$.orgId.eq(orgId), $.incidentId.in_(first, ...rest)]),
	)
	const updates = yield* db.run(
		PG.from(StatusPageIncidentUpdates)
			.select()
			.where(($) => [$.orgId.eq(orgId), $.incidentId.in_(first, ...rest)])
			.orderBy(["createdAt", "desc"], ["id", "desc"]),
	)
	return Arr.map(rows, (row): StatusPageIncidentRecord => ({
		id: row.id,
		pageId: row.pageId,
		kind: row.kind,
		title: row.title,
		impact: row.impact,
		status: row.status,
		published: row.published,
		scheduledStart: row.scheduledStart,
		scheduledEnd: row.scheduledEnd,
		autoComplete: row.autoComplete,
		startedAt: row.startedAt,
		resolvedAt: row.resolvedAt,
		componentIds: Arr.map(
			Arr.filter(links, (link) => link.incidentId === row.id),
			(link) => link.componentId,
		),
		updates: Arr.map(
			Arr.filter(updates, (update) => update.incidentId === row.id),
			toUpdateRecord,
		),
		createdBy: row.createdBy,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
	}))
})

const findIncident = (db: MapleDb, orgId: OrgId, incidentId: StatusPageIncidentId) =>
	db
		.run(
			PG.from(StatusPageIncidents)
				.select()
				.where(($) => [$.orgId.eq(orgId), $.id.eq(incidentId)])
				.limit(1),
		)
		.pipe(
			Effect.flatMap((rows) =>
				rows[0] === undefined ? Effect.fail(incidentNotFound(incidentId)) : Effect.succeed(rows[0]),
			),
		)

/** Every id must name a component of this page. */
const ensureComponentsOnPage = Effect.fnUntraced(function* (
	db: MapleDb,
	orgId: OrgId,
	pageId: StatusPageId,
	componentIds: ReadonlyArray<StatusPageComponentId>,
) {
	const [first, ...rest] = componentIds
	if (first === undefined) return
	const found = yield* db.run(
		PG.from(StatusPageComponents)
			.select("id")
			.where(($) => [$.orgId.eq(orgId), $.pageId.eq(pageId), $.id.in_(first, ...rest)]),
	)
	const known = new Set(Arr.map(found, (row) => row.id))
	const missing = Arr.findFirst(componentIds, (id) => !known.has(id))
	if (Option.isSome(missing)) return yield* invalid(`Component ${missing.value} is not on this page`)
})

const replaceIncidentComponents = Effect.fnUntraced(function* (
	db: MapleDb,
	orgId: OrgId,
	incidentId: StatusPageIncidentId,
	componentIds: ReadonlyArray<StatusPageComponentId>,
) {
	yield* db.run(
		PG.deleteFrom(StatusPageIncidentComponents).where(($) => [
			$.orgId.eq(orgId),
			$.incidentId.eq(incidentId),
		]),
	)
	if (componentIds.length === 0) return
	yield* db.run(
		PG.insertInto(StatusPageIncidentComponents).values(
			Arr.map(componentIds, (componentId) => ({ incidentId, componentId, orgId })),
		),
	)
})

export interface IncidentManagementDeps {
	readonly dbExecute: ReturnType<typeof makeDbExecute<StatusPagePersistenceError>>
	readonly findPage: (
		db: MapleDb,
		orgId: OrgId,
		pageId: StatusPageId,
		options?: { readonly lock: boolean },
	) => Effect.Effect<StatusPageRow, StatusPageNotFoundError | MapleDbError>
}

export const makeIncidentManagement = ({ dbExecute, findPage }: IncidentManagementDeps) => {
	const requireIncident = (orgId: OrgId, incidentId: StatusPageIncidentId) =>
		dbExecute((db) =>
			findIncident(db, orgId, incidentId).pipe(
				Effect.flatMap((row) => loadIncidents(db, orgId, [row])),
			),
		).pipe(
			Effect.flatMap((records) =>
				records[0] === undefined
					? Effect.fail(incidentNotFound(incidentId))
					: Effect.succeed(records[0]),
			),
		)

	const listIncidents = Effect.fn("StatusPagesService.listIncidents")(function* (
		orgId: OrgId,
		pageId: StatusPageId,
		options?: ListStatusPageIncidentsOptions,
	) {
		yield* Effect.annotateCurrentSpan({ orgId, "maple.status_page.id": pageId })
		const includeResolved = options?.includeResolved === true
		return yield* dbExecute((db) =>
			Effect.gen(function* () {
				yield* findPage(db, orgId, pageId)
				const rows = yield* db.run(
					PG.from(StatusPageIncidents)
						.select()
						.where(($) => [
							$.orgId.eq(orgId),
							$.pageId.eq(pageId),
							includeResolved ? undefined : $.resolvedAt.isNull(),
						])
						.orderBy(["startedAt", "desc"], ["id", "desc"])
						.limit(INCIDENT_LIST_LIMIT),
				)
				return yield* loadIncidents(db, orgId, rows)
			}),
		)
	})

	const listOrgIncidents = Effect.fn("StatusPagesService.listOrgIncidents")(function* (
		orgId: OrgId,
		options: ListOrgStatusPageIncidentsOptions,
	) {
		yield* Effect.annotateCurrentSpan({ orgId })
		const pageId = options.pageId
		return yield* dbExecute((db) =>
			Effect.gen(function* () {
				if (pageId !== null) yield* findPage(db, orgId, pageId)
				const rows = yield* db.run(
					PG.from(StatusPageIncidents)
						.select()
						.where(($) => [
							$.orgId.eq(orgId),
							pageId === null ? undefined : $.pageId.eq(pageId),
							options.state === "open"
								? $.resolvedAt.isNull()
								: options.state === "closed"
									? $.resolvedAt.isNotNull()
									: undefined,
						])
						.orderBy(["startedAt", "desc"], ["id", "desc"])
						.limit(options.limit)
						.offset(options.offset),
				)
				return yield* loadIncidents(db, orgId, rows)
			}),
		)
	})

	const getIncident = Effect.fn("StatusPagesService.getIncident")(function* (
		orgId: OrgId,
		incidentId: StatusPageIncidentId,
	) {
		yield* Effect.annotateCurrentSpan({ orgId, "maple.status_page.incident_id": incidentId })
		return yield* requireIncident(orgId, incidentId)
	})

	const createIncident = Effect.fn("StatusPagesService.createIncident")(function* (
		orgId: OrgId,
		pageId: StatusPageId,
		input: CreateStatusPageIncidentInput,
	) {
		yield* Effect.annotateCurrentSpan({
			orgId,
			"maple.status_page.id": pageId,
			"maple.status_page.incident_kind": input.kind,
		})
		const title = yield* validateName(input.title, "Title")
		const body = yield* validateUpdateBody(input.body)
		const scheduledStart = input.scheduledStart ?? null
		const scheduledEnd = input.scheduledEnd ?? null
		yield* validateStatusForKind(input.kind, input.status)
		yield* validateWindow(input.kind, scheduledStart, scheduledEnd)
		// `true` is every incident's default, so only turning it off is maintenance-only.
		if (input.autoComplete === false) yield* validateAutoComplete(input.kind)
		const componentIds = [...new Set(input.componentIds)]
		const now = yield* Clock.currentTimeMillis
		if (input.startedAt !== undefined) yield* validateStartedAt(input.kind, input.startedAt, now)
		const status = yield* openMaintenanceStatus(
			input.kind,
			input.status,
			scheduledStart,
			scheduledEnd,
			now,
		)
		// Finished maintenance recorded later ended with its window, not when it was written down.
		const endedAt = scheduledEnd === null ? now : Num.ReducerMin.combine(scheduledEnd, now)
		const id = StatusPageIncidentId.make(randomUUID())
		const createdBy = input.createdBy ?? null
		yield* dbExecute((db) =>
			db.transaction(
				Effect.gen(function* () {
					yield* findPage(db, orgId, pageId)
					yield* ensureComponentsOnPage(db, orgId, pageId, componentIds)
					yield* db.run(
						PG.insertInto(StatusPageIncidents).values({
							id,
							orgId,
							pageId,
							kind: input.kind,
							title,
							impact: input.impact,
							status,
							published: input.published ?? true,
							alertIncidentId: null,
							scheduledStart,
							scheduledEnd,
							autoComplete: input.autoComplete ?? true,
							startedAt: input.startedAt ?? scheduledStart ?? now,
							resolvedAt: isClosedStatus(status) ? endedAt : null,
							createdBy,
							createdAt: now,
							updatedAt: now,
						}),
					)
					yield* db.run(
						PG.insertInto(StatusPageIncidentUpdates).values({
							id: StatusPageIncidentUpdateId.make(randomUUID()),
							orgId,
							incidentId: id,
							status,
							body,
							source: input.source,
							createdBy,
							overlayEntryId: null,
							createdAt: now,
						}),
					)
					yield* replaceIncidentComponents(db, orgId, id, componentIds)
					yield* bumpPage(db, orgId, pageId)
				}),
			),
		)
		return yield* requireIncident(orgId, id).pipe(
			Effect.catchTag("@maple/http/errors/StatusPageIncidentNotFoundError", () =>
				Effect.fail(new StatusPagePersistenceError({ message: "Created incident not found" })),
			),
		)
	})

	const postUpdate = Effect.fn("StatusPagesService.postUpdate")(function* (
		orgId: OrgId,
		incidentId: StatusPageIncidentId,
		input: PostStatusPageIncidentUpdateInput,
	) {
		yield* Effect.annotateCurrentSpan({ orgId, "maple.status_page.incident_id": incidentId })
		const body = yield* validateUpdateBody(input.body)
		const componentIds = Option.fromUndefinedOr(input.componentIds).pipe(
			Option.map((ids) => [...new Set(ids)]),
			Option.getOrUndefined,
		)
		yield* dbExecute((db) =>
			db.transaction(
				Effect.gen(function* () {
					const current = yield* findIncident(db, orgId, incidentId)
					// Read per attempt: a retry after a concurrent sweep judges against the time now.
					const now = yield* Clock.currentTimeMillis
					const issue = incidentTransitionIssue(current.kind, current.status, input.status, {
						scheduledStart: current.scheduledStart,
						scheduledEnd: current.scheduledEnd,
						now,
					})
					if (issue !== null) return yield* invalid(issue)
					if (componentIds !== undefined)
						yield* ensureComponentsOnPage(db, orgId, current.pageId, componentIds)
					const closed = isClosedStatus(input.status)
					if (input.resolvedAt !== undefined) {
						if (!closed) return yield* invalid("Only a closing update sets when it ended")
						yield* validateResolvedAt(input.resolvedAt, current.startedAt, now)
					}
					const unlink =
						!closed && isClosedStatus(current.status) && current.alertIncidentId !== null
							? !(yield* isAlertOpen(db, orgId, current.alertIncidentId))
							: false
					// Work begun ahead of its window: the page counts from now, not from a moment to come.
					const startedEarly =
						input.status === "in_progress" &&
						current.status === "scheduled" &&
						current.startedAt > now
					const written = yield* db.run(
						PG.update(StatusPageIncidents)
							.set({
								status: input.status,
								...(unlink ? { alertIncidentId: null } : undefined),
								...(startedEarly ? { startedAt: now } : undefined),
								...Option.match(Option.fromUndefinedOr(input.impact), {
									onNone: () => undefined,
									onSome: (impact) => ({ impact }),
								}),
								...(input.publish === true ? { published: true } : undefined),
								resolvedAt: closed ? (input.resolvedAt ?? current.resolvedAt ?? now) : null,
								updatedAt: now,
							})
							// Compare-and-set on the status read: a concurrent sweep or import retries this.
							.where(($) => [
								$.orgId.eq(orgId),
								$.id.eq(incidentId),
								$.status.eq(current.status),
							])
							.returning("id"),
					)
					if (written.length === 0)
						return yield* new StatusPageIncidentStatusRaced({
							message: "Incident status changed concurrently",
							incidentId,
						})
					yield* db.run(
						PG.insertInto(StatusPageIncidentUpdates).values({
							id: StatusPageIncidentUpdateId.make(randomUUID()),
							orgId,
							incidentId,
							status: input.status,
							body,
							source: input.source,
							createdBy: input.createdBy ?? null,
							overlayEntryId: null,
							createdAt: now,
						}),
					)
					if (componentIds !== undefined)
						yield* replaceIncidentComponents(db, orgId, incidentId, componentIds)
					yield* bumpPage(db, orgId, current.pageId)
				}),
			),
		).pipe(
			Effect.retry({
				times: STATUS_RACE_RETRIES,
				while: (error) => error._tag === "@maple/backend/status-pages/StatusPageIncidentStatusRaced",
			}),
			Effect.catchTag("@maple/backend/status-pages/StatusPageIncidentStatusRaced", () =>
				Effect.fail(
					invalid("The incident changed while this update was saved; reload and try again"),
				),
			),
		)
		return yield* requireIncident(orgId, incidentId)
	})

	const updateIncident = Effect.fn("StatusPagesService.updateIncident")(function* (
		orgId: OrgId,
		incidentId: StatusPageIncidentId,
		patch: UpdateStatusPageIncidentInput,
	) {
		yield* Effect.annotateCurrentSpan({ orgId, "maple.status_page.incident_id": incidentId })
		const title = patch.title !== undefined ? yield* validateName(patch.title, "Title") : undefined
		const componentIds = Option.fromUndefinedOr(patch.componentIds).pipe(
			Option.map((ids) => [...new Set(ids)]),
			Option.getOrUndefined,
		)
		const now = yield* Clock.currentTimeMillis
		yield* dbExecute((db) =>
			db.transaction(
				Effect.gen(function* () {
					const current = yield* findIncident(db, orgId, incidentId)
					const scheduledStart =
						patch.scheduledStart === undefined ? current.scheduledStart : patch.scheduledStart
					const scheduledEnd =
						patch.scheduledEnd === undefined ? current.scheduledEnd : patch.scheduledEnd
					const windowChanged =
						scheduledStart !== current.scheduledStart || scheduledEnd !== current.scheduledEnd
					if (windowChanged) {
						yield* validateWindow(current.kind, scheduledStart, scheduledEnd)
						if (scheduledStart !== null && scheduledEnd !== null)
							yield* validateWindowEdit(current, scheduledStart, scheduledEnd, now)
					}
					// An unchanged value (an incident read and written back) is no change.
					if (patch.autoComplete !== undefined && patch.autoComplete !== current.autoComplete)
						yield* validateAutoComplete(current.kind)
					const startedAt = patch.startedAt ?? current.startedAt
					if (patch.startedAt !== undefined)
						yield* validateStartedAt(current.kind, patch.startedAt, now)
					if (patch.resolvedAt !== undefined && current.resolvedAt === null)
						return yield* invalid("Only a closed incident has an end time")
					const resolvedAt = patch.resolvedAt ?? current.resolvedAt
					if (
						resolvedAt !== null &&
						(patch.startedAt !== undefined || patch.resolvedAt !== undefined)
					)
						yield* validateResolvedAt(resolvedAt, startedAt, now)
					if (componentIds !== undefined)
						yield* ensureComponentsOnPage(db, orgId, current.pageId, componentIds)
					yield* db.run(
						PG.update(StatusPageIncidents)
							.set({
								...Option.match(Option.fromUndefinedOr(title), {
									onNone: () => undefined,
									onSome: (title) => ({ title }),
								}),
								...Option.match(Option.fromUndefinedOr(patch.impact), {
									onNone: () => undefined,
									onSome: (impact) => ({ impact }),
								}),
								...Option.match(Option.fromUndefinedOr(patch.published), {
									onNone: () => undefined,
									onSome: (published) => ({ published }),
								}),
								...(windowChanged ? { scheduledStart, scheduledEnd } : undefined),
								// Work begun ahead of its window keeps its start when only the end moves.
								...(current.kind === "maintenance" &&
								scheduledStart !== null &&
								scheduledStart !== current.scheduledStart
									? { startedAt: scheduledStart }
									: undefined),
								...Option.match(Option.fromUndefinedOr(patch.autoComplete), {
									onNone: () => undefined,
									onSome: (autoComplete) => ({ autoComplete }),
								}),
								...(patch.startedAt === undefined ? undefined : { startedAt }),
								...(patch.resolvedAt === undefined ? undefined : { resolvedAt }),
								updatedAt: now,
							})
							.where(($) => [$.orgId.eq(orgId), $.id.eq(incidentId)]),
					)
					if (componentIds !== undefined)
						yield* replaceIncidentComponents(db, orgId, incidentId, componentIds)
					yield* bumpPage(db, orgId, current.pageId)
				}),
			),
		)
		return yield* requireIncident(orgId, incidentId)
	})

	const removeIncident = Effect.fn("StatusPagesService.removeIncident")(function* (
		orgId: OrgId,
		incidentId: StatusPageIncidentId,
	) {
		yield* Effect.annotateCurrentSpan({ orgId, "maple.status_page.incident_id": incidentId })
		yield* dbExecute((db) =>
			db.transaction(
				Effect.gen(function* () {
					const current = yield* findIncident(db, orgId, incidentId)
					yield* db.run(
						PG.deleteFrom(StatusPageIncidents).where(($) => [
							$.orgId.eq(orgId),
							$.id.eq(incidentId),
						]),
					)
					yield* bumpPage(db, orgId, current.pageId)
				}),
			),
		)
		return incidentId
	})

	return {
		listIncidents,
		listOrgIncidents,
		getIncident,
		createIncident,
		postUpdate,
		updateIncident,
		removeIncident,
	}
}
