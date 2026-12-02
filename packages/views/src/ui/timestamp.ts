import { Array as Arr } from "effect"
import { EMPTY_VALUE } from "@maple/ui/lib/format"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { cn } from "@maple/ui/lib/utils"
import { formatTimestampInTimezone } from "@maple/ui/lib/timezone-format"
import { getBrowserTimeZone } from "@maple/ui/lib/timezone"
import type { Attribute, ChildAttribute, Html, HtmlBuilder } from "foldkit/html"
import { typography } from "./typography"
import {
	timestampZoneRows,
	timestampText,
	type TimestampBaseOptions,
	timestampDistance,
} from "./timestamp.helpers"
export {
	timestampZoneRows,
	type TimestampZoneRow,
	timestampText,
	type TimestampBaseOptions,
	type TimestampFormat,
	timestampDistance,
} from "./timestamp.helpers"

export type TimestampOptions = TimestampBaseOptions &
	Readonly<{
		/** A page's own tooltip trigger, which replaces the timezone card. */
		trigger?: ReadonlyArray<ChildAttribute> | undefined
	}>

/** The hover card's body: the instant in each zone, then how long ago it was. */
export const timestampCard = <M>(
	h: HtmlBuilder<M>,
	options: Readonly<{ epochMs: number; timeZone: string; nowMs: number }>,
): Html =>
	h.div(
		[h.Class("flex flex-col gap-1.5 py-1"), h.DataAttribute("slot", "timestamp-card")],
		[
			h.div(
				[h.Class("grid grid-cols-[auto_auto_auto] items-baseline gap-x-3 gap-y-1")],
				Arr.flatMap(
					timestampZoneRows(options.epochMs, options.timeZone, getBrowserTimeZone()),
					(row) => [
						typography(h, { size: "xs", tone: "muted", as: "span" }, [row.label]),
						typography(h, { size: "xs", mono: true, as: "span" }, [row.time]),
						typography(h, { size: "2xs", tone: "muted", mono: true, as: "span" }, [row.offset]),
					],
				),
			),
			typography(h, { size: "xs", tone: "muted", as: "div" }, [
				timestampDistance(options.epochMs, options.nowMs),
			]),
		],
	)

/**
 * A trigger for the app tooltip (`tooltip-host`) that opens the timezone card for this instant.
 * `data-tooltip` keeps a plain reading for the host's text fallback.
 */
export const timestampTrigger = <M>(
	h: HtmlBuilder<M>,
	options: Readonly<{ epochMs: number; timeZone: string; nowMs?: number | undefined }>,
): ReadonlyArray<Attribute<M>> => [
	h.DataAttribute(
		"tooltip",
		formatTimestampInTimezone(options.epochMs, { timeZone: options.timeZone, withYear: true }),
	),
	h.DataAttribute("tooltip-instant", String(options.epochMs)),
	h.DataAttribute("tooltip-zone", options.timeZone),
	...(options.nowMs === undefined ? [] : [h.DataAttribute("tooltip-now", String(options.nowMs))]),
]

/** `Timestamp`: an instant, relative or absolute, whose hover card shows it in every zone that matters. */
export const timestamp = <M>(h: HtmlBuilder<M>, options: TimestampOptions): Html => {
	const epochMs = toEpochMs(options.value)
	if (!Number.isFinite(epochMs))
		return h.span([h.Class(cn("text-muted-foreground", options.className))], [EMPTY_VALUE])
	const text = options.label ?? timestampText(epochMs, options)
	const label = options.prefix === undefined ? text : `${options.prefix} ${text}`
	return h.time(
		[
			...(options.trigger ?? [
				h.DataAttribute("base-ui-tooltip-trigger", ""),
				...timestampTrigger(h, { epochMs, timeZone: options.timeZone, nowMs: options.nowMs }),
			]),
			h.Class(
				cn("cursor-default tabular-nums", options.mono === true && "font-mono", options.className),
			),
			h.Attribute("datetime", new Date(epochMs).toISOString()),
			h.DataAttribute("slot", "tooltip-trigger"),
		],
		[label],
	)
}
