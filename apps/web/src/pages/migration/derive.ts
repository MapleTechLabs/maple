/** What the page works out from a migration: its trail, its progress, its totals and how often to look again. */
import type {
	V2Migration,
	V2MigrationHistory,
	V2MigrationItemCount,
	V2MigrationNextStep,
	V2MigrationService,
	V2MigrationUpdateParams,
} from "@maple/domain/http/v2"
import {
	MIGRATION_SIDEBAR_AFTER_MS,
	MIGRATION_STEPS,
	type MigrationItemKind,
	type MigrationStep,
} from "@maple/domain/migration/model"
import { countLabel } from "@maple/ui/lib/format"
import type { AnswerTrailStep } from "@maple/views/kit/AnswerTrail"
import { Array as Arr, DateTime, Duration, Number as Num, Option, String as Str } from "effect"
import type { MigrationModel } from "./def"
import type { NavStatus } from "../../root/shell/nav"
import { listOf, periodAmount, pullRequestNumber, SIGNAL_LABEL, takenDays, toolNameOf } from "./format"

/** Where a migration stands before there is one: the prompt has not been copied. */
export const FIRST_STEP: V2MigrationNextStep = {
	step: "connect",
	turn: "person",
	code: "copy_prompt",
	subject: null,
	until: null,
}

export const STEP_LABEL = {
	connect: "Connect",
	find: "Find tools",
	plan: "Plan and merge",
	import: "Import history",
	check: "Check",
	remove: "Remove old tools",
} as const satisfies { readonly [Step in MigrationStep]: string }

/** Neither finished nor stopped. */
export const isOpen = ({ finished_at, stopped_at }: V2Migration): boolean =>
	finished_at === null && stopped_at === null

export const plannedServices = (migration: V2Migration): ReadonlyArray<V2MigrationService> =>
	Arr.filter(migration.services, (service) => !service.skipped)

export const liveServices = (migration: V2Migration): ReadonlyArray<V2MigrationService> =>
	Arr.filter(plannedServices(migration), (service) => service.live_since !== null)

export type ItemTotals = Readonly<
	Record<Exclude<keyof V2MigrationItemCount, "tool" | "kind">, number> & {
		/** Matches its original, or a person said the difference is fine. */
		settled: number
	}
>

const sumOf = (
	counts: ReadonlyArray<V2MigrationItemCount>,
	field: Exclude<keyof V2MigrationItemCount, "tool" | "kind">,
) => Num.sumAll(Arr.map(counts, (count) => count[field]))

/** One kind over all tools. */
export const itemTotals = (migration: V2Migration, kind: MigrationItemKind): ItemTotals => {
	const counts = Arr.filter(migration.item_counts, (count) => count.kind === kind)
	const matches = sumOf(counts, "matches")
	const accepted = sumOf(counts, "accepted")
	return {
		found: sumOf(counts, "found"),
		created: sumOf(counts, "created"),
		cannot_move: sumOf(counts, "cannot_move"),
		stays: sumOf(counts, "stays"),
		skipped: sumOf(counts, "skipped"),
		matches,
		differs: sumOf(counts, "differs"),
		accepted,
		settled: Num.sum(matches, accepted),
	}
}

/** Neither created nor left where they are for a reason. */
export const notMoved = ({ found, created, cannot_move, stays, skipped }: ItemTotals): number =>
	Num.subtract(found, Num.sumAll([created, cannot_move, stays, skipped]))

/** The kinds the tools have any of, in the order the page lists them. */
export const presentKinds = (migration: V2Migration): ReadonlyArray<MigrationItemKind> =>
	Arr.filter(
		["dashboard", "alert", "slo", "monitor", "issue", "other"] as const,
		(kind) => itemTotals(migration, kind).found > 0,
	)

/** The kinds Maple has: what is created there and has numbers to compare. An issue is only copied. */
export const setupKinds = (migration: V2Migration): ReadonlyArray<MigrationItemKind> =>
	Arr.filter(presentKinds(migration), (kind) => kind !== "issue" && kind !== "other")

