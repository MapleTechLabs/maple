// The check: what each comparison with the old tool found, and when all of them are done. The numbers
// come from `apps/ai`; the domain decides whether they match.

import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb } from "@maple/db/client"
import {
	AlertRules,
	MigrationDays,
	MigrationItems,
	Migrations,
	MigrationServices,
	type MigrationItemRow,
	type MigrationRow,
} from "@maple/db/tables"
import type { V2Migration } from "@maple/domain/http/v2"
import { checkStateAfter, checkSummary } from "@maple/domain/migration/check"
import {
	MigrationConflictError,
	MigrationInvalidError,
	MIGRATION_LIVE_CHECK_MS,
	type MigrationCheckPart,
	type MigrationCheckState,
	type MigrationHistorySignal,
} from "@maple/domain/migration/model"
import { checkReadyAt, lastLiveAt, movingServices } from "@maple/domain/migration/next-step"
import { importedPeriodOf, sharedDataOf } from "@maple/domain/migration/shared-data"
import type { MigrationId, OrgId } from "@maple/primitives"
import { Array as Arr, DateTime, Effect, Number as Num, Option, Record as Rec } from "effect"
import { cleanLine } from "@maple/backend-core/text/clean-line"
import { LINKED_KINDS, type LinkedKind } from "./maple-objects"
import { namesOf, writeActivity } from "./migration-activity"
import { finishWhenDone } from "./migration-end"
import { counted } from "./migration-reports"
import { hasImportedHistory, isWaiting } from "./migration-view"

const ITEMS_NAMED = 10

const invalid = (message: string) => Effect.fail(new MigrationInvalidError({ message }))

export interface MigrationItemRef {
	readonly tool: string
	readonly kind: LinkedKind
	readonly sourceId: string
}

/** A created item and the Maple object that stands for it. */
export interface MigrationItemToCheck {
	readonly id: string
	readonly tool: string
	readonly kind: LinkedKind
	readonly name: string
	readonly mapleId: string
}

export interface MigrationComparison {
	readonly itemId: string
	/** The Maple object that was compared. The item may stand for another one by now. */
	readonly mapleId: string
	readonly fromMs: number
	readonly toMs: number
	readonly parts: ReadonlyArray<MigrationCheckPart>
	readonly note?: string | null | undefined
}

const isoAt = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms))

/**
 * Both tools need the same data before their numbers can be equal: the imported history and an hour of
 * live data of every service, or a day of it without history. Without live data it is the history alone.
 */
export const requireCheckMayStart = Effect.fnUntraced(function* (
	db: MapleDb,
	owner: Pick<MigrationRow, "orgId" | "id" | "scope" | "importState">,
	now: number,
) {
	if (owner.scope === "history") {
		if (owner.importState === "done") return
		return yield* new MigrationConflictError({
			message: "The history is not all in Maple yet. Compare it once the import is done.",
			migrationId: owner.id,
		})
	}
	const rows = yield* db.run(
		PG.from(MigrationServices)
			.select("service", "skipped", "liveSince")
			.where(($) => [$.orgId.eq(owner.orgId), $.migrationId.eq(owner.id)])
			.orderBy(["service", "asc"]),
	)
	const services = movingServices(rows)
	const refuse = (message: string) => new MigrationConflictError({ message, migrationId: owner.id })
	const uploadedDays = yield* db.run(
		PG.from(MigrationDays)
			.select("signal")
			.distinct()
			.where(($) => [$.orgId.eq(owner.orgId), $.migrationId.eq(owner.id), $.parts.isNotNull()]),
	)
	const hasHistory = hasImportedHistory(owner, uploadedDays)
	const startsAt = checkReadyAt({ services, hasImportedHistory: hasHistory })
	if (startsAt === null) {
		return yield* refuse("No live data has arrived in Maple yet, so there is nothing to compare.")
	}
	const silent = Arr.findFirst(services, (service) => service.liveSince === null)
	if (Option.isSome(silent)) {
		return yield* refuse(
			`${silent.value.service} sends nothing to Maple yet. Wait for its first data, or let the person leave it out.`,
		)
	}
	if (now < startsAt) {
		return yield* refuse(
			`The check can start at ${isoAt(startsAt)}: both tools need ${hasHistory ? "a full hour" : "a day"} of the same live data first.`,
		)
	}
})

