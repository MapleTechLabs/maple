// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// A raw SQL rule's query time per check against its limit, so a slow query shows before it times out.
import type { AlertCheckDocument, AlertRuleDocument } from "@maple/domain/http"
import type { Html } from "effect/ui/html"
import { alertQueryLimits, alertRuleIntervalMinutes } from "@maple/query-client/datetime"
import { TONE_FILL, type Tone } from "@maple/ui/lib/tone"
import { formatTimestampInTimezone } from "@maple/ui/lib/timezone-format"
import { cn } from "@maple/ui/lib/utils"
import { intervalBeforeSlowdown } from "@maple/web-data/alerts/diagnosis"
import { formatQuerySeconds as seconds } from "@maple/web-data/alerts/query-time"
import { Card } from "@maple/views/kit/Card"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Number as Num, Array as Arr, Record as Rec } from "effect"
import { everyMinutes } from "../../../kit/alert-time"

const BAR_CAP = 60

interface CheckTime {
	readonly timestamp: string
	readonly durationMs: number
	readonly isFailure: boolean
}

/**
 * One bar per timed check, newest 60: a grouped rule records every group under the same
 * check time, and checks from before query times were recorded carry 0.
 */
export const checkTimesOf = (checks: ReadonlyArray<AlertCheckDocument>): ReadonlyArray<CheckTime> =>
	Arr.reverse(
		Arr.take(
			Arr.filter(
				Arr.map(Rec.values(Arr.groupBy(checks, (check) => check.timestamp)), (group) => ({
					timestamp: group[0].timestamp,
					durationMs: Num.ReducerMax.combineAll(
						Arr.map(group, (check) => check.evaluationDurationMs),
					),
					isFailure: Arr.some(group, (check) => check.status === "error"),
				})),
				(time) => time.durationMs > 0,
			),
			BAR_CAP,
		),
	)

export const QueryTimeCard = <M>(
	h: Html.H<M>,
	rule: AlertRuleDocument,
	checks: ReadonlyArray<AlertCheckDocument>,
	timeZone: string,
) => {
	// Checks keep the signal they ran with, so a rule switched to SQL charts only its SQL checks.
	const times = checkTimesOf(Arr.filter(checks, (check) => check.signalType === "raw_query"))
	if (rule.signalType !== "raw_query" || times.length === 0) return null
	const interval = alertRuleIntervalMinutes(rule)
	const limitMs = Num.multiply(alertQueryLimits(interval).timeSeconds, 1000)
	// The limit before a slowdown, which the failures that caused it ran under.
	const unslowedLimitMs =
		rule.slowedIntervalMinutes === null
			? null
			: Num.multiply(alertQueryLimits(intervalBeforeSlowdown(rule)).timeSeconds, 1000)
	const earlierLimitMs = unslowedLimitMs !== null && unslowedLimitMs < limitMs ? unslowedLimitMs : null
	const scaleMs = Num.ReducerMax.combineAll([
		Num.multiply(limitMs, 1.25),
		...Arr.map(times, (time) => time.durationMs),
	])
	const slowest = Num.ReducerMax.combineAll(Arr.map(times, (time) => time.durationMs))
	const toneOf = (time: CheckTime): Tone =>
		time.isFailure ? "crit" : time.durationMs > Num.multiply(limitMs, 0.8) ? "warn" : "neutral"
	return Card(h, "gap-3 p-4").children(
		HStack(h, { gap: "2", align: "baseline", justify: "between", wrap: true }).children(
			Eyebrow(h, { as: "h2", className: "mb-0" }, ["Query time per check"]),
			Typography(h, { size: "xs", tone: "muted", numeric: true }).children(
				`Slowest ${seconds(slowest)} · limit ${seconds(limitMs)} at every ${everyMinutes(interval)}${earlierLimitMs === null ? "" : `, ${seconds(earlierLimitMs)} before the slowdown`}`,
			),
		),
		HStack(h, { align: "end", className: "relative h-20 gap-px" })
			.attrs({ "data-testid": "query-time-bars", "aria-hidden": "true" })
			.children(
				...Arr.map(times, (time) =>
					h.div.attrs({
						class: cn("min-w-[3px] flex-1 rounded-t-sm", TONE_FILL[toneOf(time)]),
						style: `height: ${Num.ReducerMax.combine(Num.multiply(Num.divideUnsafe(time.durationMs, scaleMs), 100), 2)}%`,
						title: `${seconds(time.durationMs)}${time.isFailure ? ", failed" : ""}`,
					}),
				),
				h.div.attrs({
					class: "pointer-events-none absolute inset-x-0 border-t border-dashed border-severity-error/60",
					style: `bottom: ${Num.multiply(Num.divideUnsafe(limitMs, scaleMs), 100)}%`,
				}),
				earlierLimitMs !== null &&
					h.div.attrs({
						class: "pointer-events-none absolute inset-x-0 border-t border-dotted border-foreground-subtle",
						style: `bottom: ${Num.multiply(Num.divideUnsafe(earlierLimitMs, scaleMs), 100)}%`,
					}),
			),
		// The bars are hover-only, so screen readers get each check as text.
		h.ul
			.attrs({ class: "sr-only", "aria-label": "Query time per check" })
			.children(
				Arr.map(times, (time) =>
					h.li.children(
						`${formatTimestampInTimezone(time.timestamp, { timeZone })}: ${seconds(time.durationMs)}${time.isFailure ? ", failed" : ""}`,
					),
				),
			),
		rule.slowedIntervalMinutes !== null &&
			Typography(h, { size: "xs", tone: "warning", as: "p" }).children(
				`Slowed to every ${rule.slowedIntervalMinutes} min after 3 checks in a row hit their limit. Editing the rule resets this.`,
			),
	)
}
