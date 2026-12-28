// A migration as the API shows it, put together from its tables. The queries are the same for one
// migration and for a page of them, so a list never costs a query per row.

import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb } from "@maple/db/client"
import {
	AlertRules,
	MigrationAgents,
	MigrationDays,
	MigrationFiles,
	MigrationItems,
	MigrationPullRequests,
	MigrationServices,
	MigrationTools,
	type MigrationActivityRow,
	type MigrationItemRow,
	type MigrationProblemRow,
	type MigrationRow,
	type MigrationToolRow,
} from "@maple/db/tables"
import {
	isoTimestamp,
	isoTimestampOrNull,
	type V2Migration,
	type V2MigrationHistory,
	type V2MigrationItem,
	type V2MigrationItemCount,
	type V2MigrationNextStep,
	type V2MigrationSummary,
} from "@maple/domain/http/v2"
import {
	daySendableAt,
	daysOfRange,
	historyEndsOf,
	historyRangeOf,
} from "@maple/domain/migration/history-range"
import {
	keptHistoryDays,
	MIGRATION_HISTORY_SIGNALS,
	type MigrationCheckState,
	type MigrationFileSignal,
	type MigrationHistorySignal,
} from "@maple/domain/migration/model"
import {
	firstLiveAt,
	movingServices,
	nextStepOf,
	offersHistory,
	serviceLiveSince,
	type MigrationFacts,
} from "@maple/domain/migration/next-step"
import { migrationUsageOf } from "@maple/domain/migration/usage"
import type { RetentionDaysBySignal } from "@maple/domain/retention"
import type { MigrationId, OrgId } from "@maple/primitives"
import { Array as Arr, Effect, Number as Num, Option, Predicate } from "effect"
import { isLinkedKind } from "./maple-objects"

const CAN_TURN_ON: ReadonlySet<MigrationCheckState> = new Set(["matches", "accepted"])

/** An alert that may not be turned on yet. */
export const isWaiting = (row: { readonly checkState: MigrationCheckState }) =>
	!CAN_TURN_ON.has(row.checkState)

/**
 * Alerts that match their original, or were accepted, and are still off. Old alerts that became one rule
 * count once, when each of them is ready.
 */
export const loadAlertsReady = (db: MapleDb, orgId: OrgId, ids: ReadonlyArray<MigrationId>) =>
	Effect.map(
		db.run(
			PG.from(MigrationItems)
				.innerJoin(AlertRules, "rule", (item, rule) =>
					item.mapleId.eq(rule.id).and(item.orgId.eq(rule.orgId)),
				)
				.select("migrationId", "id", "name", "mapleId", "checkState")
				.where(($) => [
					$.orgId.eq(orgId),
					$.migrationId.in_(...ids),
					$.kind.eq("alert"),
					$.state.eq("created"),
					$.rule.enabled.eq(false),
				])
				.orderBy(["name", "asc"]),
		),
		(rows) => {
			const ruleOf = (row: (typeof rows)[number]) => `${row.migrationId}/${row.mapleId}`
			const waiting = new Set(Arr.map(Arr.filter(rows, isWaiting), ruleOf))
			const ready = Arr.filter(rows, (row) => !waiting.has(ruleOf(row)))
			return Arr.dedupeWith(ready, (one, other) => ruleOf(one) === ruleOf(other))
		},
	)

/** Files Maple can import now. Only of complete days: the rest of a day may still be on its way. */
const loadFilesToImport = (db: MapleDb, orgId: OrgId, ids: ReadonlyArray<MigrationId>) =>
	db.run(
		PG.from(MigrationFiles)
			.innerJoin(MigrationDays, "sent", (file, sent) =>
				sent.migrationId
					.eq(file.migrationId)
					.and(sent.orgId.eq(file.orgId))
					.and(sent.tool.eq(file.tool))
					.and(sent.signal.eq(file.signal))
					.and(sent.day.eq(file.day)),
			)
			.select(($) => ({ migrationId: $.migrationId, files: PG.count() }))
			.where(($) => [
				$.orgId.eq(orgId),
				$.migrationId.in_(...ids),
				PG.or($.state.eq("importing"), $.state.eq("stored").and($.sent.parts.isNotNull())),
			])
			.groupBy("migrationId"),
	)

