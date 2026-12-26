import { randomUUID } from "node:crypto"
import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb, MapleDbError } from "@maple/db/client"
import {
	MigrationActivity,
	MigrationAgents,
	MigrationDays,
	MigrationFiles,
	MigrationItems,
	MigrationProblems,
	Migrations,
	type MigrationRow,
} from "@maple/db/tables"
import { isoTimestamp } from "@maple/domain/http/v2"
import type {
	OffsetPage,
	V2Migration,
	V2MigrationDay,
	V2MigrationItem,
	V2MigrationSummary,
	V2MigrationUpdateParams,
} from "@maple/domain/http/v2"
import {
	DEFAULT_MIGRATION_HISTORY_DAYS,
	MigrationConflictError,
	MigrationInvalidError,
	MigrationNotFoundError,
	MigrationUnavailableError,
	type MigrationCheckState,
	type MigrationFileSignal,
	type MigrationItemKind,
	type MigrationItemState,
	type MigrationScope,
} from "@maple/domain/migration/model"
import type {
	MigrationItemReport,
	MigrationProblemReport,
	MigrationPullRequestReport,
	MigrationServiceReport,
} from "@maple/domain/migration/reports"
import { type AlertRuleId, type ApiKeyId, MigrationId, type OrgId, type UserId } from "@maple/primitives"
import { Array as Arr, Clock, Context, Effect, Layer, Option, Order, Schema, String as Str } from "effect"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { runAfterResponse } from "@maple/backend-platform/after-response"
import { PollersClusterWake } from "@maple/backend-platform/cluster-wake"
import { makeDbExecute } from "@maple/backend-platform/db-execute"
import { Env } from "@maple/backend-platform/Env"
import { RetentionService } from "@maple/backend-core/retention/RetentionService"
import { writeActivity } from "./migration-activity"
import { seeAgent, seeAgentReading } from "./migration-agent"
import { applyMigrationChange, setImport } from "./migration-changes"
import {
	findAlertsToTurnOn,
	findItemToCheck,
	requireCheckMayStart,
	selectItemsToCheck,
	writeAlertsTurnedOn,
	writeCheckFinished,
	writeComparison,
	type MigrationComparison,
	comparePeriodOf,
	writeCheckAfter,
	type MigrationItemPeriod,
	type MigrationItemRef,
	type MigrationItemToCheck,
} from "./migration-check"
import { finishWhenDone } from "./migration-end"
import {
	writeItems,
	writeProblem,
	writePullRequest,
	writeScope,
	writeServices,
	writeTools,
	type MigrationToolsReport,
} from "./migration-reports"
import { loadMigrationParts, toMigrationItem, toMigrationSummary, toMigrationView } from "./migration-view"

const ACTIVITY_SHOWN = 50

export interface MigrationItemFilter {
	readonly tool?: string | undefined
	readonly kind?: MigrationItemKind | undefined
	readonly kind_name?: string | undefined
	readonly state?: MigrationItemState | undefined
	readonly check_state?: MigrationCheckState | undefined
}

export interface MigrationDayFilter {
	readonly tool?: string | undefined
	readonly signal?: MigrationFileSignal | undefined
}

type ReadError = MigrationNotFoundError | MigrationUnavailableError
type ReportError = ReadError | MigrationInvalidError
type Report<Input> = (orgId: OrgId, input: Input) => Effect.Effect<V2Migration, ReportError>

const unavailable = (operation: string, cause: unknown) =>
	new MigrationUnavailableError({ message: "Migrations are temporarily unavailable", operation, cause })

const newMigrationId = Schema.decodeSync(MigrationId)

