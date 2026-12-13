// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import * as DateTime from "effect/DateTime"
import * as Option from "effect/Option"
import type { Html } from "effect/ui/html"
import { EMPTY_VALUE } from "@maple/ui/lib/format"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { cn } from "@maple/ui/lib/utils"
import { type TimestampBaseOptions, timestampText } from "./timestamp.helpers"
import { timestampTrigger, type TriggerAttributes } from "./TooltipTrigger"

// `Timestamp` (Effect UI): one instant as the page shows it, with the timezone card on hover, as
// `../ui/timestamp` draws it. `trigger` is a page tooltip's attributes, which replace the card.

export type { TimestampFormat } from "./timestamp.helpers"

/** The shared options, with `trigger` as an attributes record. */
export type TimestampOptions = TimestampBaseOptions & Readonly<{ trigger?: TriggerAttributes | undefined }>

/** A `<time>` with its text, or an empty-value span for an instant that is not a time. */
export const Timestamp = <M>(h: Html.H<M>, options: TimestampOptions) => {
	const epochMs = toEpochMs(options.value)
	// Finite is not enough: a Date past ±8.64e15 ms is invalid and its ISO string throws.
	if (
		!Number.isFinite(epochMs) ||
		Number.isNaN(Option.getOrUndefined(DateTime.make(epochMs))?.epochMilliseconds ?? Number.NaN)
	)
		return h.span.class(cn("text-muted-foreground", options.className)).children(EMPTY_VALUE)
	const text = options.label ?? timestampText(epochMs, options)
	return h.time
		.attrs({
			...(options.trigger ?? {
				"data-base-ui-tooltip-trigger": "",
				...timestampTrigger({ epochMs, timeZone: options.timeZone, nowMs: options.nowMs }),
			}),
			class: cn("cursor-default tabular-nums", options.mono === true && "font-mono", options.className),
			datetime: DateTime.formatIso(DateTime.makeUnsafe(epochMs)),
			"data-slot": "tooltip-trigger",
		})
		.children(options.prefix === undefined ? text : `${options.prefix} ${text}`)
}