/** Everything stored about these migrations, but their activity and problems. */
export const loadMigrationParts = (db: MapleDb, orgId: OrgId, ids: ReadonlyArray<MigrationId>) =>
	Effect.all(
		{
			tools: db.run(
				PG.from(MigrationTools)
					.select()
					.where(($) => [$.orgId.eq(orgId), $.migrationId.in_(...ids)])
					.orderBy(["createdAt", "asc"], ["tool", "asc"]),
			),
			services: db.run(
				PG.from(MigrationServices)
					.select()
					.where(($) => [$.orgId.eq(orgId), $.migrationId.in_(...ids)])
					.orderBy(["createdAt", "asc"], ["service", "asc"]),
			),
			pullRequests: db.run(
				PG.from(MigrationPullRequests)
					.select()
					.where(($) => [$.orgId.eq(orgId), $.migrationId.in_(...ids)])
					.orderBy(["createdAt", "asc"], ["url", "asc"]),
			),
			codes: db.run(
				PG.from(MigrationAgents)
					.select(($) => ({ migrationId: $.migrationId, expiresAt: PG.max($.codeExpiresAt) }))
					.where(($) => [$.orgId.eq(orgId), $.migrationId.in_(...ids), $.apiKeyId.isNull()])
					.groupBy("migrationId"),
			),
			items: db.run(
				PG.from(MigrationItems)
					.select(($) => ({
						migrationId: $.migrationId,
						tool: $.tool,
						kind: $.kind,
						kindName: $.kindName,
						state: $.state,
						checkState: $.checkState,
						count: PG.count(),
						waiting: PG.countIf($.checkAfter.isNotNull()),
						checkAfter: PG.max($.checkAfter),
					}))
					.where(($) => [$.orgId.eq(orgId), $.migrationId.in_(...ids)])
					.groupBy("migrationId", "tool", "kind", "kindName", "state", "checkState")
					.orderBy(["tool", "asc"], ["kind", "asc"], ["kindName", "asc"]),
			),
			alertsReady: loadAlertsReady(db, orgId, ids),
			// A sum is null in its type and a bigint from the driver, which `coalesce` can't decode.
			files: Effect.map(
				db.run(
					PG.from(MigrationFiles)
						.select(($) => ({
							migrationId: $.migrationId,
							tool: $.tool,
							signal: $.signal,
							state: $.state,
							records: PG.sum($.records),
							bytes: PG.sum($.bytes),
							imported: PG.sum($.importedRecords),
							cut: PG.sum($.cutRecords),
							refused: PG.sum($.refusedRecords),
						}))
						.where(($) => [$.orgId.eq(orgId), $.migrationId.in_(...ids)])
						.groupBy("migrationId", "tool", "signal", "state"),
				),
				Arr.map((row) => ({
					...row,
					records: row.records ?? 0,
					bytes: row.bytes ?? 0,
					imported: row.imported ?? 0,
					cut: row.cut ?? 0,
					refused: row.refused ?? 0,
				})),
			),
			filesToImport: loadFilesToImport(db, orgId, ids),
			uploadedDays: db.run(
				PG.from(MigrationDays)
					.select("migrationId", "tool", "signal", "day")
					.where(($) => [$.orgId.eq(orgId), $.migrationId.in_(...ids), $.parts.isNotNull()]),
			),
		},
		{ concurrency: "unbounded" },
	)
export type MigrationParts = Effect.Success<ReturnType<typeof loadMigrationParts>>

const partsOf = (parts: MigrationParts, id: MigrationId): MigrationParts => {
	const own = <Row extends { readonly migrationId: MigrationId }>(rows: ReadonlyArray<Row>) =>
		Arr.filter(rows, (row) => row.migrationId === id)
	return {
		tools: own(parts.tools),
		services: own(parts.services),
		pullRequests: own(parts.pullRequests),
		codes: own(parts.codes),
		items: own(parts.items),
		alertsReady: own(parts.alertsReady),
		files: own(parts.files),
		filesToImport: own(parts.filesToImport),
		uploadedDays: own(parts.uploadedDays),
	}
}

