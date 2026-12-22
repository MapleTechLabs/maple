/** An error signal row's pieces: its spark, its activity marks and when it was last seen. */
import { Array as Arr, Number as Num, Option, String as Str } from "effect"
import { zonedDateParts } from "@maple/query-client/datetime"
import { countLabel } from "@maple/ui/lib/format"
import { formatRelativeShortFrom, toEpochMs } from "@maple/ui/lib/time-format"
import type { Tone } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import type { Html } from "effect/ui/html"
import { Icon } from "@maple/views/kit/Icon"
import { MiniBars } from "@maple/views/kit/MiniBars"
import { HStack } from "@maple/views/kit/Stack"
import { tooltipTrigger } from "@maple/views/kit/TooltipTrigger"
import { Typography } from "@maple/views/kit/Typography"
import { densifySpark, type ErrorSignal, surgeRatio } from "./model/kit/error-signal"
import { SEVERITY_TOKEN } from "../../kit/issue-severity"
import { ActorAvatar } from "../../kit/IssueActor"
import { InvestigationChip } from "../../kit/IssueTriage"

const WEEK_MS = Num.multiply(Num.multiply(Num.multiply(Num.multiply(7, 24), 60), 60), 1000)
/** A burst this far above the window's own average tail is worth calling out. */
export const SURGE_THRESHOLD = 2.5
/** A namespaced type tag, such as `@acme/billing/CardDeclined`. */
const SCOPED_TYPE = /^([@~]?[\w.-]+(?:\/[\w.-]+)*)\/([\w.-]+)$/

const splitType = (type: string): Readonly<{ scope: string; name: string }> => {
	const match = SCOPED_TYPE.exec(type)
	return { scope: match?.[1] ?? "", name: match?.[2] ?? type }
}

const firstLineOf = (text: string): string =>
	Option.getOrElse(
		Arr.findFirst(Arr.map(Str.split("\n")(text), Str.trim), (line) => line !== ""),
		() => "",
	)

/**
 * What a row is called and the quieter line under it. An exception is its message over its short
 * type; one with no message is its type over the type's namespace. An alert or integration issue
 * is named by its rule, its message below.
 */
export const headlineOf = (
	signal: Pick<ErrorSignal, "detail"> & {
		readonly issue: Pick<ErrorSignal["issue"], "kind" | "exceptionType">
	},
): Readonly<{ title: string; detail: string }> => {
	const message = firstLineOf(signal.detail)
	const { exceptionType, kind } = signal.issue
	if (kind !== "error") return { title: exceptionType || message, detail: signal.detail }
	const { scope, name } = splitType(exceptionType)
	return message === ""
		? { title: name || "Unknown error", detail: scope }
		: { title: message, detail: name }
}

export type SparkWindow = Readonly<{ startMs: number; endMs: number; bucketMs: number }>

/** Relative inside a week, a date beyond it; clock skew reads as "now". */
export const formatLastSeen = (iso: string, timeZone: string, nowMs: number): string => {
	const ms = toEpochMs(iso)
	if (Number.isNaN(ms)) return iso
	if (ms > nowMs) return "now"
	if (Num.subtract(nowMs, ms) < WEEK_MS) return formatRelativeShortFrom(ms, nowMs)
	const sameYear = zonedDateParts(ms, timeZone).year === zonedDateParts(nowMs, timeZone).year
	return dateFormat(timeZone, sameYear).format(ms)
}

// Building a formatter costs far more than using one, and every row past a week prints a date.
const dateFormats = new Map<string, Intl.DateTimeFormat>()

const dateFormat = (timeZone: string, sameYear: boolean): Intl.DateTimeFormat => {
	const id = `${sameYear ? "short" : "year"}\u0000${timeZone}`
	const known = dateFormats.get(id)
	if (known !== undefined) return known
	const format = new Intl.DateTimeFormat("en-US", {
		timeZone,
		month: "short",
		day: "numeric",
		year: sameYear ? undefined : "numeric",
	})
	dateFormats.set(id, format)
	return format
}

// Signals are kept across renders (`signalsFrom`), so each row's trend is densified once per window.
const sparks = new WeakMap<
	ErrorSignal,
	Readonly<{ window: SparkWindow; spark: ReturnType<typeof buildSpark> }>
>()

/** The dense trend, whether it surges, and the spark's accessible name. */
export const sparkOf = (signal: ErrorSignal, window: SparkWindow) => {
	const known = sparks.get(signal)
	if (
		known !== undefined &&
		known.window.startMs === window.startMs &&
		known.window.endMs === window.endMs &&
		known.window.bucketMs === window.bucketMs
	)
		return known.spark
	const spark = buildSpark(signal, window)
	sparks.set(signal, { window, spark })
	return spark
}

