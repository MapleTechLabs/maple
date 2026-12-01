import type { TimeInput } from "@maple/ui/lib/time-format"
import { timestamp, type TimestampFormat } from "@maple/views/ui/timestamp"
import type { ChildAttribute, Html, HtmlBuilder } from "foldkit/html"

// A timestamp as relative text. `nowMs` is the page's resolved clock.

export type RelativeTimeOptions = Readonly<{
	value: TimeInput
	nowMs: number
	timeZone: string
	variant?: "long" | "short" | "orDate" | undefined
	prefix?: string | undefined
	mono?: boolean | undefined
	/** A page Tooltip's trigger attributes; without them the timezone card shows. */
	trigger?: ReadonlyArray<ChildAttribute> | undefined
	className?: string | undefined
}>

const FORMAT = {
	long: "relative",
	short: "relativeShort",
	orDate: "relativeOrDate",
} as const satisfies Record<NonNullable<RelativeTimeOptions["variant"]>, TimestampFormat>

export const relativeTime = <M>(h: HtmlBuilder<M>, options: RelativeTimeOptions): Html =>
	timestamp(h, { ...options, format: FORMAT[options.variant ?? "long"] })

/** A list column's relative time. `short` fits narrow columns. */
export const listRelativeTime = <M>(
	h: HtmlBuilder<M>,
	options: Readonly<{
		value: TimeInput
		nowMs: number
		timeZone: string
		variant?: "long" | "short"
		mono?: boolean
		className?: string
	}>,
): Html => relativeTime(h, options)