const sumOf = <Row>(rows: ReadonlyArray<Row>, value: (row: Row) => number): number =>
	Num.sumAll(Arr.map(rows, value))

const scaled = (total: number | null, share: number | null): number | null =>
	total === null || share === null ? null : Num.round(Num.multiply(total, share), 0)

const usageOf = (
	signal: MigrationHistorySignal,
	amount: { readonly records: number | null; readonly bytes: number | null },
	retention: RetentionDaysBySignal,
): number | null => {
	if ((signal === "events" ? amount.records : amount.bytes) === null) return null
	const usage = migrationUsageOf(
		signal,
		{ records: amount.records ?? 0, bytes: amount.bytes ?? 0 },
		retention,
	)
	return Num.sum(usage.ingestUsd, usage.storageUsd)
}

/** The days of one tool and signal that are sent completely. */
const uploadedDaysOf = (parts: MigrationParts, tool: string, signal: MigrationFileSignal) =>
	new Set(
		Arr.map(
			Arr.filter(parts.uploadedDays, (day) => day.tool === tool && day.signal === signal),
			(day) => day.day,
		),
	)

const historyOf = (
	migration: MigrationRow,
	parts: MigrationParts,
	retention: RetentionDaysBySignal,
	at: number,
): ReadonlyArray<V2MigrationHistory> => {
	if (migration.scope === "live") return []
	const services = historyEndsOf(migration, movingServices(parts.services))
	const rowOf = (
		tool: MigrationToolRow,
		signal: MigrationHistorySignal,
		reported: MigrationToolRow["signals"][number],
	): V2MigrationHistory => {
		const selected = migration.history[signal]
		const files = Arr.filter(parts.files, (file) => file.tool === tool.tool && file.signal === signal)
		const isLeftOut = tool.state === "skipped" || reported.unavailable !== null
		const kept = keptHistoryDays(signal, retention)
		const range = isLeftOut
			? null
			: historyRangeOf(services, { selected, available: reported.days, kept }, at)
		const days = range === null ? [] : daysOfRange(range)
		const uploaded = uploadedDaysOf(parts, tool.tool, signal)
		const uploadedDays = Arr.filter(days, (day) => uploaded.has(day)).length
		// Until every day is here, the tool's own total for the share of its days that is selected.
		const share =
			reported.days === null || reported.days === 0
				? null
				: Num.divideUnsafe(Num.min(Num.min(selected, kept), reported.days), reported.days)
		const amount =
			uploadedDays === days.length
				? { records: sumOf(files, (file) => file.records), bytes: sumOf(files, (file) => file.bytes) }
				: { records: scaled(reported.records, share), bytes: scaled(reported.bytes, share) }
		return {
			object: "migration_history",
			tool: tool.tool,
			signal,
			available_days: reported.days,
			available_records: reported.records,
			selected_days: selected,
			kept_days: kept,
			from_day: range?.fromDay ?? null,
			to_day: range?.toDay ?? null,
			settled: range?.settled ?? false,
			days: days.length,
			uploaded_days: uploadedDays,
			...amount,
			uploaded_records: sumOf(files, (file) => file.records),
			imported_records: sumOf(files, (file) => file.imported),
			cut_records: sumOf(files, (file) => file.cut),
			refused_records: sumOf(files, (file) => file.refused),
			usage_usd: usageOf(signal, amount, retention),
			unavailable: reported.unavailable,
		}
	}
	return Arr.flatMap(parts.tools, (tool) =>
		Arr.getSomes(
			Arr.map(MIGRATION_HISTORY_SIGNALS, (signal) =>
				Option.map(
					Arr.findFirst(tool.signals, (reported) => reported.signal === signal),
					(reported) => rowOf(tool, signal, reported),
				),
			),
		),
	)
}

