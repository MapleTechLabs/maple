// Since when an item of the check can be compared: from there on both tools hold all the data it uses.

import { Array as Arr, DateTime, Number as Num, Option } from "effect"
import type { MigrationHistorySignal, MigrationImportState } from "./model"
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
	readonly days: number
	readonly uploaded_days: number
}

const startOfDay = (day: string) => DateTime.toEpochMillis(DateTime.makeUnsafe(`${day}T00:00:00Z`))

/** The start of a signal's imported history. The item's own tool first: its data is what it showed. */
const importedFrom = (
	history: ReadonlyArray<HistoryRow>,
	tool: string,
	signal: MigrationHistorySignal,
): Option.Option<number> => {
	const imported = Arr.filter(
		history,
		(row) => row.signal === signal && row.days > 0 && row.uploaded_days >= row.days,
	)
	return Arr.findFirst(imported, (row) => row.tool === tool).pipe(
		Option.orElse(() => Arr.head(imported)),
		Option.flatMapNullishOr((row) => row.from_day),
		Option.map(startOfDay),
	)
}

/** `history` is empty until the import is done. `liveAt` is when the last service went live. */
export const sharedDataOf = (
	{ liveAt, history }: { readonly liveAt: number; readonly history: ReadonlyArray<HistoryRow> },
	tool: string,
	signals: ReadonlyArray<MigrationHistorySignal>,
): MigrationSharedData => {
	const starts = Arr.map(signals, (signal) => importedFrom(history, tool, signal))
	const known = Arr.getSomes(starts)
	const hasHistory = known.length === starts.length
	return {
		fromMs:
			hasHistory && Arr.isReadonlyArrayNonEmpty(known)
				? Num.min(liveAt, Arr.max(known, Num.Order))
				: liveAt,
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