export interface MigrationItemPeriod {
	readonly fromMs: number
	readonly toMs: number
	/** The data the item uses. Empty for one that uses none, such as a monitor. */
	readonly signals: ReadonlyArray<MigrationHistorySignal>
}

/**
 * Whether both tools hold what this item shows over the period. `checksLiveHour`: the period begins in
 * the imported history, which says nothing about the live data, so its last hour is compared as well.
 */
export const comparePeriodOf = (
	migration: Pick<V2Migration, "scope" | "import_state" | "services" | "history">,
	item: MigrationItemToCheck,
	{ fromMs, toMs, signals }: MigrationItemPeriod,
	now: number,
):
	| { readonly _tag: "ready"; readonly checksLiveHour: boolean }
	| { readonly _tag: "early"; readonly readyAt: number }
	| { readonly _tag: "refused"; readonly message: string } => {
	const live = Arr.map(
		Arr.filter(migration.services, (service) => !service.skipped),
		({ name, live_since }) => ({
			service: name,
			liveSince: live_since === null ? null : DateTime.toEpochMillis(DateTime.makeUnsafe(live_since)),
		}),
	)
	const liveAt = lastLiveAt(live)
	const history = migration.import_state === "done" ? migration.history : []
	if (migration.scope === "history") {
		const imported = importedPeriodOf(history, item.tool, signals)
		return imported !== null && (fromMs < imported.fromMs || toMs > imported.toMs)
			? {
					_tag: "refused",
					message: `The imported history of what "${item.name}" uses goes from ${isoAt(imported.fromMs)} to ${isoAt(imported.toMs)}. Compare a period within it.`,
				}
			: { _tag: "ready", checksLiveHour: false }
	}
	// The check needs live data to start, and a monitor uses no data.
	if (liveAt === null || signals.length === 0) return { _tag: "ready", checksLiveHour: false }
	const shared = sharedDataOf({ liveAt, history }, item.tool, signals)
	if (now < shared.readyAt) return { _tag: "early", readyAt: shared.readyAt }
	if (fromMs < shared.fromMs) {
		return {
			_tag: "refused",
			message: `Both tools hold the data of "${item.name}" only since ${isoAt(shared.fromMs)}. Send that, or the next full hour, as \`from\`.`,
		}
	}
	const checksLiveHour = fromMs < liveAt
	return checksLiveHour && Num.subtract(toMs, MIGRATION_LIVE_CHECK_MS) < liveAt
		? {
				_tag: "refused",
				message: `The last hour of the period has to be live data of every service, which began at ${isoAt(liveAt)}. Send the last full hour as \`to\`.`,
			}
		: { _tag: "ready", checksLiveHour }
}

const startCheck = Effect.fnUntraced(function* (
	db: MapleDb,
	owner: { readonly orgId: OrgId; readonly id: MigrationId },
	now: number,
) {
	const started = yield* db.run(
		PG.update(Migrations)
			.set({ checkStartedAt: now })
			.where(($) => [$.orgId.eq(owner.orgId), $.id.eq(owner.id), $.checkStartedAt.isNull()])
			.returning("id"),
	)
	if (started.length === 0) return
	yield* writeActivity(db, owner, "agent", now, [
		{ tone: "info", text: "Started to compare Maple with the old tools" },
	])
})

/** Notes when an item can be compared, and that the person gets an email then. The check has begun. */
export const writeCheckAfter = Effect.fnUntraced(function* (
	db: MapleDb,
	owner: { readonly orgId: OrgId; readonly id: MigrationId },
	itemId: string,
	readyAt: number,
	now: number,
) {
	yield* startCheck(db, owner, now)
	yield* db.run(
		PG.update(MigrationItems)
			.set({ checkAfter: readyAt })
			.where(($) => [$.orgId.eq(owner.orgId), $.migrationId.eq(owner.id), $.id.eq(itemId)]),
	)
	yield* db.run(
		PG.update(Migrations)
			.set({ checkEmailAt: null })
			.where(($) => [$.orgId.eq(owner.orgId), $.id.eq(owner.id)]),
	)
})