/** Issues to expect. They come with the import, so until then only the tools' own counts know them. */
export const expectedIssues = (migration: V2Migration): number => {
	const tools = Arr.filter(migration.tools, (tool) => tool.state !== "skipped")
	const signals = Arr.flatMap(tools, (tool) => tool.signals)
	const counted = Arr.map(signals, ({ signal, unavailable, records }) =>
		signal === "issues" && unavailable === null ? (records ?? 0) : 0,
	)
	return Num.max(itemTotals(migration, "issue").found, Num.sumAll(counted))
}

/** What stays in each tool, since Maple has no such product. */
export const staysByTool = (migration: V2Migration) =>
	Arr.filter(
		Arr.map(migration.tools, (tool) => ({
			tool,
			count: Num.sumAll(
				Arr.map(migration.item_counts, (count) => (count.tool === tool.id ? count.stays : 0)),
			),
		})),
		({ count }) => count > 0,
	)

export const cannotMoveTotal = (migration: V2Migration): number =>
	Num.sumAll(Arr.map(migration.item_counts, (count) => count.cannot_move))

export const isLeftOut = (migration: V2Migration, { tool }: V2MigrationHistory): boolean =>
	Arr.some(migration.tools, ({ id, state }) => id === tool && state === "skipped")

/** The plan's rows of history: not those of a tool that was left out, unless some of it is in Maple. */
export const plannedHistory = (migration: V2Migration): ReadonlyArray<V2MigrationHistory> =>
	Arr.filter(migration.history, (row) => row.imported_records > 0 || !isLeftOut(migration, row))

/** The rows with history to import: the tool has some and a period is chosen. */
export const selectedHistory = (migration: V2Migration): ReadonlyArray<V2MigrationHistory> =>
	Arr.filter(migration.history, (row) => row.unavailable === null && row.days > 0)

/** The rows that add usage: selected, or already imported before the selection was lowered to nothing. */
export const billedHistory = (migration: V2Migration): ReadonlyArray<V2MigrationHistory> =>
	Arr.filter(
		migration.history,
		(row) => row.imported_records > 0 || (row.unavailable === null && row.days > 0),
	)

/** "logs", or "Datadog logs" when more than one tool has history to import. */
export const historyName = (migration: V2Migration, row: V2MigrationHistory): string => {
	const signal = Str.toLowerCase(SIGNAL_LABEL[row.signal])
	const isOnlyTool = Arr.every(selectedHistory(migration), (other) => other.tool === row.tool)
	return isOnlyTool ? signal : `${toolNameOf(migration, row.tool)} ${signal}`
}

/** Nothing more is on its way. A service that goes live late can bring new days after the import was done. */
export const isImportOver = ({ import_state, next_step }: V2Migration): boolean =>
	import_state === "done" &&
	(next_step.step !== "import" || next_step.code === "service_silent" || next_step.turn === "done")

/** 0 to 1: the part of a row that these records are, or of what was sent, by the days it covers, while nobody has counted the row. */
const partOf = (row: V2MigrationHistory, records: number): number => {
	if (row.records !== null && row.records > 0) return Num.min(1, Num.divideUnsafe(records, row.records))
	return row.uploaded_records === 0
		? 0
		: Num.multiply(Num.divideUnsafe(records, row.uploaded_records), importedShare(row))
}

/** 0 to 1: the part of a row that is in Maple by import. */
export const importedPart = (row: V2MigrationHistory): number => partOf(row, row.imported_records)

/** 0 to 1: the part that was not imported because Maple has it already. */
export const knownPart = (row: V2MigrationHistory): number => partOf(row, row.cut_records)

/** The figures of what is imported so far. */
export const importedFigures = (row: V2MigrationHistory) => {
	const part = importedPart(row)
	return {
		records: row.imported_records,
		bytes: row.bytes === null ? null : Num.multiply(row.bytes, part),
		usageUsd: row.usage_usd === null ? null : Num.multiply(row.usage_usd, part),
	}
}

