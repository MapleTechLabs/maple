import {
	AlertMaintenanceWindowDocument,
	AlertSilenceMatchers,
	fromStoredMaintenanceSchedule,
	maintenanceOccurrences,
	StoredAlertMaintenanceSchedule,
} from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import { AlertMaintenanceWindows, type AlertMaintenanceWindowRow } from "@maple/db/tables"
import { DateTime, Number as Num, Array as Arr, Option, Schema } from "effect"

const decodeMatchers = Schema.decodeUnknownOption(AlertSilenceMatchers)
const decodeSchedule = Schema.decodeUnknownOption(StoredAlertMaintenanceSchedule)
const decodeDocument = Schema.decodeUnknownOption(AlertMaintenanceWindowDocument)

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms))
const NEXT_OCCURRENCE_LOOKAHEAD_MS = Num.multiply(Num.multiply(Num.multiply(8, 24), 60), 60_000)

/** A window row with its JSON left undecoded, so an old or newer shape cannot fail the read. */
export type StoredMaintenanceWindowRow = Omit<AlertMaintenanceWindowRow, "matchersJson" | "scheduleJson"> & {
	readonly matchersJson: unknown
	readonly scheduleJson: unknown
}

export interface DecodedMaintenanceWindow {
	readonly row: StoredMaintenanceWindowRow
	readonly matchers: AlertSilenceMatchers
	readonly schedule: StoredAlertMaintenanceSchedule
}

export const selectMaintenanceWindows = () =>
	PG.from(AlertMaintenanceWindows).select(($) => ({
		...$,
		matchersJson: PG.undecoded($.matchersJson),
		scheduleJson: PG.undecoded($.scheduleJson),
	}))

/** A row the current schemas cannot read is skipped by every reader rather than misapplied. */
export const decodeMaintenanceWindow = (
	row: StoredMaintenanceWindowRow,
): Option.Option<DecodedMaintenanceWindow> =>
	Option.all({
		matchers: decodeMatchers(row.matchersJson),
		schedule: decodeSchedule(row.scheduleJson),
	}).pipe(Option.map(({ matchers, schedule }) => ({ row, matchers, schedule })))

const nextOccurrence = (window: DecodedMaintenanceWindow, nowMs: number) => {
	if (!window.row.enabled) return null
	const toMs =
		window.schedule._tag === "once"
			? Num.increment(Num.ReducerMax.combine(window.schedule.endsAt, nowMs))
			: Num.sum(nowMs, NEXT_OCCURRENCE_LOOKAHEAD_MS)
	return Option.match(Arr.head(maintenanceOccurrences(window.schedule, nowMs, toMs)), {
		onNone: () => null,
		onSome: (occurrence) => ({ startsAt: iso(occurrence.startsAtMs), endsAt: iso(occurrence.endsAtMs) }),
	})
}

export const maintenanceWindowToDocument = (
	window: DecodedMaintenanceWindow,
	nowMs: number,
): Option.Option<AlertMaintenanceWindowDocument> =>
	decodeDocument({
		id: window.row.id,
		name: window.row.name,
		reason: window.row.reason,
		matchers: window.matchers,
		schedule: fromStoredMaintenanceSchedule(window.schedule),
		excludeFromBaselines: window.row.excludeFromBaselines,
		enabled: window.row.enabled,
		nextOccurrence: nextOccurrence(window, nowMs),
		createdBy: window.row.createdBy,
		updatedBy: window.row.updatedBy,
		createdAt: iso(window.row.createdAt),
		updatedAt: iso(window.row.updatedAt),
	})