/** When the last item can be compared, if each one left waits for data. Null while the agent can go on. */
const restReadyAt = (items: MigrationParts["items"]): number | null => {
	const open = Arr.filter(
		items,
		({ kind, state, checkState }) =>
			isLinkedKind(kind) && state === "created" && checkState === "unchecked",
	)
	const times = Arr.filter(
		Arr.map(open, (row) => (row.waiting === row.count ? row.checkAfter : null)),
		Predicate.isNotNull,
	)
	return times.length === open.length && Arr.isReadonlyArrayNonEmpty(times)
		? Arr.max(times, Num.Order)
		: null
}

/** Errors don't count: they have no numbers a dashboard could show. */
export const hasImportedHistory = (
	migration: Pick<MigrationRow, "importState">,
	uploadedDays: ReadonlyArray<{ readonly signal: MigrationFileSignal }>,
): boolean => migration.importState === "done" && Arr.some(uploadedDays, (day) => day.signal !== "issues")

const factsOf = (
	migration: MigrationRow,
	parts: MigrationParts,
	history: ReadonlyArray<V2MigrationHistory>,
	at: number,
): MigrationFacts => {
	const services = movingServices(parts.services)
	const ends = historyEndsOf(migration, services)
	const read = Arr.filter(parts.tools, (tool) => tool.state === "read")
	/** When each day that is not sent yet can be. */
	const missing = Arr.flatMap(history, ({ tool, signal, from_day, to_day, settled }) => {
		if (from_day === null || to_day === null || !Arr.some(read, (entry) => entry.tool === tool)) return []
		const range = { fromDay: from_day, toDay: to_day, settled }
		const uploaded = uploadedDaysOf(parts, tool, signal)
		return Arr.map(
			Arr.filter(daysOfRange(range), (day) => !uploaded.has(day)),
			(day) => daySendableAt(ends, range, day),
		)
	})
	// Issues have no days of their own: they are sent whole, on any day.
	const withoutIssues = Arr.filter(
		read,
		(tool) =>
			migration.scope !== "live" &&
			Arr.some(
				tool.signals,
				({ signal, unavailable }) => signal === "issues" && unavailable === null,
			) &&
			uploadedDaysOf(parts, tool.tool, "issues").size === 0,
	)
	const later = Arr.filter(missing, (sendableAt) => sendableAt > at)
	return {
		codeExpiresAt: parts.codes[0]?.expiresAt ?? null,
		connectedAt: migration.connectedAt,
		agentLastSeenAt: migration.agentLastSeenAt,
		isStuck: migration.blocker !== null,
		scope: migration.scope,
		tools: parts.tools,
		readFinishedAt: migration.readFinishedAt,
		pullRequests: parts.pullRequests,
		services,
		liveContinuedAt: migration.liveContinuedAt,
		hasHistory: Arr.some(parts.tools, offersHistory),
		importApprovedAt: migration.importApprovedAt,
		importState: migration.importState,
		daysToUpload: Num.sum(Num.subtract(missing.length, later.length), withoutIssues.length),
		nextDayAt: Arr.isReadonlyArrayNonEmpty(later) ? Arr.min(later, Num.Order) : null,
		filesToImport: sumOf(parts.filesToImport, (row) => row.files),
		hasImportedHistory: hasImportedHistory(migration, parts.uploadedDays),
		needsCard: migration.needsCard,
		checkStartedAt: migration.checkStartedAt,
		checkFinishedAt: migration.checkFinishedAt,
		restReadyAt: restReadyAt(parts.items),
		alertsReadyToTurnOn: parts.alertsReady.length,
		alertsDecidedAt: migration.alertsDecidedAt,
		leftToReview: sumOf(
			Arr.filter(
				parts.items,
				({ state, checkState }) =>
					state === "cannot_move" || (state === "created" && checkState === "differs"),
			),
			(row) => row.count,
		),
		reviewedAt: migration.reviewedAt,
		finishedAt: migration.finishedAt,
		stoppedAt: migration.stoppedAt,
	}
}