export const findItemToCheck = Effect.fnUntraced(function* (
	db: MapleDb,
	owner: { readonly orgId: OrgId; readonly id: MigrationId },
	ref: MigrationItemRef,
) {
	const rows = yield* db.run(
		PG.from(MigrationItems)
			.select()
			.where(($) => [
				$.orgId.eq(owner.orgId),
				$.migrationId.eq(owner.id),
				$.tool.eq(ref.tool),
				$.kind.eq(ref.kind),
				$.sourceId.eq(ref.sourceId),
			]),
	)
	const item = rows[0]
	if (item === undefined) {
		return yield* invalid(
			`This migration has no ${ref.kind} "${ref.sourceId}" of ${ref.tool}. Send tool, kind and source_id as you reported them with link_migration_items.`,
		)
	}
	if (item.state !== "created" || item.mapleId === null) {
		return yield* invalid(
			`"${item.name}" is ${item.state}, so there is nothing in Maple to compare. Create its equal and link it with link_migration_items first.`,
		)
	}
	return {
		id: item.id,
		tool: item.tool,
		kind: ref.kind,
		name: item.name,
		mapleId: item.mapleId,
	} satisfies MigrationItemToCheck
})

export const writeComparison = Effect.fnUntraced(function* (
	db: MapleDb,
	migration: MigrationRow,
	comparison: MigrationComparison,
	now: number,
) {
	if (migration.checkStartedAt === null) yield* requireCheckMayStart(db, migration, now)
	const rows = yield* db.run(
		PG.from(MigrationItems)
			.select()
			.where(($) => [
				$.orgId.eq(migration.orgId),
				$.migrationId.eq(migration.id),
				$.id.eq(comparison.itemId),
				$.mapleId.eq(comparison.mapleId),
			]),
	)
	const item = rows[0]
	if (item === undefined) {
		return yield* invalid("The item was linked to something else in the meantime. Compare it again.")
	}
	const parts = Arr.map(comparison.parts, (part) => ({
		...part,
		name: cleanLine(part.name) ?? "Unnamed",
		note: cleanLine(part.note),
	}))
	const only = parts.length === 1 ? parts[0] : undefined
	const changed = {
		checkState: checkStateAfter(item, parts),
		check: {
			expected: only?.expected ?? null,
			actual: only?.actual ?? null,
			summary: checkSummary(item.kind, parts),
			note: cleanLine(comparison.note),
			parts,
			fromMs: comparison.fromMs,
			toMs: comparison.toMs,
			// Names this comparison when a person accepts its difference, so no two may share it.
			// Linked anew since, the item has no check, and `updatedAt` is not before its last one.
			checkedAt: Num.max(now, Num.increment(item.check?.checkedAt ?? item.updatedAt)),
		},
		checkAfter: null,
		updatedAt: now,
	}
	yield* db.run(
		PG.update(MigrationItems)
			.set(changed)
			.where(($) => [$.orgId.eq(migration.orgId), $.id.eq(item.id)]),
	)
	yield* startCheck(db, migration, now)
	return { ...item, ...changed }
})

/** Items made in Maple whose check is in one of these states, the ones never compared first. */
export const selectItemsToCheck = (
	db: MapleDb,
	owner: { readonly orgId: OrgId; readonly id: MigrationId },
	states: ReadonlyArray<MigrationCheckState>,
	limit: number,
) =>
	db.run(
		PG.from(MigrationItems)
			.select()
			.where(($) => [
				$.orgId.eq(owner.orgId),
				$.migrationId.eq(owner.id),
				$.state.eq("created"),
				$.kind.in_(...Rec.keys(LINKED_KINDS)),
				$.checkState.in_(...states),
			])
			// `unchecked` sorts after `differs`.
			.orderBy(["checkState", "desc"], ["kind", "asc"], ["name", "asc"])
			.limit(limit),
	)

const describeItem = (item: MigrationItemRow) => `${item.kind} "${item.name}" (${item.tool} ${item.sourceId})`

