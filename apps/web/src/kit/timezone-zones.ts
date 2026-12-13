import { Number as Num, Clock, Effect, Option, Schema, Array as Arr, String as Str } from "effect"
import { browserZone, readSupportedTimeZones, SYSTEM_VALUE } from "../platform/time-zone"
import { EMPTY_VALUE } from "@maple/ui/lib/empty-value"

// The zone list logic of the timezone select.

/** One option: `__system__` or an IANA zone, with what it shows frozen at the list's open. */
export const ZoneRow = Schema.Struct({
	value: Schema.String,
	zone: Schema.String,
	region: Schema.String,
	city: Schema.String,
	clock: Schema.String,
	offset: Schema.String,
	isPinned: Schema.Boolean,
	/** The first zone after System and UTC: its group draws the separator. */
	startsGroup: Schema.Boolean,
})

export type ZoneRow = typeof ZoneRow.Type

/** An unknown zone throws in the constructor; it then shows `UTC` / `--:--`. */
const offsetFormatter = Option.liftThrowable(
	(timeZone: string) => new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "shortOffset" }),
)

const clockFormatter = Option.liftThrowable(
	(timeZone: string) =>
		new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hour12: false }),
)

const abbreviationFormatter = (locale: string) =>
	Option.liftThrowable(
		(timeZone: string) => new Intl.DateTimeFormat(locale, { timeZone, timeZoneName: "short" }),
	)

const ABBREVIATION_FORMATTERS = [abbreviationFormatter("en-GB"), abbreviationFormatter("en-US")]

/**
 * A zone's short name at `atMs`: its abbreviation where ICU has one (`CET`, `CEST`, `EST`), else
 * its offset (`UTC+5:30`). An unknown zone reads `UTC`.
 */
export const shortZoneName = (timeZone: string, atMs: number): string =>
	Option.getOrElse(
		Arr.findFirst(
			Arr.flatMap(ABBREVIATION_FORMATTERS, (formatterFor) =>
				Option.toArray(
					Option.flatMap(formatterFor(timeZone), (formatter) =>
						Option.map(
							Arr.findFirst(
								formatter.formatToParts(atMs),
								(entry) => entry.type === "timeZoneName",
							),
							(entry) => entry.value,
						),
					),
				),
			),
			(name) => /^[A-Z]{2,5}$/.test(name),
		),
		() => formatUtcOffset(timeZone, atMs),
	)

/** `formatUtcOffset`: `UTC+2`, `UTC-5:30`, `UTC`, the offset a zone is on at `atMs`. */
export const formatUtcOffset = (timeZone: string, atMs: number): string => {
	const part = Option.match(offsetFormatter(timeZone), {
		onNone: () => "GMT",
		onSome: (formatter) =>
			Option.getOrElse(
				Option.map(
					Arr.findFirst(formatter.formatToParts(atMs), (entry) => entry.type === "timeZoneName"),
					(entry) => entry.value,
				),
				() => "GMT",
			),
	})
	const match = /^GMT([+-])(\d{1,2})(?::(\d{2}))?$/.exec(part)
	if (match === null) return "UTC"
	const [, sign, hours, minutes] = match
	return `UTC${sign}${Number(hours)}${minutes !== undefined && minutes !== "00" ? `:${minutes}` : ""}`
}

/** Minutes east of UTC, read back off the formatted offset (the sort key of the groups). */
const offsetMinutes = (offset: string): number => {
	const match = /^UTC([+-])(\d{1,2})(?::(\d{2}))?$/.exec(offset)
	if (match === null) return 0
	const [, sign, hours, minutes] = match
	return Num.multiply(sign === "-" ? -1 : 1, Num.sum(Num.multiply(Number(hours), 60), Number(minutes ?? 0)))
}

const clockFormatters = new Map<string, Option.Option<Intl.DateTimeFormat>>()

/** `16:52`, what the clock reads in the zone at `atMs`; `invalid` for an unknown zone. */
export const formatClock = (atMs: number, timeZone: string, invalid: string = EMPTY_VALUE): string => {
	const formatter = clockFormatters.get(timeZone) ?? clockFormatter(timeZone)
	clockFormatters.set(timeZone, formatter)
	return Option.match(formatter, { onNone: () => invalid, onSome: (found) => found.format(atMs) })
}

/** `Europe/Berlin` → `Europe` + `Berlin`; `America/Argentina/San_Juan` → `America` + `Argentina / San Juan`. */
const splitZone = (zone: string): { readonly region: string; readonly city: string } => {
	return Option.match(Str.indexOf("/")(zone), {
		onNone: () => ({ region: "Other", city: zone }),
		onSome: (slash) => ({
			region: Str.slice(0, slash)(zone),
			city: Str.replaceAll("/", " / ")(Str.replaceAll("_", " ")(Str.slice(Num.increment(slash))(zone))),
		}),
	})
}

export const zoneLabel = (row: ZoneRow): string =>
	row.value === SYSTEM_VALUE ? `System (${row.zone})` : row.value

/** `matchesQuery`: the zone id, its offset, or the time it is there right now. */
export const matchesZoneQuery = (row: ZoneRow, query: string): boolean => {
	const needle = Str.replaceAll("_", " ")(Str.toLowerCase(Str.trim(query)))
	if (needle.length === 0) return true
	return Str.includes(needle)(
		Str.replaceAll("_", " ")(Str.toLowerCase(`${zoneLabel(row)} ${row.offset} ${row.clock}`)),
	)
}

const rowOf = (
	value: string,
	zone: string,
	atMs: number,
	isPinned: boolean,
	startsGroup: boolean,
): ZoneRow => ({
	value,
	zone,
	...splitZone(zone),
	clock: formatClock(atMs, zone, "--:--"),
	offset: formatUtcOffset(zone, atMs),
	isPinned,
	startsGroup,
})

/** System and UTC pinned, then every other zone west to east, A-Z within an offset. */
export const zoneRows = (
	zones: ReadonlyArray<string>,
	browser: string,
	atMs: number,
): ReadonlyArray<ZoneRow> => {
	const sorted = Arr.map(
		Arr.map(
			Arr.filter(zones, (zone) => zone !== "UTC"),
			(zone) => rowOf(zone, zone, atMs, false, false),
		).sort((a, b) =>
			offsetMinutes(a.offset) !== offsetMinutes(b.offset)
				? Num.subtract(offsetMinutes(a.offset), offsetMinutes(b.offset))
				: Str.localeCompare(b.zone)(a.zone),
		),
		(row, index) => (index === 0 ? { ...row, startsGroup: true } : row),
	)
	return [
		rowOf(SYSTEM_VALUE, browser, atMs, true, false),
		rowOf("UTC", "UTC", atMs, true, false),
		...sorted,
	]
}

/** The list as it opens: `now` frozen per open. */
export const readZoneRows: Effect.Effect<ReadonlyArray<ZoneRow>> = Effect.map(
	Effect.all([readSupportedTimeZones, browserZone, Clock.currentTimeMillis]),
	([zones, browser, nowMs]) => zoneRows(zones, browser, nowMs),
)
