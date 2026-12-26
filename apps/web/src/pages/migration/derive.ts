/** What the page works out from a migration: its trail, its progress, its totals and how often to look again. */
import type {
	V2Migration,
	V2MigrationHistory,
	V2MigrationItemCount,
	V2MigrationNextStep,
	V2MigrationService,
	V2MigrationUpdateParams,
} from "@maple/domain/http/v2"
import { MIGRATION_SIDEBAR_AFTER_MS, type MigrationItemKind } from "@maple/domain/migration/model"
import { countLabel } from "@maple/ui/lib/format"
import type { AnswerTrailStep } from "@maple/views/kit/AnswerTrail"
import { Array as Arr, DateTime, Duration, Number as Num, Option } from "effect"
import type { MigrationModel } from "./def"
import type { NavStatus } from "../../root/shell/nav"
import { KIND_LABEL, periodAmount, takenDays } from "./format"
import type { Difference, TrailStep } from "./messages"

const STEP_LABEL = {
	connect: "Connect",
	find: "Find tools",
	live: "Live data",
	history: "History",
	check: "Check",
} as const satisfies { readonly [Step in TrailStep]: string }

/** Neither finished nor stopped. */
export const isOpen = ({ finished_at, stopped_at }: V2Migration): boolean =>
	finished_at === null && stopped_at === null

export const plannedServices = (migration: V2Migration): ReadonlyArray<V2MigrationService> =>
	Arr.filter(migration.services, (service) => !service.skipped)

export const liveServices = (migration: V2Migration): ReadonlyArray<V2MigrationService> =>
	Arr.filter(plannedServices(migration), (service) => service.live_since !== null)

/** Fields that count items; the others say which ones. */
type CountField = Exclude<keyof V2MigrationItemCount, "tool" | "kind" | "kind_name">

/** One kind over all tools. */
export const countOf = (migration: V2Migration, kind: MigrationItemKind, field: CountField): number =>
	Num.sumAll(Arr.map(migration.item_counts, (count) => (count.kind === kind ? count[field] : 0)))

/** The kinds the tools have any of, in the order the page lists them. */
export const presentKinds = (migration: V2Migration): ReadonlyArray<MigrationItemKind> =>
	Arr.filter(
		["dashboard", "alert", "slo", "monitor", "issue", "other"] as const,
		(kind) => countOf(migration, kind, "found") > 0,
	)

/** The kinds Maple has: what is created there and has numbers to compare. An issue is only copied. */
export const setupKinds = (migration: V2Migration): ReadonlyArray<MigrationItemKind> =>
	Arr.filter(presentKinds(migration), (kind) => kind !== "issue" && kind !== "other")

export const cannotMoveTotal = (migration: V2Migration): number =>
	Num.sumAll(Arr.map(migration.item_counts, (count) => count.cannot_move))

export const isLeftOut = (migration: V2Migration, { tool }: V2MigrationHistory): boolean =>
	Arr.some(migration.tools, ({ id, state }) => id === tool && state === "skipped")

/** The rows to choose from: not those of a tool that was left out, unless some of it is in Maple. */
export const plannedHistory = (migration: V2Migration): ReadonlyArray<V2MigrationHistory> =>
	Arr.filter(
		migration.history,
		(row) => row.imported_records > 0 || (row.unavailable === null && !isLeftOut(migration, row)),
	)

/** The rows with history to import: the tool has some and a period is chosen. */
export const selectedHistory = (migration: V2Migration): ReadonlyArray<V2MigrationHistory> =>
	Arr.filter(migration.history, (row) => row.unavailable === null && row.days > 0)

/** The rows that add usage: selected, or already imported before the selection was lowered to nothing. */
export const billedHistory = (migration: V2Migration): ReadonlyArray<V2MigrationHistory> =>
	Arr.filter(
		migration.history,
		(row) => row.imported_records > 0 || (row.unavailable === null && row.days > 0),
	)

export type IssueRow = Readonly<{ tool: string; name: string; records: number | null }>