export const writeCheckFinished = Effect.fnUntraced(function* (
	db: MapleDb,
	migration: MigrationRow,
	summary: string | null | undefined,
	now: number,
) {
	if (migration.checkFinishedAt !== null) return
	if (migration.checkStartedAt === null) yield* requireCheckMayStart(db, migration, now)
	const byState = yield* db.run(
		PG.from(MigrationItems)
			.select(($) => ({ checkState: $.checkState, count: PG.count() }))
			.where(($) => [
				$.orgId.eq(migration.orgId),
				$.migrationId.eq(migration.id),
				$.state.eq("created"),
				$.kind.in_(...Rec.keys(LINKED_KINDS)),
			])
			.groupBy("checkState"),
	)
	const inState = (state: MigrationCheckState) =>
		Option.match(
			Arr.findFirst(byState, (row) => row.checkState === state),
			{ onNone: () => 0, onSome: (row) => row.count },
		)
	const unchecked = inState("unchecked")
	if (unchecked > 0) {
		const named = yield* selectItemsToCheck(db, migration, ["unchecked"], ITEMS_NAMED)
		return yield* invalid(
			`${counted(unchecked, "item is", "items are")} not compared yet: ${Arr.join(Arr.map(named, describeItem), ", ")}${unchecked > ITEMS_NAMED ? " and more" : ""}. Compare each one with compare_migration_item first.`,
		)
	}
	yield* db.run(
		PG.update(Migrations)
			.set({ checkStartedAt: migration.checkStartedAt ?? now, checkFinishedAt: now })
			.where(($) => [$.orgId.eq(migration.orgId), $.id.eq(migration.id)]),
	)
	const differs = inState("differs")
	yield* writeActivity(db, migration, "agent", now, [
		{
			tone: differs === 0 ? "ok" : "warn",
			text: `Finished the check: ${inState("matches")} match, ${differs} differ, ${inState("accepted")} accepted`,
			detail: cleanLine(summary),
		},
	])
	yield* finishWhenDone(db, migration, "agent", now)
})

// Alerts

/** The alerts of `itemIds`, else every one that is ready, without those already on. */
export const findAlertsToTurnOn = Effect.fnUntraced(function* (
	db: MapleDb,
	owner: { readonly orgId: OrgId; readonly id: MigrationId },
	itemIds: ReadonlyArray<string> | undefined,
) {
	const rows = yield* db.run(
		PG.from(MigrationItems)
			.innerJoin(AlertRules, "rule", (item, rule) =>
				item.mapleId.eq(rule.id).and(item.orgId.eq(rule.orgId)),
			)
			.select(($) => ({
				id: $.id,
				name: $.name,
				checkState: $.checkState,
				ruleId: $.rule.id,
				enabled: $.rule.enabled,
			}))
			.where(($) => [
				$.orgId.eq(owner.orgId),
				$.migrationId.eq(owner.id),
				$.kind.eq("alert"),
				$.state.eq("created"),
			])
			.orderBy(["name", "asc"]),
	)
	/** The alert itself, or another old one that became the same rule. */
	const waitingFor = ({ ruleId }: { readonly ruleId: string }) =>
		Arr.findFirst(rows, (row) => row.ruleId === ruleId && isWaiting(row))
	if (itemIds === undefined) {
		return Arr.filter(rows, (row) => !row.enabled && Option.isNone(waitingFor(row)))
	}
	const wanted = yield* Effect.forEach(Arr.dedupe(itemIds), (id) =>
		Option.match(
			Arr.findFirst(rows, (row) => row.id === id),
			{
				onNone: () => invalid("One of these is no alert that was created in this migration."),
				onSome: (row) =>
					Option.match(waitingFor(row), {
						onNone: () => Effect.succeed(row),
						onSome: ({ name, checkState }) =>
							invalid(
								`"${name}" ${checkState === "differs" ? "differs from its original. Accept the difference first." : "was not compared with its original yet."}`,
							),
					}),
			},
		),
	)
	return Arr.filter(wanted, (row) => !row.enabled)
})

/**
 * Notes what a person turned on. `isDecided`: that was their whole choice, so the rest is not asked
 * about again. Before the check is done more alerts may still match, so then it is asked again.
 */
export const writeAlertsTurnedOn = Effect.fnUntraced(function* (
	db: MapleDb,
	migration: { readonly orgId: OrgId; readonly id: MigrationId },
	{ names, isDecided }: { readonly names: ReadonlyArray<string>; readonly isDecided: boolean },
	now: number,
) {
	const decided = isDecided
		? yield* db.run(
				PG.update(Migrations)
					.set({ alertsDecidedAt: now })
					.where(($) => [
						$.orgId.eq(migration.orgId),
						$.id.eq(migration.id),
						$.checkFinishedAt.isNotNull(),
						$.alertsDecidedAt.isNull(),
						$.finishedAt.isNull(),
						$.stoppedAt.isNull(),
					])
					.returning("id"),
			)
		: []
	if (names.length === 0 && decided.length === 0) return
	yield* writeActivity(db, migration, "person", now, [
		names.length === 0
			? { tone: "info", text: "Turned on no more alerts" }
			: {
					tone: "ok",
					text: `Turned on ${counted(names.length, "alert", "alerts")}`,
					detail: namesOf(names),
				},
	])
	yield* finishWhenDone(db, migration, "person", now)
})
