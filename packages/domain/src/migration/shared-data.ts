// Since when an item of the check can be compared: from there on both tools hold all the data it uses.

import { Array as Arr, DateTime, Number as Num, Option } from "effect"
import { MIGRATION_DAY_MS, type MigrationHistorySignal, type MigrationImportState } from "./model"
import { comparableAt } from "./next-step"

export interface MigrationSharedData {
	readonly fromMs: number
	/** When enough of it is there to compare. */
	readonly readyAt: number
	/** All of the item's data was imported too, so a period may begin before the live data. */
	readonly hasHistory: boolean
}

interface HistoryRow {
	readonly tool: string
	readonly signal: MigrationHistorySignal
	readonly from_day: string | null
	readonly to_day: string | null
	readonly days: number
	readonly uploaded_days: number
}

const startOfDay = (day: string) => DateTime.toEpochMillis(DateTime.makeUnsafe(`${day}T00:00:00Z`))

/** A signal's imported history. The item's own tool first: its data is what it showed. */
const importedRow = (
	history: ReadonlyArray<HistoryRow>,
	tool: string,
	signal: MigrationHistorySignal,
): Option.Option<{ readonly fromMs: number; readonly toMs: number }> => {
	const imported = Arr.filter(
		history,
		(row) => row.signal === signal && row.days > 0 && row.uploaded_days >= row.days,
	)
	return Arr.findFirst(imported, (row) => row.tool === tool).pipe(
		Option.orElse(() => Arr.head(imported)),
		Option.flatMap(({ from_day, to_day }) =>
			from_day === null || to_day === null
				? Option.none()
				: Option.some({
						fromMs: startOfDay(from_day),
						toMs: Num.sum(startOfDay(to_day), MIGRATION_DAY_MS),
					}),
		),
	)
}

/** The days on which all the imported data an item uses is there. Null when none of it was imported. */
export const importedPeriodOf = (
	history: ReadonlyArray<HistoryRow>,
	tool: string,
	signals: ReadonlyArray<MigrationHistorySignal>,
): { readonly fromMs: number; readonly toMs: number } | null => {
	const rows = Arr.getSomes(Arr.map(signals, (signal) => importedRow(history, tool, signal)))
	return Arr.isReadonlyArrayNonEmpty(rows)
		? {
				fromMs: Arr.max(
					Arr.map(rows, (row) => row.fromMs),
					Num.Order,
				),
				toMs: Arr.min(
					Arr.map(rows, (row) => row.toMs),
					Num.Order,
				),
			}
		: null
}

/** `history` is empty until the import is done. `liveAt` is when the last service went live. */
export const sharedDataOf = (
	{ liveAt, history }: { readonly liveAt: number; readonly history: ReadonlyArray<HistoryRow> },
	tool: string,
	signals: ReadonlyArray<MigrationHistorySignal>,
): MigrationSharedData => {
	const hasHistory = Arr.every(signals, (signal) => Option.isSome(importedRow(history, tool, signal)))
	const imported = importedPeriodOf(history, tool, signals)
	return {
		fromMs: hasHistory && imported !== null ? Num.min(liveAt, imported.fromMs) : liveAt,
		readyAt: comparableAt(liveAt, hasHistory),
		hasHistory,
	}
}

/** Imported history that both tools hold, from a migration as the API shows it. */
export const holdsHistory = (migration: {
	readonly import_state: MigrationImportState
	readonly history: ReadonlyArray<Pick<HistoryRow, "uploaded_days">>
}): boolean =>
	migration.import_state === "done" && Arr.some(migration.history, (row) => row.uploaded_days > 0)
