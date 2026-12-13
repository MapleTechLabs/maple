import { Number as Num, Array as Arr, Option, String as Str } from "effect"
import {
	formatRelativeFrom,
	formatRelativeShortFrom,
	formatRelativeTimeOrDate,
	relativeParts,
	type TimeInput,
} from "@maple/ui/lib/time-format"
import { formatTimestampInTimezone } from "@maple/ui/lib/timezone-format"
import { getBrowserTimeZone, isValidIanaTimeZone } from "@maple/ui/lib/timezone"

// Framework-free state, ids and helpers the Effect UI kit reads.

// `Timestamp`: one instant as the page shows it (relative or absolute), with a hover card that
// gives the exact time in the page's zone, the viewer's local zone and UTC.

export type TimestampFormat = "absolute" | "relative" | "relativeShort" | "relativeOrDate"

/**
 * `format` is `absolute` by default (`Nov 6, 14:02:31` in `timeZone`). `nowMs` is the page's clock:
 * relative text needs it; without it an absolute time's card measures its distance on hover.
 */
type TimestampClock =
	| Readonly<{ format?: "absolute"; nowMs?: number }>
	| Readonly<{ format: Exclude<TimestampFormat, "absolute">; nowMs: number }>

export type TimestampBaseOptions = TimestampClock &
	Readonly<{
		value: TimeInput
		/** The page's selected zone: absolute text and the card's first row read in it. */
		timeZone: string
		/** Text that replaces the formatted one (a page's own date style); the card still shows. */
		label?: string | undefined
		/** Text before the time: `last seen 3m ago`. */
		prefix?: string | undefined
		withYear?: boolean | undefined
		withMilliseconds?: boolean | undefined
		mono?: boolean | undefined
		className?: string | undefined
	}>

const UTC = "UTC"

const resolveZone = (timeZone: string): string =>
	isValidIanaTimeZone(timeZone) ? timeZone : getBrowserTimeZone()

const offsetFormatters = new Map<string, Intl.DateTimeFormat>()

/** `UTC+1`, `UTC-5:30`; empty for UTC itself. */
const utcOffsetLabel = (epochMs: number, timeZone: string): string => {
	if (timeZone === UTC) return ""
	let formatter = offsetFormatters.get(timeZone)
	if (formatter === undefined) {
		formatter = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "shortOffset" })
		offsetFormatters.set(timeZone, formatter)
	}
	return Option.match(
		Arr.findFirst(formatter.formatToParts(epochMs), (part) => part.type === "timeZoneName"),
		{
			onNone: () => "",
			onSome: ({ value }) => (value === "GMT" ? "UTC+0" : Str.replace("GMT", "UTC")(value)),
		},
	)
}

/** `Europe/Berlin` reads as `Berlin`, `America/Argentina/Buenos_Aires` as `Buenos Aires`. */
const cityOf = (timeZone: string): string =>
	Str.replaceAll("_", " ")(Option.getOrElse(Arr.last(Str.split("/")(timeZone)), () => timeZone))

export type TimestampZoneRow = Readonly<{ label: string; time: string; offset: string }>

/**
 * The card's rows, the page's zone first: it, the viewer's local zone and UTC, each once.
 * The local zone reads `Local`; another zone by its city.
 */
export const timestampZoneRows = (
	epochMs: number,
	timeZone: string,
	localZone: string,
): ReadonlyArray<TimestampZoneRow> => {
	const zones = Arr.dedupe([resolveZone(timeZone), localZone, UTC])
	const withMilliseconds = Num.remainder(epochMs, 1000) !== 0
	return Arr.map(zones, (zone) => ({
		label: zone === UTC ? UTC : zone === localZone ? "Local" : cityOf(zone),
		time: formatTimestampInTimezone(epochMs, { timeZone: zone, withYear: true, withMilliseconds }),
		offset: utcOffsetLabel(epochMs, zone),
	}))
}

const RELATIVE_UNIT = {
	s: "second",
	m: "minute",
	h: "hour",
	d: "day",
	mo: "month",
	y: "year",
} as const

const relativeFormatter = new Intl.RelativeTimeFormat("en-US", { numeric: "auto" })

/** `3 minutes ago`, `in 2 hours`, `now`: the card's spelled-out distance. */
export const timestampDistance = (epochMs: number, nowMs: number): string => {
	const { value, unit, future } = relativeParts(epochMs, nowMs)
	if (unit === "s" && value < 5) return "now"
	return relativeFormatter.format(future ? value : -value, RELATIVE_UNIT[unit])
}

/** The instant's text in `options.format`, before any `label` or `prefix`. */
export const timestampText = (epochMs: number, options: TimestampBaseOptions): string => {
	if (options.format === undefined || options.format === "absolute")
		return formatTimestampInTimezone(epochMs, {
			timeZone: options.timeZone,
			...Option.match(Option.fromUndefinedOr(options.withYear), {
				onNone: () => undefined,
				onSome: (withYear) => ({ withYear }),
			}),
			...Option.match(Option.fromUndefinedOr(options.withMilliseconds), {
				onNone: () => undefined,
				onSome: (withMilliseconds) => ({ withMilliseconds }),
			}),
		})
	switch (options.format) {
		case "relative":
			return formatRelativeFrom(epochMs, options.nowMs)
		case "relativeShort":
			return formatRelativeShortFrom(epochMs, options.nowMs)
		case "relativeOrDate":
			return formatRelativeTimeOrDate(epochMs, options.nowMs, options.timeZone)
	}
}