/** Errors come whole: there is no period to choose. */
export const issueRows = (migration: V2Migration): ReadonlyArray<IssueRow> =>
	Arr.flatMap(migration.tools, ({ id, name, state, signals }) =>
		Arr.flatMap(signals, ({ signal, unavailable, records }) =>
			signal === "issues" && unavailable === null && state !== "skipped" && records !== 0
				? [{ tool: id, name, records }]
				: [],
		),
	)

/** Whether the import has anything to bring. Without, the step is passed by itself. */
export const hasImport = (migration: V2Migration): boolean =>
	migration.import_approved_at !== null &&
	(billedHistory(migration).length > 0 || issueRows(migration).length > 0)

/** Nothing more is on its way. A service that goes live late can bring new days after the import was done. */
export const isImportOver = ({ import_state, next_step }: V2Migration): boolean =>
	import_state === "done" &&
	(next_step.step !== "history" || next_step.code === "service_silent" || next_step.turn === "done")

/** 0 to 1: the part of a row that these records are, or of what was sent, by the days it covers, while nobody has counted the row. */
const partOf = (row: V2MigrationHistory, records: number): number => {
	if (row.records !== null && row.records > 0) return Num.min(1, Num.divideUnsafe(records, row.records))
	return row.uploaded_records === 0
		? 0
		: Num.multiply(Num.divideUnsafe(records, row.uploaded_records), importedShare(row))
}

/** 0 to 1: the part that was not imported because Maple has it already. */
export const knownPart = (row: V2MigrationHistory): number => partOf(row, row.cut_records)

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

/** Usage of the history that is planned or in Maple. Unknown sizes count as nothing. */
export const usageOf = (migration: V2Migration): Readonly<{ total: number; hasUnknown: boolean }> => {
	const rows = billedHistory(migration)
	return {
		// What Maple has already is not imported, so it adds nothing.
		total: Num.sumAll(
			Arr.map(rows, (row) => Num.multiply(row.usage_usd ?? 0, Num.subtract(1, knownPart(row)))),
		),
		hasUnknown: Arr.some(rows, (row) => row.usage_usd === null),
	}
}

/** Whether more than one tool has this signal: then a row says whose it is, and one menu sets them all. */
export const isShared = (migration: V2Migration, row: V2MigrationHistory): boolean =>
	Arr.some(
		migration.history,
		(other) => other.signal === row.signal && other.tool !== row.tool && other.unavailable === null,
	)

/** Every step of the trail is done. A migration that was stopped before stays where it was. */
const isPastTrail = ({ next_step: { step, turn }, stopped_at }: V2Migration): boolean =>
	step === "remove" || (turn === "done" && stopped_at === null)

/** The steps this migration has. Without a scope yet, all of them. */
const stepsOf = ({ scope }: V2Migration): ReadonlyArray<TrailStep> =>
	Arr.filter(
		["connect", "find", "live", "history", "check"] as const,
		(step) => (step !== "live" || scope !== "history") && (step !== "history" || scope !== "live"),
	)

const answerOf = (migration: V2Migration, step: TrailStep): string => {
	switch (step) {
		case "connect":
			return migration.agent_name ?? "Agent connected"
		case "find":
			return countLabel(Arr.filter(migration.tools, (tool) => tool.state !== "skipped").length, "tool")
		case "live": {
			const live = liveServices(migration).length
			const planned = plannedServices(migration).length
			return live === planned
				? `${countLabel(live, "service")} live`
				: `${live} of ${countLabel(planned, "service")} live`
		}
		case "history":
			return hasImport(migration) ? "History imported" : "No history"
		case "check":
			return "Checked"
	}
}

/** Where the current step is among them; past the last one once nothing is left but the removal. */
const positionOf = (migration: V2Migration, steps: ReadonlyArray<TrailStep>): number =>
	isPastTrail(migration)
		? steps.length
		: Option.getOrElse(
				Arr.findFirstIndex(steps, (step) => step === migration.next_step.step),
				() => 0,
			)

/** The done step to show, or null for what happens now: also once the migration went back before it. */
export const openStepOf = (
	{ openStep }: Pick<MigrationModel, "openStep">,
	migration: V2Migration,
): TrailStep | null => {
	if (openStep === null || openStep.migrationId !== migration.id) return null
	const steps = stepsOf(migration)
	return Arr.contains(Arr.take(steps, positionOf(migration, steps)), openStep.step) ? openStep.step : null
}