/** 0 to 1: what is done of a row's records, or of its days while nobody has counted them. */
export const importedShare = (row: V2MigrationHistory): number => {
	const settled = Num.sumAll([row.imported_records, row.cut_records, row.refused_records])
	const part =
		row.records !== null && row.records > 0
			? Num.divideUnsafe(settled, row.records)
			: row.days === 0
				? 0
				: Num.divideUnsafe(row.uploaded_days, row.days)
	return Num.min(1, part)
}

/** 0 to 1 over all signals: each counts by its days, so a small signal does not finish the bar early. */
export const importProgress = (migration: V2Migration): number => {
	const rows = selectedHistory(migration)
	const days = Num.sumAll(Arr.map(rows, (row) => row.days))
	return days === 0
		? 0
		: Num.divideUnsafe(
				Num.sumAll(Arr.map(rows, (row) => Num.multiply(importedShare(row), row.days))),
				days,
			)
}

/** The bar under the current step, or null where there is nothing to measure. */
export const stepProgress = (migration: V2Migration): number | null => {
	switch (migration.next_step.code) {
		case "uploading":
		case "waiting_for_last_day":
		case "importing":
			return importProgress(migration)
		case "services_going_live": {
			const services = plannedServices(migration).length
			return services === 0 ? null : Num.divideUnsafe(liveServices(migration).length, services)
		}
		default:
			return null
	}
}

/** The prompt to copy by hand, until the migration moved on: then its code is used or expired. */
export const openPrompt = (
	{ prompt, promptFor }: Pick<MigrationModel, "prompt" | "promptFor">,
	migration: V2Migration | null,
): string | null =>
	migration === null ||
	(migration.id === promptFor?.migrationId && migration.next_step.code === promptFor.code)
		? prompt
		: null

/** Usage of the history that is planned or in Maple, or `soFar` of what is imported. Unknown sizes count as nothing. */
export const usageOf = (
	migration: V2Migration,
): Readonly<{ soFar: number; isSoFarKnown: boolean; total: number; hasUnknown: boolean }> => {
	const rows = billedHistory(migration)
	return {
		isSoFarKnown: Arr.every(rows, (row) => row.imported_records === 0 || row.usage_usd !== null),
		soFar: Num.sumAll(Arr.map(rows, (row) => importedFigures(row).usageUsd ?? 0)),
		// What Maple has already is not imported, so it adds nothing.
		total: Num.sumAll(
			Arr.map(rows, (row) => Num.multiply(row.usage_usd ?? 0, Num.subtract(1, knownPart(row)))),
		),
		hasUnknown: Arr.some(rows, (row) => row.usage_usd === null),
	}
}

/** "logs, traces and metrics" of one tool. */
export const signalNames = (rows: ReadonlyArray<V2MigrationHistory>): string =>
	listOf(Arr.map(rows, (row) => Str.toLowerCase(SIGNAL_LABEL[row.signal])))

/** The rows of each tool that has any. */
export const byTool = (migration: V2Migration, rows: ReadonlyArray<V2MigrationHistory>) =>
	Arr.filter(
		Arr.map(migration.tools, (tool) => ({
			tool,
			rows: Arr.filter(rows, (row) => row.tool === tool.id),
		})),
		(entry) => entry.rows.length > 0,
	)

/** Whether more than one tool has this signal: then a row says whose it is, and one menu sets them all. */
export const isShared = (migration: V2Migration, row: V2MigrationHistory): boolean =>
	Arr.some(
		migration.history,
		(other) => other.signal === row.signal && other.tool !== row.tool && other.unavailable === null,
	)

const mergedAnswer = (migration: V2Migration, purpose: "send" | "remove"): string | null =>
	Option.match(
		Arr.findLast(
			migration.pull_requests,
			(entry) => entry.purpose === purpose && entry.state === "merged",
		),
		{
			onNone: () => null,
			onSome: (entry) => {
				const number = pullRequestNumber(entry.url)
				return number === null ? "Merged" : `${number} merged`
			},
		},
	)

const answerOf = (migration: V2Migration, step: MigrationStep): string | null => {
	switch (step) {
		case "connect":
			return migration.agent_name ?? "Agent connected"
		case "find":
			return countLabel(Arr.filter(migration.tools, (tool) => tool.state !== "skipped").length, "tool")
		case "plan":
			return mergedAnswer(migration, "send")
		case "import":
			return migration.import_finished_at === null ? null : "History imported"
		case "check":
			return migration.check_finished_at === null ? null : "Checked"
		case "remove":
			return mergedAnswer(migration, "remove") ?? "Old tools kept"
	}
}

