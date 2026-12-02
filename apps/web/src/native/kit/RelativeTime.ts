// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import type { TimeInput } from "@maple/ui/lib/time-format"
import { Timestamp } from "@maple/views/kit/Timestamp"
import type { TriggerAttributes } from "@maple/views/kit/TooltipTrigger"

// A timestamp as relative text (Effect UI), as `page/kit/relative-time`. `nowMs` is the page's clock.

export type RelativeTimeOptions = Readonly<{
	value: TimeInput
	nowMs: number
	timeZone: string
	variant?: "long" | "short" | "orDate" | undefined
	prefix?: string | undefined
	mono?: boolean | undefined
	/** A page tooltip's trigger attributes; without them the timezone card shows. */
	trigger?: TriggerAttributes | undefined
	className?: string | undefined
}>

const FORMAT = { long: "relative", short: "relativeShort", orDate: "relativeOrDate" } as const

export const RelativeTime = <M>(h: Html.H<M>, options: RelativeTimeOptions) =>
	Timestamp(h, { ...options, format: FORMAT[options.variant ?? "long"] })

/** A list column's relative time. `short` fits narrow columns. */
export const ListRelativeTime = <M>(
	h: Html.H<M>,
	options: Readonly<{
		value: TimeInput
		nowMs: number
		timeZone: string
		variant?: "long" | "short" | undefined
		mono?: boolean | undefined
		className?: string | undefined
	}>,
) => RelativeTime(h, options)

/** A relative time in the quiet xs type, beside a row's other details. */
export const MutedRelativeTime = <M>(h: Html.H<M>, options: Omit<RelativeTimeOptions, "className">) =>
	RelativeTime(h, { ...options, className: "text-xs text-muted-foreground" })