const isSameKind = (left: MigrationParts["items"][number], right: MigrationParts["items"][number]) =>
	left.tool === right.tool && left.kind === right.kind && left.kindName === right.kindName

const itemCountsOf = (parts: MigrationParts): ReadonlyArray<V2MigrationItemCount> =>
	Arr.map(Arr.dedupeWith(parts.items, isSameKind), (first) => {
		const { tool, kind, kindName } = first
		const rows = Arr.filter(parts.items, (row) => isSameKind(row, first))
		const inState = (state: MigrationItemRow["state"]) =>
			sumOf(
				Arr.filter(rows, (row) => row.state === state),
				(row) => row.count,
			)
		const checked = (state: MigrationItemRow["checkState"]) =>
			sumOf(
				Arr.filter(rows, (row) => row.state === "created" && row.checkState === state),
				(row) => row.count,
			)
		return {
			tool,
			kind,
			kind_name: kindName,
			found: sumOf(rows, (row) => row.count),
			created: inState("created"),
			cannot_move: inState("cannot_move"),
			stays: inState("stays"),
			skipped: inState("skipped"),
			matches: checked("matches"),
			differs: checked("differs"),
			accepted: checked("accepted"),
		}
	})

/** The facts, history and next step both views need. A closed migration stays as it was when it closed. */
const derive = (
	migration: MigrationRow,
	allParts: MigrationParts,
	retention: RetentionDaysBySignal,
	now: number,
) => {
	const at = migration.finishedAt ?? migration.stoppedAt ?? now
	const parts = partsOf(allParts, migration.id)
	const history = historyOf(migration, parts, retention, at)
	const facts = factsOf(migration, parts, history, at)
	const step = nextStepOf(facts, at)
	const nextStep: V2MigrationNextStep = { ...step, until: isoTimestampOrNull(step.until) }
	return { parts, history, facts, nextStep }
}

export const toMigrationView = (
	migration: MigrationRow,
	allParts: MigrationParts,
	log: {
		readonly activity: ReadonlyArray<MigrationActivityRow>
		readonly problems: ReadonlyArray<MigrationProblemRow>
	},
	retention: RetentionDaysBySignal,
	now: number,
): V2Migration => {
	const { parts, history, facts, nextStep } = derive(migration, allParts, retention, now)
	return {
		object: "migration",
		id: migration.id,
		created_at: isoTimestamp(migration.createdAt),
		agent_name: migration.agentName,
		scope: migration.scope,
		connected_at: isoTimestampOrNull(migration.connectedAt),
		agent_last_seen_at: isoTimestampOrNull(migration.agentLastSeenAt),
		live_at: isoTimestampOrNull(firstLiveAt(facts.services)),
		import_approved_at: isoTimestampOrNull(migration.importApprovedAt),
		import_started_at: isoTimestampOrNull(migration.importStartedAt),
		import_finished_at: isoTimestampOrNull(migration.importFinishedAt),
		import_state: migration.importState,
		import_error: migration.importError,
		needs_card: migration.needsCard,
		check_started_at: isoTimestampOrNull(migration.checkStartedAt),
		check_finished_at: isoTimestampOrNull(migration.checkFinishedAt),
		finished_at: isoTimestampOrNull(migration.finishedAt),
		stopped_at: isoTimestampOrNull(migration.stoppedAt),
		next_step: nextStep,
		blocker:
			migration.blocker === null
				? null
				: {
						title: migration.blocker.title,
						detail: migration.blocker.detail,
						reported_at: isoTimestamp(migration.blocker.reportedAt),
					},
		history_selection: migration.history,
		tools: Arr.map(parts.tools, (tool) => ({
			object: "migration_tool" as const,
			id: tool.tool,
			name: tool.name,
			state: tool.state,
			adapter: tool.adapter,
			signals: tool.signals,
			note: tool.note,
			access_url: tool.accessUrl,
		})),
		services: Arr.map(parts.services, (service) => ({
			object: "migration_service" as const,
			name: service.service,
			runtime: service.runtime,
			setup_path: service.setupPath,
			repository: service.repository,
			tools: service.tools,
			skipped: service.skipped,
			live_since: isoTimestampOrNull(serviceLiveSince(service.liveSince)),
		})),
		history,
		item_counts: itemCountsOf(parts),
		alerts_to_turn_on: Arr.map(parts.alertsReady, ({ id, name }) => ({ id, name })),
		pull_requests: Arr.map(parts.pullRequests, (pullRequest) => ({
			object: "migration_pull_request" as const,
			url: pullRequest.url,
			purpose: pullRequest.purpose,
			state: pullRequest.state,
			title: pullRequest.title,
			opened_at: isoTimestamp(pullRequest.createdAt),
		})),
		problems: Arr.map(log.problems, (problem) => ({
			object: "migration_problem" as const,
			at: isoTimestamp(problem.at),
			step: problem.step,
			tool: problem.tool,
			problem: problem.problem,
			helped: problem.helped,
			minutes: problem.minutes,
		})),
		activity: Arr.map(log.activity, (line) => ({
			object: "migration_activity" as const,
			id: line.id,
			at: isoTimestamp(line.at),
			actor: line.actor,
			tone: line.tone,
			text: line.text,
			detail: line.detail,
		})),
	}
}