const positionOf = (step: MigrationStep): number =>
	Option.getOrElse(
		Arr.findFirstIndex(MIGRATION_STEPS, (entry) => entry === step),
		() => 0,
	)

/** "Step 4 of 6", where the trail has no room. */
export const stepPosition = (step: MigrationStep): string =>
	`Step ${Num.increment(positionOf(step))} of ${MIGRATION_STEPS.length}: ${STEP_LABEL[step]}`

/** The steps with what each done one ended in. */
export const trailSteps = (migration: V2Migration): ReadonlyArray<AnswerTrailStep<never>> => {
	const current = positionOf(migration.next_step.step)
	const isFinished = migration.next_step.code === "finished"
	return Arr.map(MIGRATION_STEPS, (step, index) => {
		if (index < current || isFinished)
			return { label: STEP_LABEL[step], state: "done", answer: answerOf(migration, step) }
		if (index > current) return { label: STEP_LABEL[step], state: "next" }
		return {
			label: STEP_LABEL[step],
			state: migration.next_step.turn === "problem" ? "blocked" : "current",
		}
	})
}

/** How often to read again: seconds while something runs, slower while it waits for a person, never when over. */
export const pollEvery = (next: V2MigrationNextStep | null): Duration.Duration | null => {
	if (next === null || next.turn === "done") return null
	return next.turn === "agent" || next.turn === "maple" || next.code === "waiting_for_agent"
		? Duration.seconds(5)
		: Duration.seconds(20)
}

const isWithinSidebar = (endedAt: string, nowMs: number): boolean =>
	Num.subtract(nowMs, DateTime.toEpochMillis(DateTime.makeUnsafe(endedAt))) < MIGRATION_SIDEBAR_AFTER_MS

const percentLabel = (share: number): string => `${Num.round(Num.multiply(share, 100), 0)}%`

/** Whose turn it is, in a word or as the progress while something runs. */
export const turnBadge = ({ turn, code }: V2MigrationNextStep, progress: number | null): NavStatus => {
	if (code === "offer_removal" || code === "merge_removal") return { label: "Optional", tone: "muted" }
	switch (turn) {
		case "person":
			return { label: "Your turn", tone: "live" }
		case "problem":
			return { label: "Needs a fix", tone: "warn" }
		case "wait":
			return { label: "Waiting", tone: "muted" }
		case "agent":
		case "maple":
			if (code === "checking") return { label: "Checking", tone: "done" }
			return progress === null
				? { label: "Working", tone: "done" }
				: { label: percentLabel(progress), tone: "done" }
		case "done":
			return { label: "Done", tone: "ok" }
	}
}

/** The sidebar row's badge while a migration is open or ended less than a week ago, else null: no row. */
export const sidebarBadge = (migration: V2Migration | null, nowMs: number): NavStatus | null => {
	if (migration === null) return null
	if (migration.stopped_at !== null) return null
	return migration.finished_at === null || isWithinSidebar(migration.finished_at, nowMs)
		? turnBadge(migration.next_step, stepProgress(migration))
		: null
}

/** The migration as a change of the periods will leave it, shown until the API answers. */
export const withPeriods = (migration: V2Migration, change: V2MigrationUpdateParams): V2Migration => ({
	...migration,
	history_selection: { ...migration.history_selection, ...change.history_selection },
	history: Arr.map(migration.history, (row) => {
		const days = change.history_selection?.[row.signal]
		if (days === undefined) return row
		// What is imported keeps its figures. Only the API knows how much of it a shorter period holds.
		if (row.imported_records > 0) return { ...row, selected_days: days, days: takenDays(row, days) }
		const amount = periodAmount(migration, row, days)
		return {
			...row,
			selected_days: days,
			days: takenDays(row, days),
			records: amount.records,
			bytes: amount.bytes,
			usage_usd: amount.usageUsd,
		}
	}),
})
