// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { getServiceColor } from "@maple/ui/lib/colors"
import { EMPTY_VALUE } from "@maple/ui/lib/empty-value"
import { ERROR_RATE_TEXT, errorRateLevel } from "@maple/ui/lib/error-rate"
import { formatErrorRate, formatLatency } from "@maple/ui/lib/format"
import {
	LATENCY_TEXT_TONE,
	latencyLevel,
	latencyLevelLabel,
	type LatencyScale,
} from "@maple/ui/lib/latency-tone"
import { cn } from "@maple/ui/lib/utils"
import { Array as Arr, String as Str } from "effect"
import { ROLLING_CELL, ROLLING_DIGITS } from "../ui/rolling-number"
import {
	LATENCY_UNIT,
	NIL_VALUE,
	SERVICE_DOT_SIZE,
	type ServiceDotSize,
	UNIT_AFTER_DIGIT,
} from "../ui/values"
import { styleText } from "./style-text"

// Small value components (Effect UI): latency, error rate and the service dot, as `../ui/values`,
// and `RollingNumber` (`../ui/rolling-number`), which the rolling error rate draws.

export { NIL_VALUE, type ServiceDotSize } from "../ui/values"

/** The `—` placeholder for a missing value, in the nil grey. */
export const EmptyValue = <M>(h: Html.H<M>, className?: string) =>
	h.span.class(cn(NIL_VALUE, className)).children(EMPTY_VALUE)

/** A formatted value whose units sit a grey step under the number; `null` keeps the unit in the tone. */
export const Measure = <M>(
	h: Html.H<M>,
	text: string,
	unitClassName: string | null = "text-muted-foreground",
): ReadonlyArray<View.Content<M> | string> =>
	unitClassName === null
		? [text]
		: Arr.flatMap(
				Str.split(UNIT_AFTER_DIGIT)(text),
				(part, index): ReadonlyArray<View.Content<M> | string> => {
					if (part === "") return []
					return index % 2 === 1 ? [h.span.class(unitClassName).children(part)] : [part]
				},
			)

/** Formatted and toned by magnitude against a percentile budget. */
export const LatencyValue = <M>(
	h: Html.H<M>,
	options: Readonly<{ ms: number; scale?: LatencyScale | undefined; className?: string | undefined }>,
) => {
	const level = latencyLevel(options.ms, options.scale ?? "p95")
	return h.span
		.attrs({
			title: latencyLevelLabel(level),
			class: cn("tabular-nums", LATENCY_TEXT_TONE[level], options.className),
		})
		.children(Measure(h, formatLatency(options.ms), LATENCY_UNIT[level]))
}

const rollingStyle = styleText({ height: ROLLING_CELL, lineHeight: ROLLING_CELL })

/** A digit as a 0-9 strip in a one-row window, moved to its value; keyed from the right. */
const DigitCell = <M>(h: Html.H<M>, digit: number, key: string) =>
	h.span
		.key(key)
		.attrs({
			"aria-hidden": "true",
			class: "relative inline-block overflow-hidden select-none",
			style: styleText({ height: ROLLING_CELL }),
		})
		.children(
			h.span
				.attrs({
					class: "flex flex-col transition-transform duration-500 ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none",
					style: styleText({ transform: `translateY(-${digit * 1.15}em)` }),
				})
				.children(
					Arr.map(ROLLING_DIGITS, (value) =>
						h.span
							.attrs({ class: "block text-center", style: rollingStyle })
							.children(String(value)),
					),
				),
		)

/** `RollingNumber`: a formatted number whose digits roll to their new value when it changes. */
export const RollingNumber = <M>(
	h: Html.H<M>,
	options: Readonly<{ text: string; className?: string | undefined }>,
) => {
	const chars = Arr.fromIterable(options.text)
	return h.span.class(cn("inline-flex items-start tabular-nums", options.className)).children(
		h.span.key("label").class("sr-only").children(options.text),
		Arr.map(chars, (char, index) => {
			const fromRight = chars.length - index
			const digit = Number.parseInt(char, 10)
			return Number.isNaN(digit)
				? h.span
						.key(`c${fromRight}${char}`)
						.attrs({
							"aria-hidden": "true",
							class: "whitespace-pre select-none",
							style: rollingStyle,
						})
						.children(char)
				: DigitCell(h, digit, `d${fromRight}`)
		}),
	)
}

/** An error rate in its severity tone; `isRolling` rolls the digits when the rate changes. */
export const ErrorRateValue = <M>(
	h: Html.H<M>,
	options: Readonly<{ rate: number; isRolling?: boolean | undefined; className?: string | undefined }>,
) =>
	h.span
		.class(cn("tabular-nums", ERROR_RATE_TEXT[errorRateLevel(options.rate)], options.className))
		.children(
			options.isRolling === true
				? RollingNumber(h, { text: formatErrorRate(options.rate) })
				: formatErrorRate(options.rate),
		)

/** The service's deterministic colour blob. */
export const ServiceDot = <M>(
	h: Html.H<M>,
	options: Readonly<{
		serviceName: string
		size?: ServiceDotSize | undefined
		className?: string | undefined
	}>,
) =>
	h.span.attrs({
		"aria-hidden": "true",
		class: cn(
			"shrink-0 rounded-dot [corner-shape:squircle]",
			SERVICE_DOT_SIZE[options.size ?? "default"],
			options.className,
		),
		style: styleText({ "background-color": getServiceColor(options.serviceName) }),
	})
