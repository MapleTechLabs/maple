import { getServiceColor } from "@maple/ui/lib/colors"
import { ERROR_RATE_TEXT, errorRateLevel } from "@maple/ui/lib/error-rate"
import { formatErrorRate, formatLatency } from "@maple/ui/lib/format"
import {
	LATENCY_TEXT_TONE,
	latencyLevel,
	latencyLevelLabel,
	type LatencyScale,
} from "@maple/ui/lib/latency-tone"
import { EMPTY_VALUE } from "@maple/ui/lib/empty-value"
import { cn } from "@maple/ui/lib/utils"
import type { Html, HtmlBuilder } from "foldkit/html"
import { rollingNumber } from "./rolling-number"
import { Array as Arr, String as Str } from "effect"
import {
	UNIT_AFTER_DIGIT,
	type ServiceDotSize,
	SERVICE_DOT_SIZE,
	NIL_VALUE,
	LATENCY_UNIT,
} from "./values.helpers"
export {
	UNIT_AFTER_DIGIT,
	type ServiceDotSize,
	SERVICE_DOT_SIZE,
	NIL_VALUE,
	LATENCY_UNIT,
} from "./values.helpers"

/** The `—` placeholder for a missing value, in the nil grey. */
export const emptyValue = <M>(h: HtmlBuilder<M>, className?: string): Html =>
	h.span([h.Class(cn(NIL_VALUE, className))], [EMPTY_VALUE])

/** A formatted value whose units sit a grey step under the number, so a column scans by magnitude.
 *  `unitClassName` names that step; toned values pass `null` to keep the unit in the tone. */
export const measure = <M>(
	h: HtmlBuilder<M>,
	text: string,
	unitClassName: string | null = "text-muted-foreground",
): ReadonlyArray<Html | string> =>
	unitClassName === null
		? [text]
		: Arr.flatMap(Str.split(UNIT_AFTER_DIGIT)(text), (part, index): ReadonlyArray<Html | string> => {
				if (part === "") return []
				return index % 2 === 1 ? [h.span([h.Class(unitClassName)], [part])] : [part]
			})

/** Formatted and toned by magnitude against a percentile budget. */
export const latencyValue = <M>(
	h: HtmlBuilder<M>,
	options: Readonly<{ ms: number; scale?: LatencyScale | undefined; className?: string | undefined }>,
): Html => {
	const level = latencyLevel(options.ms, options.scale ?? "p95")
	return h.span(
		[
			h.Title(latencyLevelLabel(level)),
			h.Class(cn("tabular-nums", LATENCY_TEXT_TONE[level], options.className)),
		],
		measure(h, formatLatency(options.ms), LATENCY_UNIT[level]),
	)
}

/** An error rate in its severity tone; `isRolling` rolls the digits when the rate changes. */
export const errorRateValue = <M>(
	h: HtmlBuilder<M>,
	options: Readonly<{ rate: number; isRolling?: boolean; className?: string }>,
): Html =>
	h.span(
		[h.Class(cn("tabular-nums", ERROR_RATE_TEXT[errorRateLevel(options.rate)], options.className))],
		[
			options.isRolling === true
				? rollingNumber(h, { text: formatErrorRate(options.rate) })
				: formatErrorRate(options.rate),
		],
	)

/** The service's deterministic colour blob; `serviceLabel` pairs it with the name. */
export const serviceDot = <M>(
	h: HtmlBuilder<M>,
	options: Readonly<{
		serviceName: string
		size?: ServiceDotSize | undefined
		className?: string | undefined
	}>,
): Html =>
	h.span(
		[
			h.AriaHidden(true),
			h.Class(
				cn(
					"shrink-0 rounded-dot [corner-shape:squircle]",
					SERVICE_DOT_SIZE[options.size ?? "default"],
					options.className,
				),
			),
			h.Style({ "background-color": getServiceColor(options.serviceName) }),
		],
		[],
	)
