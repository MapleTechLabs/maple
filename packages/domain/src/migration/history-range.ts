// Which days of history an import takes. It ends where a service's live data begins, so only the days
// around the switch depend on the services: everything older can be uploaded and imported before.

import { Array as Arr, DateTime, Number as Num, Option } from "effect"
import {
	MIGRATION_DAY_MS,
	MIGRATION_LATE_RECORDS_MS,
	MIGRATION_SERVICE_SILENT_MS,
	type MigrationScope,
} from "./model"
import { firstLiveAt, type MigrationFacts } from "./next-step"

export interface MigrationHistoryRange {
	/** UTC days, both included. */
	readonly fromDay: string
	readonly toDay: string
	/** Every service is live, or has had its time: `toDay` no longer moves. */
	readonly settled: boolean
}

export const utcDayOf = (epochMs: number): string => DateTime.formatIsoDateUtc(DateTime.makeUnsafe(epochMs))

const startOfUtcDay = (epochMs: number): number =>
	DateTime.toEpochMillis(DateTime.makeUnsafe(`${utcDayOf(epochMs)}T00:00:00Z`))

/**
 * What ends the history: the live data of each service. Without live data to come it is the day the
 * person started the import, so the last full day before that is the last one imported.
 */
export const historyEndsOf = (
	migration: { readonly scope: MigrationScope | null; readonly importApprovedAt: number | null },
	services: MigrationFacts["services"],
): MigrationFacts["services"] =>
	migration.scope !== "history"
		? services
		: [
				{
					service: "history",
					liveSince:
						migration.importApprovedAt === null
							? null
							: Num.decrement(startOfUtcDay(migration.importApprovedAt)),
				},
			]

/** The days to import, or null when none are selected, the tool has none or Maple would delete them all. */
export const historyRangeOf = (
	services: MigrationFacts["services"],
	days: {
		readonly selected: number
		readonly available: number | null
		/** What Maple keeps (`keptHistoryDays`): older days would be deleted right away. */
		readonly kept: number
	},
	now: number,
): MigrationHistoryRange | null => {
	const count = Num.min(Num.min(days.selected, days.kept), days.available ?? days.selected)
	if (count <= 0) return null
	const firstLive = firstLiveAt(services)
	// Imported data expires like live data, so the days Maple keeps count from now, not from the switch.
	const start = Num.max(
		// From the moment after the last one that is imported, so a full last day counts as one day.
		Num.subtract(
			firstLive === null ? now : Num.increment(firstLive),
			Num.multiply(count, MIGRATION_DAY_MS),
		),
		Num.subtract(now, Num.multiply(days.kept, MIGRATION_DAY_MS)),
	)
	const live = Arr.getSomes(Arr.map(services, (service) => Option.fromNullOr(service.liveSince)))
	const settled =
		firstLive !== null &&
		(live.length === services.length || Num.subtract(now, firstLive) > MIGRATION_SERVICE_SILENT_MS)
	// Until then today still grows in the old tool, so the last full day is the end.
	const end =
		settled && Arr.isReadonlyArrayNonEmpty(live)
			? Arr.max(live, Num.Order)
			: Num.subtract(now, MIGRATION_DAY_MS)
	return start > end ? null : { fromDay: utcDayOf(start), toDay: utcDayOf(end), settled }
}

/**
 * When the agent can send a day of the range: a while after it is over. The day of the switch only
 * matters up to the last service's first live data. The runner (`run.mjs`) waits by the same rule.
 */
export const daySendableAt = (
	services: MigrationFacts["services"],
	range: MigrationHistoryRange,
	day: string,
): number => {
	const live = Arr.getSomes(Arr.map(services, (service) => Option.fromNullOr(service.liveSince)))
	const isLastDay = range.settled && day === range.toDay && live.length === services.length
	const over =
		isLastDay && Arr.isReadonlyArrayNonEmpty(live)
			? Arr.max(live, Num.Order)
			: Num.sum(DateTime.toEpochMillis(DateTime.makeUnsafe(`${day}T00:00:00Z`)), MIGRATION_DAY_MS)
	return Num.sum(over, MIGRATION_LATE_RECORDS_MS)
}

/** Each day of the range, oldest first. */
export const daysOfRange = (range: MigrationHistoryRange): ReadonlyArray<string> => {
	const from = DateTime.toEpochMillis(DateTime.makeUnsafe(`${range.fromDay}T00:00:00Z`))
	const to = DateTime.toEpochMillis(DateTime.makeUnsafe(`${range.toDay}T00:00:00Z`))
	if (to < from) return []
	const count = Num.sum(Num.round(Num.divideUnsafe(Num.subtract(to, from), MIGRATION_DAY_MS), 0), 1)
	return Arr.makeBy(count, (index) => utcDayOf(Num.sum(from, Num.multiply(index, MIGRATION_DAY_MS))))
}
