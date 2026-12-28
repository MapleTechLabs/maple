// What the import may take now, from the facts in the tables. No reads and no clock of its own.

import type { MigrationRow, MigrationServiceRow, MigrationToolRow } from "@maple/db/tables"
import { daysOfRange, historyEndsOf, historyRangeOf, utcDayOf } from "@maple/domain/migration/history-range"
import {
	keptHistoryDays,
	MIGRATION_DAY_MS,
	type MigrationFileSignal,
	type MigrationFileState,
} from "@maple/domain/migration/model"
import { firstLiveAt, movingServices, offersHistory } from "@maple/domain/migration/next-step"
import type { RetentionDaysBySignal } from "@maple/domain/retention"
import { Array as Arr, Number as Num, Option, Order } from "effect"

/** One day of one signal of one tool: what an import takes as a whole. */
export interface ImportDay {
	readonly tool: string
	readonly signal: MigrationFileSignal
	readonly day: string
}

export interface ImportFacts {
	readonly migration: Pick<MigrationRow, "history" | "readFinishedAt" | "scope" | "importApprovedAt">
	readonly tools: ReadonlyArray<Pick<MigrationToolRow, "tool" | "state" | "signals">>
	readonly services: ReadonlyArray<Pick<MigrationServiceRow, "service" | "skipped" | "liveSince">>
	/** Days the agent has sent completely. */
	readonly completeDays: ReadonlyArray<ImportDay>
	/** Days with files that are not imported, by the state of those files. */
	readonly pending: ReadonlyArray<ImportDay & { readonly state: MigrationFileState }>
	readonly retention: RetentionDaysBySignal
	readonly now: number
}

export interface ImportPlan {
	/** In the order to import them. */
	readonly importable: ReadonlyArray<ImportDay>
	/** Days nobody wants anymore: a tool left out, a day outside the range, or issues sent anew since. */
	readonly unwanted: ReadonlyArray<ImportDay>
	/** Every day of the range is here and imported. */
	readonly isComplete: boolean
}

export const keyOf = (day: ImportDay) => `${day.tool} ${day.signal} ${day.day}`

/** The day that was begun first, then the newest. Issues last. */
const inOrder = Order.combineAll<ImportFacts["pending"][number]>([
	Order.mapInput(Order.Boolean, (file) => file.state !== "importing"),
	Order.mapInput(Order.Boolean, (file) => file.signal === "issues"),
	Order.mapInput(Order.flip(Order.String), (file) => file.day),
	Order.mapInput(Order.String, (file) => `${file.signal} ${file.tool}`),
])

/** Each day once, at the place it was first seen at. */
const daysOf = (pending: ImportFacts["pending"]): ReadonlyArray<ImportDay> =>
	Arr.fromIterable(
		new Map(
			Arr.map(Arr.sort(pending, inOrder), ({ tool, signal, day }) => [
				keyOf({ tool, signal, day }),
				{ tool, signal, day },
			]),
		).values(),
	)

export const planImport = (facts: ImportFacts): ImportPlan => {
	const { migration, now } = facts
	const moving = historyEndsOf(migration, movingServices(facts.services))
	const firstLive = firstLiveAt(moving)
	if (migration.importApprovedAt === null) {
		// Nobody is asked to start an import of nothing.
		const isComplete =
			migration.readFinishedAt !== null &&
			(migration.scope === "history" || (migration.scope === "both" && firstLive !== null)) &&
			!Arr.some(facts.tools, offersHistory)
		// Days sent before the person chose live data only, or left the tool out.
		const isUnwanted = (day: ImportDay) =>
			isComplete ||
			migration.scope === "live" ||
			Arr.some(facts.tools, (tool) => tool.tool === day.tool && tool.state === "skipped")
		return { importable: [], unwanted: daysOf(Arr.filter(facts.pending, isUnwanted)), isComplete }
	}
	// Until live data arrives there is no end to import up to.
	if (firstLive === null) return { importable: [], unwanted: [], isComplete: false }

	const rangeOf = (tool: ImportFacts["tools"][number], signal: MigrationFileSignal) =>
		signal === "issues"
			? null
			: historyRangeOf(
					moving,
					{
						selected: migration.history[signal],
						available: Option.match(
							Arr.findFirst(tool.signals, (reported) => reported.signal === signal),
							{ onNone: () => null, onSome: (reported) => reported.days },
						),
						kept: keptHistoryDays(signal, facts.retention),
					},
					now,
				)
	const complete = new Set(Arr.map(facts.completeDays, keyOf))
	const isComplete = (day: ImportDay) => complete.has(keyOf(day))

	/** Issues are sent whole each time, so a later upload that is complete replaces the ones before. */
	const issuesVerdictOf = (day: ImportDay): "import" | "wait" | "unwanted" => {
		const isReplaced = Arr.some(
			facts.completeDays,
			(other) => other.tool === day.tool && other.signal === "issues" && other.day > day.day,
		)
		if (isReplaced) return "unwanted"
		if (isComplete(day)) return "import"
		return day.day < utcDayOf(Num.subtract(now, MIGRATION_DAY_MS)) ? "unwanted" : "wait"
	}

	const verdictOf = (day: ImportDay): "import" | "wait" | "unwanted" => {
		const found = Arr.findFirst(facts.tools, (candidate) => candidate.tool === day.tool)
		if (Option.isNone(found) || found.value.state === "skipped") return "unwanted"
		const tool = found.value
		if (day.signal === "issues") return issuesVerdictOf(day)
		const range = rangeOf(tool, day.signal)
		if (range === null) return "unwanted"
		if (day.day < range.fromDay) return "unwanted"
		if (day.day > range.toDay) return range.settled ? "unwanted" : "wait"
		// From the day of the switch on, services may still go live and end their history there.
		const isBeforeSwitch = day.day < utcDayOf(firstLive)
		return isComplete(day) && (isBeforeSwitch || range.settled) ? "import" : "wait"
	}

	const judged = Arr.map(daysOf(facts.pending), (day) => ({ day, verdict: verdictOf(day) }))
	const inVerdict = (verdict: "import" | "wait" | "unwanted") =>
		Arr.map(
			Arr.filter(judged, (entry) => entry.verdict === verdict),
			(entry) => entry.day,
		)

	const isToolComplete = (tool: ImportFacts["tools"][number]) =>
		tool.state === "skipped" ||
		(tool.state === "read" &&
			Arr.every(tool.signals, ({ signal, unavailable }) => {
				if (signal === "issues" && unavailable === null) {
					return Arr.some(
						facts.completeDays,
						(day) => day.tool === tool.tool && day.signal === "issues",
					)
				}
				const range = unavailable === null ? rangeOf(tool, signal) : null
				return (
					range === null ||
					(range.settled &&
						Arr.every(daysOfRange(range), (day) => isComplete({ tool: tool.tool, signal, day })))
				)
			}))
	return {
		importable: inVerdict("import"),
		unwanted: inVerdict("unwanted"),
		isComplete:
			migration.readFinishedAt !== null &&
			inVerdict("import").length === 0 &&
			inVerdict("wait").length === 0 &&
			Arr.every(facts.tools, isToolComplete),
	}
}
