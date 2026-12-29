import { randomUUID } from "node:crypto"
import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb, MapleDbError } from "@maple/db/client"
import { StatusPageComponents, UptimeMonitors, type StatusPageRow } from "@maple/db/tables"
import { StatusPageNotFoundError, StatusPagePersistenceError } from "@maple/domain/http"
import { MAX_STATUS_PAGE_COMPONENTS } from "@maple/domain/http/v2"
import {
	StatusPageComponentId,
	type OrgId,
	type StatusPageComponentStatus,
	type StatusPageId,
	type UptimeMonitorId,
} from "@maple/primitives"
import { Array as Arr, Clock, Effect, Number as Num, Option } from "effect"
import type { makeDbExecute } from "@maple/backend-platform/db-execute"
import { keepComponentHistory } from "./component-history"
import { bumpPage } from "./outbox"
import {
	componentNotFound,
	invalid,
	toComponentRecord,
	tooManyComponents,
	validateName,
	validateText,
} from "./status-page-validation"

export interface CreateStatusPageComponentInput {
	readonly name: string
	readonly description?: string | null
	readonly groupName?: string | null
	readonly monitorId?: UptimeMonitorId | null
	readonly manualStatus?: StatusPageComponentStatus | null
	readonly showUptime?: boolean
}

export type UpdateStatusPageComponentInput = Partial<CreateStatusPageComponentInput>

export const selectComponents = (db: MapleDb, orgId: OrgId, pageId: StatusPageId) =>
	db.run(
		PG.from(StatusPageComponents)
			.select()
			.where(($) => [$.orgId.eq(orgId), $.pageId.eq(pageId)])
			.orderBy(["position", "asc"], ["createdAt", "asc"], ["id", "asc"]),
	)

const findComponent = (db: MapleDb, orgId: OrgId, componentId: StatusPageComponentId) =>
	db
		.run(
			PG.from(StatusPageComponents)
				.select()
				.where(($) => [$.orgId.eq(orgId), $.id.eq(componentId)])
				.limit(1),
		)
		.pipe(
			Effect.flatMap((rows) =>
				rows[0] === undefined ? Effect.fail(componentNotFound(componentId)) : Effect.succeed(rows[0]),
			),
		)

const ensureMonitorInOrg = Effect.fnUntraced(function* (
	db: MapleDb,
	orgId: OrgId,
	monitorId: UptimeMonitorId,
) {
	const rows = yield* db.run(
		PG.from(UptimeMonitors)
			.select("id")
			.where(($) => [$.orgId.eq(orgId), $.id.eq(monitorId)])
			.limit(1),
	)
	if (rows.length === 0) return yield* invalid(`Unknown uptime monitor ${monitorId}`)
})

export interface ComponentManagementDeps {
	readonly dbExecute: ReturnType<typeof makeDbExecute<StatusPagePersistenceError>>
	readonly findPage: (
		db: MapleDb,
		orgId: OrgId,
		pageId: StatusPageId,
		options?: { readonly lock: boolean },
	) => Effect.Effect<StatusPageRow, StatusPageNotFoundError | MapleDbError>
	readonly lockPage: (
		db: MapleDb,
		orgId: OrgId,
		pageId: StatusPageId,
	) => Effect.Effect<StatusPageRow, StatusPageNotFoundError | MapleDbError>
}