const buildSpark = (signal: ErrorSignal, window: SparkWindow) => {
	const dense = densifySpark(signal.spark, window)
	const surge = surgeRatio(dense)
	const isSurging = surge !== null && surge >= SURGE_THRESHOLD
	const occurrences = countLabel(signal.windowCount ?? 0, "occurrence")
	const label = isSurging
		? `Surging: ${occurrences} in the last 24 hours, concentrated at the end`
		: `${occurrences} in the last 24 hours`
	return { dense, isSurging, label }
}

/** The trend in one static svg, coloured by severity (or surge). */
export const SignalSpark = <M>(
	h: Html.H<M>,
	values: ReadonlyArray<number>,
	signal: ErrorSignal,
	surging: boolean,
	label: string,
) => {
	if (values.length === 0)
		return h.span.attrs({
			class: "block h-5 w-full",
			"aria-hidden": "true",
			title: "No occurrences in this window",
		})
	// Bars are marks, so they take the tone itself, not the ink a `text-severity-*` class gives.
	const color = surging
		? "var(--severity-error)"
		: signal.severity === null
			? "var(--muted-foreground)"
			: `var(${SEVERITY_TOKEN[signal.severity]})`
	return MiniBars(h, {
		values,
		floor: Num.ReducerMax.combineAll(values) > 0 ? 5 : 0,
		minHeight: 12.5,
		gap: Num.divideUnsafe(100, Num.decrement(Num.multiply(values.length, 3))),
		tail: 0.2,
		className: "h-5 w-full overflow-visible",
		color,
		label,
	})
}

const CountMark = <M>(
	h: Html.H<M>,
	iconName: "ChatBubbleIcon" | "PullRequestIcon",
	count: number,
	tooltip: Readonly<{ title: string; description: string; tone: Tone }>,
	isStrong: boolean,
) =>
	HStack(h, {
		gap: "1",
		align: "center",
		as: "span",
		className: cn("text-2xs tabular-nums", isStrong ? "text-foreground-soft" : "text-muted-foreground"),
	})
		.attrs(
			tooltipTrigger(tooltip.description, { title: tooltip.title, icon: iconName, tone: tooltip.tone }),
		)
		.children(
			Icon(h, iconName, { size: 12 }),
			// The tooltip is not announced: a screen reader gets the title in place of the bare count.
			h.span.attr("aria-hidden", "true").children(String(count)),
			Typography(h, { as: "span", className: "sr-only" }).children(tooltip.title),
		)

/** Whether the row has any investigation, comment, PR or assignee to show. */
export const hasActivity = (signal: ErrorSignal): boolean =>
	signal.investigation !== null ||
	signal.commentCount > 0 ||
	signal.assignee !== null ||
	Num.sum(signal.openPullRequestCount, signal.mergedPullRequestCount) > 0

/** The row's investigation, comments, PRs and assignee, each only when it has any. */
export const SignalActivity = <M>(
	h: Html.H<M>,
	signal: ErrorSignal,
	className: string,
	onOpenInvestigation: (id: string) => M,
) => {
	const prCount = Num.sum(signal.openPullRequestCount, signal.mergedPullRequestCount)
	const merged = signal.mergedPullRequestCount
	return h.span.class(className).children(
		signal.investigation === null
			? null
			: InvestigationChip(h, signal.investigation, {
					withConfidence: false,
					// The dot alone until the page is wide enough for the label.
					compact: true,
					onOpen: onOpenInvestigation(signal.investigation.id),
				}),
		signal.commentCount > 0
			? CountMark(
					h,
					"ChatBubbleIcon",
					signal.commentCount,
					{
						title: countLabel(signal.commentCount, "comment"),
						description: "Notes from your team on this issue's timeline.",
						tone: "info",
					},
					false,
				)
			: null,
		prCount > 0
			? CountMark(
					h,
					"PullRequestIcon",
					prCount,
					{
						title:
							merged > 0
								? `${countLabel(prCount, "pull request")} · ${merged} merged`
								: countLabel(prCount, "open pull request"),
						description:
							merged > 0
								? "Pull requests linked to this issue as fixes. A merged one should ship the fix."
								: "Pull requests linked to this issue as fixes, still open.",
						tone: merged > 0 ? "done" : "live",
					},
					merged > 0,
				)
			: null,
		signal.assignee === null ? null : ActorAvatar(h, signal.assignee),
	)
}