export const toMigrationSummary = (
	migration: MigrationRow,
	allParts: MigrationParts,
	retention: RetentionDaysBySignal,
	now: number,
): V2MigrationSummary => {
	const { parts, nextStep } = derive(migration, allParts, retention, now)
	const importedUsage = Arr.map(MIGRATION_HISTORY_SIGNALS, (signal) => {
		const files = Arr.filter(parts.files, (file) => file.signal === signal && file.imported > 0)
		return (
			usageOf(
				signal,
				{
					records: sumOf(files, (file) => file.imported),
					// The imported part of each group: cut and refused records are not billed.
					bytes: sumOf(files, (file) =>
						Num.multiply(file.bytes, Num.divideUnsafe(file.imported, file.records)),
					),
				},
				retention,
			) ?? 0
		)
	})
	return {
		object: "migration_summary",
		id: migration.id,
		created_at: isoTimestamp(migration.createdAt),
		finished_at: isoTimestampOrNull(migration.finishedAt),
		stopped_at: isoTimestampOrNull(migration.stoppedAt),
		// A tool the person left out is not one the organization moved from.
		tools: Arr.map(
			Arr.filter(parts.tools, (tool) => tool.state !== "skipped"),
			(tool) => ({ id: tool.tool, name: tool.name }),
		),
		next_step: nextStep,
		usage_usd: Num.sumAll(importedUsage),
		items_created: sumOf(
			Arr.filter(parts.items, (row) => row.state === "created"),
			(row) => row.count,
		),
	}
}

const ITEM_PAGES = {
	dashboard: "/dashboards",
	alert: "/alerts/rules",
	slo: "/alerts/slos",
	monitor: "/alerts/uptime",
} as const

export const toMigrationItem = (row: MigrationItemRow, appUrl: string): V2MigrationItem => {
	const page = row.kind === "issue" || row.kind === "other" ? null : ITEM_PAGES[row.kind]
	return {
		object: "migration_item",
		id: row.id,
		tool: row.tool,
		kind: row.kind,
		kind_name: row.kindName,
		source_id: row.sourceId,
		source_url: row.sourceUrl,
		name: row.name,
		detail: row.detail,
		state: row.state,
		reason: row.reason,
		maple_url:
			page === null || row.mapleId === null
				? null
				: `${appUrl}${page}/${encodeURIComponent(row.mapleId)}`,
		check_state: row.checkState,
		check:
			row.check === null
				? null
				: {
						expected: row.check.expected,
						actual: row.check.actual,
						summary: row.check.summary,
						note: row.check.note,
						parts: row.check.parts,
						from: isoTimestamp(row.check.fromMs),
						to: isoTimestamp(row.check.toMs),
						checked_at: isoTimestamp(row.check.checkedAt),
					},
	}
}
