import { Number as Num, Array as Arr, Option } from "effect"

// Calendar days in a time zone, for lists grouped by day ("Today", "Yesterday", "Mon 2 Nov").

/** The page's resolved clock: now, and the zone days are counted in. */
export type DayClock = Readonly<{ nowMs: number; timeZone: string }>

type FormatName = "key" | "number" | "label"

const FORMAT_OPTIONS = {
	key: { year: "numeric", month: "2-digit", day: "2-digit" },
	number: { year: "numeric", month: "numeric", day: "numeric" },
	label: { weekday: "short", day: "numeric", month: "short" },
} satisfies Record<FormatName, Intl.DateTimeFormatOptions>

// A formatter costs far more to build than to use, and lists call these once or twice per row.
const formatters = new Map<string, Intl.DateTimeFormat>()

const timeFormat = (timeZone: string, name: FormatName): Intl.DateTimeFormat => {
	const id = `${name}\u0000${timeZone}`
	const known = formatters.get(id)
	if (known !== undefined) return known
	const format = new Intl.DateTimeFormat("en-GB", { timeZone, ...FORMAT_OPTIONS[name] })
	formatters.set(id, format)
	return format
}

/** The local calendar day of `atMs` as a sortable key: two instants share it when they share a day. */
export const dayKey = (atMs: number, timeZone: string): string => timeFormat(timeZone, "key").format(atMs)

/** The local calendar day as a day count, so "yesterday" is one less even across a DST change. */
const dayNumber = (atMs: number, timeZone: string): number => {
	const parts = timeFormat(timeZone, "number").formatToParts(atMs)
	const part = (type: Intl.DateTimeFormatPartTypes): number =>
		Number(
			Option.getOrElse(
				Option.map(
					Arr.findFirst(parts, (entry) => entry.type === type),
					(entry) => entry.value,
				),
				() => "0",
			),
		)
	return Num.divideUnsafe(Date.UTC(part("year"), Num.decrement(part("month")), part("day")), 86_400_000)
}

/** "Today", "Yesterday", else "Mon 2 Nov". */
export const dayLabel = (atMs: number, clock: DayClock): string => {
	const day = dayNumber(atMs, clock.timeZone)
	const today = dayNumber(clock.nowMs, clock.timeZone)
	if (day === today) return "Today"
	if (day === Num.decrement(today)) return "Yesterday"
	return timeFormat(clock.timeZone, "label").format(atMs)
}