export const makeComponentManagement = ({ dbExecute, findPage, lockPage }: ComponentManagementDeps) => {
	const listComponents = Effect.fn("StatusPagesService.listComponents")(function* (
		orgId: OrgId,
		pageId: StatusPageId,
	) {
		yield* Effect.annotateCurrentSpan({ orgId, "maple.status_page.id": pageId })
		const rows = yield* dbExecute((db) =>
			findPage(db, orgId, pageId).pipe(Effect.andThen(selectComponents(db, orgId, pageId))),
		)
		return Arr.map(rows, toComponentRecord)
	})

	const createComponent = Effect.fn("StatusPagesService.createComponent")(function* (
		orgId: OrgId,
		pageId: StatusPageId,
		input: CreateStatusPageComponentInput,
	) {
		yield* Effect.annotateCurrentSpan({ orgId, "maple.status_page.id": pageId })
		const name = yield* validateName(input.name, "Name")
		const description = yield* validateText(input.description ?? null, "Description")
		const groupName = yield* validateText(input.groupName ?? null, "Group name")
		const monitorId = input.monitorId ?? null
		const now = yield* Clock.currentTimeMillis
		const id = StatusPageComponentId.make(randomUUID())
		const row = yield* dbExecute((db) =>
			db.transaction(
				Effect.gen(function* () {
					yield* lockPage(db, orgId, pageId)
					if (monitorId !== null) yield* ensureMonitorInOrg(db, orgId, monitorId)
					const existing = yield* selectComponents(db, orgId, pageId)
					if (existing.length >= MAX_STATUS_PAGE_COMPONENTS) return yield* tooManyComponents()
					const inserted = yield* db.run(
						PG.insertInto(StatusPageComponents)
							.values({
								id,
								orgId,
								pageId,
								name,
								description,
								groupName,
								// After the highest, not at the count: deletes leave gaps, so the count can be taken.
								position: Arr.reduce(existing, 0, (top, row) =>
									Num.ReducerMax.combine(top, Num.increment(row.position)),
								),
								monitorId,
								manualStatus: input.manualStatus ?? null,
								showUptime: input.showUptime ?? true,
								createdAt: now,
								updatedAt: now,
							})
							.returning(),
					)
					yield* bumpPage(db, orgId, pageId)
					return inserted
				}),
			),
		)
		const created = row[0]
		if (created === undefined)
			return yield* new StatusPagePersistenceError({
				message: "Created component not returned",
			})
		return toComponentRecord(created)
	})

	const updateComponent = Effect.fn("StatusPagesService.updateComponent")(function* (
		orgId: OrgId,
		componentId: StatusPageComponentId,
		patch: UpdateStatusPageComponentInput,
	) {
		yield* Effect.annotateCurrentSpan({ orgId, "maple.status_page.component_id": componentId })
		const name = patch.name !== undefined ? yield* validateName(patch.name, "Name") : undefined
		const description =
			patch.description !== undefined
				? yield* validateText(patch.description, "Description")
				: undefined
		const groupName =
			patch.groupName !== undefined ? yield* validateText(patch.groupName, "Group name") : undefined
		const monitorId = patch.monitorId
		const now = yield* Clock.currentTimeMillis
		const rows = yield* dbExecute((db) =>
			db.transaction(
				Effect.gen(function* () {
					const { pageId } = yield* findComponent(db, orgId, componentId)
					yield* lockPage(db, orgId, pageId)
					// Read again under the lock: a concurrent edit may have changed the monitor.
					const current = yield* findComponent(db, orgId, componentId)
					if (monitorId !== undefined && monitorId !== null)
						yield* ensureMonitorInOrg(db, orgId, monitorId)
					if (monitorId !== undefined && monitorId !== current.monitorId)
						yield* keepComponentHistory(db, orgId, { componentId }, now)
					const updated = yield* db.run(
						PG.update(StatusPageComponents)
							.set({
								...Option.match(Option.fromUndefinedOr(name), {
									onNone: () => undefined,
									onSome: (name) => ({ name }),
								}),
								...Option.match(Option.fromUndefinedOr(description), {
									onNone: () => undefined,
									onSome: (description) => ({ description }),
								}),
								...Option.match(Option.fromUndefinedOr(groupName), {
									onNone: () => undefined,
									onSome: (groupName) => ({ groupName }),
								}),
								...Option.match(Option.fromUndefinedOr(monitorId), {
									onNone: () => undefined,
									onSome: (monitorId) => ({ monitorId }),
								}),
								...Option.match(Option.fromUndefinedOr(patch.manualStatus), {
									onNone: () => undefined,
									onSome: (manualStatus) => ({ manualStatus }),
								}),
								...Option.match(Option.fromUndefinedOr(patch.showUptime), {
									onNone: () => undefined,
									onSome: (showUptime) => ({ showUptime }),
								}),
								updatedAt: now,
							})
							.where(($) => [$.orgId.eq(orgId), $.id.eq(componentId)])
							.returning(),
					)
					yield* bumpPage(db, orgId, current.pageId)
					return updated
				}),
			),
		)
		const row = rows[0]
		if (row === undefined) return yield* componentNotFound(componentId)
		return toComponentRecord(row)
	})

	const removeComponent = Effect.fn("StatusPagesService.removeComponent")(function* (
		orgId: OrgId,
		componentId: StatusPageComponentId,
	) {
		yield* Effect.annotateCurrentSpan({ orgId, "maple.status_page.component_id": componentId })
		yield* dbExecute((db) =>
			db.transaction(
				Effect.gen(function* () {
					const current = yield* findComponent(db, orgId, componentId)
					yield* lockPage(db, orgId, current.pageId)
					yield* db.run(
						PG.deleteFrom(StatusPageComponents).where(($) => [
							$.orgId.eq(orgId),
							$.id.eq(componentId),
						]),
					)
					yield* bumpPage(db, orgId, current.pageId)
				}),
			),
		)
		return componentId
	})

	const reorderComponents = Effect.fn("StatusPagesService.reorderComponents")(function* (
		orgId: OrgId,
		pageId: StatusPageId,
		componentIds: ReadonlyArray<StatusPageComponentId>,
	) {
		yield* Effect.annotateCurrentSpan({ orgId, "maple.status_page.id": pageId })
		const now = yield* Clock.currentTimeMillis
		const rows = yield* dbExecute((db) =>
			db.transaction(
				Effect.gen(function* () {
					yield* lockPage(db, orgId, pageId)
					const existing = yield* selectComponents(db, orgId, pageId)
					const requested = new Set(componentIds)
					const sameSet =
						requested.size === componentIds.length &&
						requested.size === existing.length &&
						Arr.every(existing, (row) => requested.has(row.id))
					if (!sameSet)
						return yield* invalid(
							"componentIds must list every component of the page exactly once",
						)
					yield* Effect.forEach(
						componentIds,
						(componentId, position) =>
							db.run(
								PG.update(StatusPageComponents)
									.set({ position, updatedAt: now })
									.where(($) => [
										$.orgId.eq(orgId),
										$.pageId.eq(pageId),
										$.id.eq(componentId),
									]),
							),
						{ discard: true },
					)
					yield* bumpPage(db, orgId, pageId)
					return yield* selectComponents(db, orgId, pageId)
				}),
			),
		)
		return Arr.map(rows, toComponentRecord)
	})

	return {
		listComponents,
		createComponent,
		updateComponent,
		removeComponent,
		reorderComponents,
	}
}