/** An organization's move from other tools to Maple: the page's side and the agent's side. */
export class MigrationService extends Context.Service<
	MigrationService,
	{
		/** The dashboard page that shows the migration. */
		readonly pageUrl: string
		/** Newest first. */
		readonly list: (
			orgId: OrgId,
			page: OffsetPage,
		) => Effect.Effect<ReadonlyArray<V2MigrationSummary>, MigrationUnavailableError>
		/**
		 * The open migration, else the latest one. `apiKeyId` is the key it is read with: that of its own
		 * agent shows that the agent is at work, since its runner only reads while it waits.
		 */
		readonly current: (
			orgId: OrgId,
			apiKeyId?: ApiKeyId,
		) => Effect.Effect<V2Migration | null, MigrationUnavailableError>
		readonly get: (orgId: OrgId, id: MigrationId) => Effect.Effect<V2Migration, ReadError>
		/** The open migration, or a new one, with one more code that connects an agent to it. */
		readonly start: (
			person: { readonly orgId: OrgId; readonly userId: UserId },
			code: { readonly codeHash: string; readonly expiresAt: number },
		) => Effect.Effect<
			{ readonly migration: V2Migration; readonly isNew: boolean },
			MigrationUnavailableError
		>
		readonly update: (
			orgId: OrgId,
			id: MigrationId,
			change: V2MigrationUpdateParams,
		) => Effect.Effect<V2Migration, ReportError | MigrationConflictError>
		readonly listItems: (
			orgId: OrgId,
			id: MigrationId,
			filter: MigrationItemFilter,
			page: OffsetPage,
		) => Effect.Effect<ReadonlyArray<V2MigrationItem>, ReadError>
		readonly listDays: (
			orgId: OrgId,
			id: MigrationId,
			filter: MigrationDayFilter,
		) => Effect.Effect<ReadonlyArray<V2MigrationDay>, ReadError>
		// The agent's side. Each acts on the open migration, notes that the agent is there and returns
		// the migration after it.
		readonly touch: (
			orgId: OrgId,
			input: { readonly agent?: string | undefined },
		) => Effect.Effect<V2Migration, ReadError>
		/** What the person decided in the agent's chat: what moves, and whether the import goes on. */
		readonly reportDecision: Report<{
			readonly scope?: MigrationScope | null | undefined
			readonly import?: "pause" | "resume" | null | undefined
		}>
		readonly reportTools: Report<MigrationToolsReport>
		readonly reportServices: Report<ReadonlyArray<MigrationServiceReport>>
		readonly linkItems: Report<ReadonlyArray<MigrationItemReport>>
		readonly reportPullRequest: Report<MigrationPullRequestReport>
		readonly reportProblem: Report<MigrationProblemReport>
		/** The item to compare and its object in Maple, once the check can start. */
		readonly itemToCheck: (
			orgId: OrgId,
			ref: MigrationItemRef,
		) => Effect.Effect<MigrationItemToCheck, ReportError | MigrationConflictError>
		/**
		 * Whether both tools hold the data of an item over a period. Refuses with the time when it is too
		 * early for this item; the others can go on.
		 */
		readonly periodToCheck: (
			orgId: OrgId,
			item: MigrationItemToCheck,
			period: MigrationItemPeriod,
		) => Effect.Effect<{ readonly checksLiveHour: boolean }, ReportError | MigrationConflictError>
		readonly recordComparison: (
			orgId: OrgId,
			comparison: MigrationComparison,
		) => Effect.Effect<
			{ readonly migration: V2Migration; readonly item: V2MigrationItem },
			ReportError | MigrationConflictError
		>
		/** Some of the items that were not compared yet or differ. */
		readonly itemsToCheck: (
			orgId: OrgId,
			id: MigrationId,
			limit: number,
		) => Effect.Effect<ReadonlyArray<V2MigrationItem>, MigrationUnavailableError>
		readonly finishCheck: (
			orgId: OrgId,
			input: { readonly summary?: string | null | undefined },
		) => Effect.Effect<V2Migration, ReportError | MigrationConflictError>
		/** The alert rules to turn on: of these items, else all that are ready. Without those already on. */
		readonly alertsToTurnOn: (
			orgId: OrgId,
			id: MigrationId,
			itemIds: ReadonlyArray<string> | undefined,
		) => Effect.Effect<
			ReadonlyArray<{ readonly name: string; readonly ruleId: AlertRuleId }>,
			ReportError
		>
		/** Notes which alerts a person turned on, and that they chose, unless some of them failed. */
		readonly alertsTurnedOn: (
			orgId: OrgId,
			id: MigrationId,
			choice: { readonly names: ReadonlyArray<string>; readonly isDecided: boolean },
		) => Effect.Effect<V2Migration, ReadError>
	}