/** The done steps beside the one that shows; `next` is null where what happens now follows. */
export const stepsBeside = (migration: V2Migration, open: TrailStep | null) => {
	const steps = stepsOf(migration)
	const done = Arr.take(steps, positionOf(migration, steps))
	const index = open === null ? done.length : done.indexOf(open)
	return {
		previous: done[Num.decrement(index)] ?? null,
		next: done[Num.increment(index)] ?? null,
	}
}

/** "Step 4 of 5: History", of the open step or the current one; null past the last one. */
export const stepPosition = (migration: V2Migration, open: TrailStep | null = null): string | null => {
	const steps = stepsOf(migration)
	const position = open === null ? positionOf(migration, steps) : steps.indexOf(open)
	const step = steps[position]
	return step === undefined
		? null
		: `Step ${Num.increment(position)} of ${steps.length}: ${STEP_LABEL[step]}`
}

/** The steps with what each done one ended in. */
export const trailSteps = (
	migration: V2Migration,
): ReadonlyArray<AnswerTrailStep<never> & Readonly<{ step: TrailStep }>> => {
	const steps = stepsOf(migration)
	const current = positionOf(migration, steps)
	return Arr.map(steps, (step, index) => {
		const label = STEP_LABEL[step]
		if (index < current) return { step, label, state: "done", answer: answerOf(migration, step) }
		if (index > current) return { step, label, state: "next" }
		return { step, label, state: migration.next_step.turn === "problem" ? "blocked" : "current" }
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
	// Everything is in Maple. Removing the old tools is up to them.
	if (code === "offer_removal") return { label: "Done", tone: "ok" }
	if (code === "merge_removal") return { label: "Optional", tone: "muted" }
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

/** The sidebar row's badge while a migration is open or was done less than a week ago, else null: no row. */
export const sidebarBadge = (migration: V2Migration | null, nowMs: number): NavStatus | null => {
	if (migration === null || migration.stopped_at !== null) return null
	const doneAt =
		migration.finished_at ??
		// It stays open so the old tools can be removed later.
		(migration.next_step.code === "offer_removal" ? migration.check_finished_at : null)
	return doneAt === null || isWithinSidebar(doneAt, nowMs)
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

/** What a tool's open row can show: what the migration lists itself, or a kind of its items. */
export type ToolTab = Readonly<{ id: string; label: string; count: number }> &
	Readonly<
		| { _tag: "Services" }
		| { _tag: "Data" }
		| { _tag: "Items"; kind: MigrationItemKind; kindName: string | null }
	>

/** Only what the agent reported about the tool. */
export const toolTabs = (migration: V2Migration, toolId: string): ReadonlyArray<ToolTab> => {
	const services = servicesOf(migration, toolId).length
	const signals = signalsOf(migration, toolId).length
	const items = Arr.filter(migration.item_counts, (count) => count.tool === toolId && count.found > 0)
	return [
		...(services === 0
			? []
			: [{ _tag: "Services", id: "services", label: "Services", count: services } as const]),
		...(signals === 0 ? [] : [{ _tag: "Data", id: "data", label: "Data", count: signals } as const]),
		...Arr.map(
			items,
			({ kind, kind_name: kindName, found }) =>
				({
					_tag: "Items",
					id: `${kind}/${kindName ?? ""}`,
					label: kindName ?? KIND_LABEL[kind],
					count: found,
					kind,
					kindName,
				}) as const,
		),
	]
}

/** The services that send to a tool today. */
export const servicesOf = (migration: V2Migration, toolId: string): ReadonlyArray<V2MigrationService> =>
	Arr.filter(migration.services, (service) => Arr.contains(service.tools, toolId))

export const signalsOf = (migration: V2Migration, toolId: string) =>
	Option.match(
		Arr.findFirst(migration.tools, ({ id }) => id === toolId),
		{ onNone: () => [], onSome: ({ signals }) => signals },
	)

export const isSameDifference = (left: Difference, right: Difference): boolean =>
	left.kind === right.kind && left.note === right.note