>()("@maple/backend/services/MigrationService", {
	make: Effect.gen(function* () {
		const database = yield* Database
		const env = yield* Env
		const retention = yield* RetentionService
		const dbExecute = makeDbExecute(database, "MigrationService", (error) =>
			unavailable("database", error),
		)
		const pollers = yield* Effect.serviceOption(PollersClusterWake)
		/** Lets the import see a change now, not at its next look, which may be an hour away. */
		const wakeImport = (orgId: OrgId, migrationId: MigrationId) =>
			Option.match(pollers, {
				onNone: () => Effect.void,
				onSome: (wake) =>
					runAfterResponse(wake.trigger({ _tag: "MigrationImport", orgId, migrationId })),
			})
		const appUrl = Str.replace(/\/+$/, "")(env.MAPLE_APP_BASE_URL)

		const keptDays = (orgId: OrgId) =>
			retention.get(orgId).pipe(
				Effect.mapBoth({
					onSuccess: (policy) => policy.days,
					onFailure: (error) => unavailable("retention", error),
				}),
			)

		const requireRow = Effect.fnUntraced(function* (orgId: OrgId, id: MigrationId) {
			const rows = yield* dbExecute((db) =>
				db.run(
					PG.from(Migrations)
						.select()
						.where(($) => [$.orgId.eq(orgId), $.id.eq(id)]),
				),
			)
			const row = rows[0]
			if (row === undefined) {
				return yield* new MigrationNotFoundError({ message: "There is no such migration." })
			}
			return row
		})

		const view = Effect.fn("MigrationService.view")(function* (row: MigrationRow) {
			yield* Effect.annotateCurrentSpan({ orgId: row.orgId, "maple.migration.id": row.id })
			const { parts, activity, problems, days } = yield* Effect.all(
				{
					parts: dbExecute((db) => loadMigrationParts(db, row.orgId, [row.id])),
					activity: dbExecute((db) =>
						db.run(
							PG.from(MigrationActivity)
								.select()
								.where(($) => [$.orgId.eq(row.orgId), $.migrationId.eq(row.id)])
								.orderBy(["at", "desc"])
								.limit(ACTIVITY_SHOWN),
						),
					),
					problems: dbExecute((db) =>
						db.run(
							PG.from(MigrationProblems)
								.select()
								.where(($) => [$.orgId.eq(row.orgId), $.migrationId.eq(row.id)])
								.orderBy(["at", "desc"]),
						),
					),
					days: keptDays(row.orgId),
				},
				{ concurrency: "unbounded" },
			)
			const now = yield* Clock.currentTimeMillis
			const migration = toMigrationView(row, parts, { activity, problems }, days, now)
			yield* Effect.annotateCurrentSpan({ "maple.migration.next_step": migration.next_step.code })
			return migration
		})

		const get = Effect.fn("MigrationService.get")(function* (orgId: OrgId, id: MigrationId) {
			const row = yield* requireRow(orgId, id)
			return yield* view(row)
		})

		const newest = (orgId: OrgId, page: OffsetPage) =>
			dbExecute((db) =>
				db.run(
					PG.from(Migrations)
						.select()
						.where(($) => [$.orgId.eq(orgId)])
						.orderBy(["createdAt", "desc"], ["id", "asc"])
						.limit(page.limit)
						.offset(page.offset),
				),
			)

		const current = Effect.fn("MigrationService.current")(function* (orgId: OrgId, apiKeyId?: ApiKeyId) {
			// A migration only starts once the one before is closed, so an open one is always the newest.
			const [row] = yield* newest(orgId, { limit: 1, offset: 0 })
			if (row === undefined) return null
			if (apiKeyId === undefined) return yield* view(row)
			const now = yield* Clock.currentTimeMillis
			const isSeen = yield* dbExecute((db) => seeAgentReading(db, row, apiKeyId, now))
			return yield* view(isSeen ? { ...row, agentLastSeenAt: now } : row)
		})

		const list = Effect.fn("MigrationService.list")(function* (orgId: OrgId, page: OffsetPage) {
			yield* Effect.annotateCurrentSpan({ orgId })
			const rows = yield* newest(orgId, page)
			if (rows.length === 0) return []
			const { parts, days } = yield* Effect.all(
				{
					parts: dbExecute((db) =>
						loadMigrationParts(
							db,
							orgId,
							Arr.map(rows, (row) => row.id),
						),
					),
					days: keptDays(orgId),
				},
				{ concurrency: "unbounded" },
			)
			const now = yield* Clock.currentTimeMillis
			return Arr.map(rows, (row) => toMigrationSummary(row, parts, days, now))
		})

		const start = Effect.fn("MigrationService.start")(function* (
			person: { readonly orgId: OrgId; readonly userId: UserId },
			code: { readonly codeHash: string; readonly expiresAt: number },
		) {
			const { orgId, userId } = person
			yield* Effect.annotateCurrentSpan({ orgId })
			const now = yield* Clock.currentTimeMillis
			const started = yield* dbExecute((db) =>
				db.transaction(
					Effect.gen(function* () {
						// The unique index on open migrations decides between two starts at once: the second
						// waits for the first, inserts nothing and joins it.
						const created = yield* db.run(
							PG.insertInto(Migrations)
								.values({
									id: newMigrationId(randomUUID()),
									orgId,
									createdBy: userId,
									history: DEFAULT_MIGRATION_HISTORY_DAYS,
									importState: "waiting",
									createdAt: now,
									updatedAt: now,
								})
								.onConflictDoNothing()
								.returning(),
						)
						if (created[0] !== undefined) {
							yield* writeActivity(db, created[0], "person", now, [
								{ tone: "info", text: "Started the migration" },
							])
						}
						const open = yield* db.run(
							PG.from(Migrations)
								.select()
								.where(($) => [
									$.orgId.eq(orgId),
									$.finishedAt.isNull(),
									$.stoppedAt.isNull(),
								]),
						)
						if (open[0] === undefined) return undefined
						yield* db.run(
							PG.insertInto(MigrationAgents).values({
								id: randomUUID(),
								orgId,
								migrationId: open[0].id,
								createdBy: userId,
								codeHash: code.codeHash,
								codeExpiresAt: code.expiresAt,
								createdAt: now,
							}),
						)
						return { row: open[0], isNew: created[0] !== undefined }
					}),
				),
			)
			// Only when someone ended the open migration in this very moment.
			if (started === undefined) return yield* unavailable("start", null)
			return { migration: yield* view(started.row), isNew: started.isNew }
		})

		const update = Effect.fn("MigrationService.update")(function* (
			orgId: OrgId,
			id: MigrationId,
			change: V2MigrationUpdateParams,
		) {
			yield* Effect.annotateCurrentSpan({ orgId, "maple.migration.id": id })
			const now = yield* Clock.currentTimeMillis
			yield* dbExecute((db) => db.transaction(applyMigrationChange(db, orgId, id, change, now)))
			yield* wakeImport(orgId, id)
			return yield* get(orgId, id)
		})

		const listItems = Effect.fn("MigrationService.listItems")(function* (
			orgId: OrgId,
			id: MigrationId,
			filter: MigrationItemFilter,
			page: OffsetPage,
		) {
			yield* Effect.annotateCurrentSpan({ orgId, "maple.migration.id": id })
			yield* requireRow(orgId, id)
			const rows = yield* dbExecute((db) =>
				db.run(
					PG.from(MigrationItems)
						.select()
						.where(($) => [
							$.orgId.eq(orgId),
							$.migrationId.eq(id),
							PG.when(filter.tool, (tool) => $.tool.eq(tool)),
							PG.when(filter.kind, (kind) => $.kind.eq(kind)),
							PG.when(filter.kind_name, (name) => $.kindName.eq(name)),
							PG.when(filter.state, (state) => $.state.eq(state)),
							PG.when(filter.check_state, (state) => $.checkState.eq(state)),
						])
						.orderBy(["name", "asc"], ["id", "asc"])
						.limit(page.limit)
						.offset(page.offset),
				),
			)
			return Arr.map(rows, (row) => toMigrationItem(row, appUrl))
		})

		const listDays = Effect.fn("MigrationService.listDays")(function* (
			orgId: OrgId,
			id: MigrationId,
			filter: MigrationDayFilter,
		) {
			yield* Effect.annotateCurrentSpan({ orgId, "maple.migration.id": id })
			yield* requireRow(orgId, id)
			const { days, files } = yield* dbExecute((db) =>
				Effect.all(
					{
						days: db.run(
							PG.from(MigrationDays)
								.select()
								.where(($) => [
									$.orgId.eq(orgId),
									$.migrationId.eq(id),
									PG.when(filter.tool, (tool) => $.tool.eq(tool)),
									PG.when(filter.signal, (signal) => $.signal.eq(signal)),
								]),
						),
						files: db.run(
							PG.from(MigrationFiles)
								.select(($) => ({
									tool: $.tool,
									signal: $.signal,
									day: $.day,
									records: PG.sum($.records),
									imported: PG.sum($.importedRecords),
									cut: PG.sum($.cutRecords),
									refused: PG.sum($.refusedRecords),
									error: PG.max($.error),
								}))
								.where(($) => [
									$.orgId.eq(orgId),
									$.migrationId.eq(id),
									PG.when(filter.tool, (tool) => $.tool.eq(tool)),
									PG.when(filter.signal, (signal) => $.signal.eq(signal)),
								])
								.groupBy("tool", "signal", "day"),
						),
					},
					{ concurrency: "unbounded" },
				),
			)
			const dayKey = (row: { readonly tool: string; readonly signal: string; readonly day: string }) =>
				`${row.day}/${row.tool}/${row.signal}`
			const dayOf = new Map(Arr.map(days, (row) => [dayKey(row), row]))
			const filesOf = new Map(Arr.map(files, (row) => [dayKey(row), row]))
			// A day the agent is still sending has files and no row of its own yet.
			const all = new Map(Arr.map([...days, ...files], (row) => [dayKey(row), row]))
			return Arr.map(
				Arr.sort(
					all.values(),
					Order.combine(
						Order.flip(Order.mapInput(Order.String, (row: { readonly day: string }) => row.day)),
						Order.mapInput(Order.String, dayKey),
					),
				),
				(row): V2MigrationDay => {
					const day = dayOf.get(dayKey(row))
					const file = filesOf.get(dayKey(row))
					return {
						object: "migration_day",
						tool: row.tool,
						signal: row.signal,
						day: row.day,
						uploaded: day?.parts != null,
						source_records: day?.sourceRecords ?? null,
						uploaded_records: file?.records ?? 0,
						imported_records: file?.imported ?? 0,
						cut_records: file?.cut ?? 0,
						refused_records: file?.refused ?? 0,
						maple_records: day?.mapleRecords ?? null,
						error: file?.error ?? null,
					}
				},
			)
		})

		/** Runs an agent's report on the open migration. A report clears a blocker unless it sets one. */
		const writeReport = Effect.fnUntraced(function* <A, E>(
			orgId: OrgId,
			about: {
				readonly agent?: string | undefined
				readonly keepsBlocker?: boolean
				readonly wakesImport?: boolean
			},
			write: (db: MapleDb, migration: MigrationRow, now: number) => Effect.Effect<A, E | MapleDbError>,
		) {
			yield* Effect.annotateCurrentSpan({ orgId })
			const now = yield* Clock.currentTimeMillis
			const { id, written } = yield* dbExecute((db) =>
				db.transaction(
					Effect.gen(function* () {
						const seen = yield* seeAgent(db, orgId, now, about)
						if (Option.isNone(seen)) {
							return yield* new MigrationNotFoundError({
								message:
									"This organization has no open migration. Ask the person to start one in Maple under Settings, Migrations.",
							})
						}
						const migration = seen.value
						if (migration.blocker !== null && about.keepsBlocker !== true) {
							yield* db.run(
								PG.update(Migrations)
									.set({ blocker: null })
									.where(($) => [$.orgId.eq(orgId), $.id.eq(migration.id)]),
							)
						}
						return { id: migration.id, written: yield* write(db, migration, now) }
					}),
				),
			)
			if (about.wakesImport === true) yield* wakeImport(orgId, id)
			return { migration: yield* get(orgId, id), written }
		})
		const report = <A, E>(...args: Parameters<typeof writeReport<A, E>>) =>
			Effect.map(writeReport(...args), ({ migration }) => migration)

		const touch = Effect.fn("MigrationService.touch")(function* (
			orgId: OrgId,
			input: { readonly agent?: string | undefined },
		) {
			return yield* report(orgId, { agent: input.agent, keepsBlocker: true }, () => Effect.void)
		})
		const reportDecision = Effect.fn("MigrationService.reportDecision")(function* (
			orgId: OrgId,
			input: {
				readonly scope?: MigrationScope | null | undefined
				readonly import?: "pause" | "resume" | null | undefined
			},
		) {
			yield* Effect.annotateCurrentSpan({
				"maple.migration.scope": input.scope ?? "unchanged",
				"maple.migration.import": input.import ?? "unchanged",
			})
			return yield* report(orgId, { wakesImport: true }, (db, migration, now) =>
				Effect.gen(function* () {
					// The scope can end the import, so the two are never decided in one call.
					if ((input.scope == null) === (input.import == null)) {
						return yield* new MigrationInvalidError({
							message: "Send either scope or import, one per call.",
						})
					}
					if (input.scope != null) {
						yield* writeScope(db, migration, input.scope, now)
						// Without a history, the import may have been the last thing it waited for.
						return yield* finishWhenDone(db, migration, "agent", now)
					}
					if (input.import == null) return
					const lines = yield* setImport(db, migration, input.import).pipe(
						Effect.catchTag("@maple/http/errors/MigrationConflictError", (error) =>
							Effect.fail(new MigrationInvalidError({ message: error.message })),
						),
					)
					yield* writeActivity(db, migration, "agent", now, lines)
				}),
			)
		})
		const reportTools = Effect.fn("MigrationService.reportTools")(function* (
			orgId: OrgId,
			input: MigrationToolsReport,
		) {
			yield* Effect.annotateCurrentSpan({ "maple.migration.tools": input.tools.length })
			return yield* report(orgId, {}, (db, migration, now) => writeTools(db, migration, input, now))
		})
		const reportServices = Effect.fn("MigrationService.reportServices")(function* (
			orgId: OrgId,
			input: ReadonlyArray<MigrationServiceReport>,
		) {
			yield* Effect.annotateCurrentSpan({ "maple.migration.services": input.length })
			return yield* report(orgId, {}, (db, migration, now) => writeServices(db, migration, input, now))
		})
		const linkItems = Effect.fn("MigrationService.linkItems")(function* (
			orgId: OrgId,
			input: ReadonlyArray<MigrationItemReport>,
		) {
			yield* Effect.annotateCurrentSpan({ "maple.migration.items": input.length })
			return yield* report(orgId, {}, (db, migration, now) => writeItems(db, migration, input, now))
		})
		const reportPullRequest = Effect.fn("MigrationService.reportPullRequest")(function* (
			orgId: OrgId,
			input: MigrationPullRequestReport,
		) {
			yield* Effect.annotateCurrentSpan({
				"maple.migration.pull_request.purpose": input.purpose,
				"maple.migration.pull_request.state": input.state,
			})
			return yield* report(orgId, { wakesImport: true }, (db, migration, now) =>
				writePullRequest(db, migration, input, "agent", now),
			)
		})
		const reportProblem = Effect.fn("MigrationService.reportProblem")(function* (
			orgId: OrgId,
			input: MigrationProblemReport,
		) {
			yield* Effect.annotateCurrentSpan({
				"maple.migration.step": input.step,
				"maple.migration.blocking": input.blocking === true,
			})
			return yield* report(orgId, { keepsBlocker: input.blocking === true }, (db, migration, now) =>
				writeProblem(db, migration, input, now),
			)
		})

		const itemToCheck = Effect.fn("MigrationService.itemToCheck")(function* (
			orgId: OrgId,
			ref: MigrationItemRef,
		) {
			const migration = yield* touch(orgId, {})
			const now = yield* Clock.currentTimeMillis
			const owner = { orgId, id: migration.id }
			if (migration.check_started_at === null) {
				yield* dbExecute((db) =>
					requireCheckMayStart(
						db,
						{ ...owner, scope: migration.scope, importState: migration.import_state },
						now,
					),
				)
			}
			return yield* dbExecute((db) => findItemToCheck(db, owner, ref))
		})
		const periodToCheck = Effect.fn("MigrationService.periodToCheck")(function* (
			orgId: OrgId,
			item: MigrationItemToCheck,
			period: MigrationItemPeriod,
		) {
			yield* Effect.annotateCurrentSpan({ orgId, "maple.migration.check.signals": period.signals })
			const migration = yield* current(orgId)
			if (migration === null) {
				return yield* new MigrationNotFoundError({ message: "There is no such migration." })
			}
			const now = yield* Clock.currentTimeMillis
			const found = comparePeriodOf(migration, item, period, now)
			yield* Effect.annotateCurrentSpan({ "maple.migration.check.period": found._tag })
			switch (found._tag) {
				case "ready":
					return { checksLiveHour: found.checksLiveHour }
				case "refused":
					return yield* new MigrationInvalidError({ message: found.message })
				case "early": {
					const { id } = migration
					yield* dbExecute((db) =>
						db.transaction(writeCheckAfter(db, { orgId, id }, item.id, found.readyAt, now)),
					)
					yield* wakeImport(orgId, id)
					return yield* new MigrationConflictError({
						message: `"${item.name}" uses data whose history is not in Maple, so both tools need a day of it first. Compare this one after ${isoTimestamp(found.readyAt)}, and go on with the others now.`,
						migrationId: id,
					})
				}
			}
		})
		const recordComparison = Effect.fn("MigrationService.recordComparison")(function* (
			orgId: OrgId,
			comparison: MigrationComparison,
		) {
			const { migration, written } = yield* writeReport(orgId, {}, (db, row, now) =>
				writeComparison(db, row, comparison, now),
			)
			const item = toMigrationItem(written, appUrl)
			// Only the import's poller knows the time of the next email.
			if (migration.next_step.code === "waiting_for_rest") yield* wakeImport(orgId, migration.id)
			yield* Effect.annotateCurrentSpan({
				"maple.migration.item.kind": item.kind,
				"maple.migration.check.parts": comparison.parts.length,
				"maple.migration.check.state": item.check_state,
			})
			return { migration, item }
		})
		const itemsToCheck = Effect.fn("MigrationService.itemsToCheck")(function* (
			orgId: OrgId,
			id: MigrationId,
			limit: number,
		) {
			yield* Effect.annotateCurrentSpan({ orgId, "maple.migration.id": id })
			const rows = yield* dbExecute((db) =>
				selectItemsToCheck(db, { orgId, id }, ["unchecked", "differs"], limit),
			)
			return Arr.map(rows, (row) => toMigrationItem(row, appUrl))
		})
		const finishCheck = Effect.fn("MigrationService.finishCheck")(function* (
			orgId: OrgId,
			input: { readonly summary?: string | null | undefined },
		) {
			return yield* report(orgId, { wakesImport: true }, (db, migration, now) =>
				writeCheckFinished(db, migration, input.summary, now),
			)
		})
		const alertsToTurnOn = Effect.fn("MigrationService.alertsToTurnOn")(function* (
			orgId: OrgId,
			id: MigrationId,
			itemIds: ReadonlyArray<string> | undefined,
		) {
			yield* Effect.annotateCurrentSpan({ orgId, "maple.migration.id": id })
			const migration = yield* requireRow(orgId, id)
			if (migration.finishedAt !== null || migration.stoppedAt !== null) {
				return yield* new MigrationInvalidError({
					message: "This migration is over. Turn its alerts on under Alerts.",
				})
			}
			const alerts = yield* dbExecute((db) => findAlertsToTurnOn(db, { orgId, id }, itemIds))
			yield* Effect.annotateCurrentSpan({ "maple.migration.alerts": alerts.length })
			return alerts
		})
		const alertsTurnedOn = Effect.fn("MigrationService.alertsTurnedOn")(function* (
			orgId: OrgId,
			id: MigrationId,
			choice: { readonly names: ReadonlyArray<string>; readonly isDecided: boolean },
		) {
			yield* Effect.annotateCurrentSpan({
				orgId,
				"maple.migration.id": id,
				"maple.migration.alerts": choice.names.length,
				"maple.migration.alerts_decided": choice.isDecided,
			})
			const now = yield* Clock.currentTimeMillis
			yield* dbExecute((db) => db.transaction(writeAlertsTurnedOn(db, { orgId, id }, choice, now)))
			return yield* get(orgId, id)
		})

		return {
			pageUrl: `${appUrl}/migration`,
			list,
			current,
			get,
			start,
			update,
			listItems,
			listDays,
			touch,
			reportDecision,
			reportTools,
			reportServices,
			linkItems,
			reportPullRequest,
			reportProblem,
			itemToCheck,
			periodToCheck,
			recordComparison,
			itemsToCheck,
			finishCheck,
			alertsToTurnOn,
			alertsTurnedOn,
		}
	}),
}) {
	static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(RetentionService.layer))
}
