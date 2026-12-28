import { formatErrorRate, formatNumber, pluralize } from "@maple/ui/lib/format"
import { TONE_TEXT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import type { ErrorPathPart, ErrorTextToken, FailureStatus } from "./tools/tool-error-display"
import { formatDateInTimezone, formatTimestampInTimezone } from "@maple/ui/lib/timezone-format"
import { inlineCodeClassName } from "@maple/views/kit/inline-code.helpers"
import { RelativeTime } from "./RelativeTime"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { vstackClass } from "@maple/views/kit/stack.helpers"
import { Number as Num, Array as Arr, Option } from "effect"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { Heading } from "@maple/views/kit/Heading"
import { HStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { Typography } from "@maple/views/kit/Typography"

// The pieces the Errors table and the error modal draw a failure with (Effect UI), as
// `page/kit/tools/error-parts`.

/** A span the grouping ignores, drawn as the kind of value it is; the raw text is its title. */
export const MaskChip = <M>(h: Html.H<M>, label: string, raw: string, className?: string) =>
	h.code
		.class(
			inlineCodeClassName(
				"chip",
				cn(
					"mx-px inline-block rounded-xs px-1 py-0 align-baseline text-2xs leading-3.75 font-normal text-muted-foreground",
					className,
				),
			),
		)
		.attrs({ "data-slot": "inline-code", title: !(raw === "") ? raw : undefined })
		.children(label)

const PathParts = <M>(
	h: Html.H<M>,
	parts: ReadonlyArray<ErrorPathPart>,
	keyClassName: string,
	maskClassName?: string,
): View.Content<M>[] =>
	Arr.map(parts, (part) =>
		part.kind === "key"
			? h.span.class(keyClassName).children(part.text)
			: MaskChip(h, part.label, part.raw, maskClassName),
	)

const HEADING_MASK = "border border-border bg-transparent text-title leading-5"

const HeadingToken = <M>(h: Html.H<M>, token: ErrorTextToken): ReadonlyArray<View.Content<M> | string> => {
	switch (token.kind) {
		case "text":
		case "value":
			return [token.text]
		case "mask":
			return [MaskChip(h, token.label, token.raw, HEADING_MASK)]
		case "at":
			return [Typography(h, { tone: "muted", weight: "normal" }).children(" at ")]
		case "break":
			return [h.br]
		case "path":
			return PathParts(h, token.parts, "")
	}
}

const HeadingTokens = <M>(h: Html.H<M>, tokens: ReadonlyArray<ErrorTextToken>) =>
	Arr.flatMap(tokens, (token) => HeadingToken(h, token))

const HEADING = "font-mono text-lg leading-6.5 font-semibold tracking-tight text-foreground"

/** The message whole, its path on a line of its own in the error colour. */
export const ErrorTextHeading = <M>(h: Html.H<M>, tokens: ReadonlyArray<ErrorTextToken>) => {
	const foundPath = Arr.findFirstIndex(tokens, (token) => token.kind === "path")
	if (Option.isNone(foundPath))
		return Heading(h, { level: 2, variant: "code", className: "line-clamp-3 break-words" }).children(
			HeadingTokens(h, tokens),
		)

	const pathIndex = foundPath.value
	const path = tokens[pathIndex]
	const atIndex = tokens[Num.decrement(pathIndex)]?.kind === "at" ? Num.decrement(pathIndex) : pathIndex
	const tail = tokens.slice(Num.increment(pathIndex))
	return Heading(h, {
		level: 2,
		variant: "code",
		className: vstackClass({ gap: "0.5", shrink: true }),
	}).children(
		h.span
			.class(cn(HEADING, "line-clamp-2 break-words"))
			.children(HeadingTokens(h, tokens.slice(0, atIndex))),
		HStack(h, {
			gap: "3",
			align: "baseline",
			wrap: true,
			shrink: true,
			as: "span",
			className: "pl-6 font-mono text-lg leading-6.5",
		}).children(
			Typography(h, { tone: "muted" }).children("at"),
			h.span
				.class(cn("break-all font-semibold tracking-tight", TONE_TEXT.crit))
				.children(path?.kind === "path" ? PathParts(h, path.parts, "", HEADING_MASK) : []),
		),
		tail.length > 0
			? [
					h.span
						.class(
							"line-clamp-2 break-words pl-6 font-mono text-ui leading-4.5 text-foreground-soft",
						)
						.children(HeadingTokens(h, tail)),
				]
			: [],
	)
}

const LineToken = <M>(h: Html.H<M>, token: ErrorTextToken): View.Content<M>[] => {
	switch (token.kind) {
		case "text":
			return [Typography(h, { tone: "soft" }).children(token.text)]
		case "value":
			return [Typography(h, { tone: "foreground", weight: "medium" }).children(token.text)]
		case "mask":
			return [MaskChip(h, token.label, token.raw)]
		case "at":
			return [Typography(h, { tone: "subtle" }).children(" at ")]
		case "break":
			return [Typography(h, { tone: "subtle" }).children(" ⏎ ")]
		case "path":
			return PathParts(h, token.parts, typographyClass({ tone: "foreground", weight: "medium" }))
	}
}

const LineTokens = <M>(h: Html.H<M>, tokens: ReadonlyArray<ErrorTextToken>): View.Content<M>[] =>
	Arr.flatMap(tokens, (token) => LineToken(h, token))

/** A message on one line; the error path never shrinks. */
export const ErrorTextLine = <M>(h: Html.H<M>, tokens: ReadonlyArray<ErrorTextToken>, className?: string) => {
	const foundPath = Arr.findFirstIndex(tokens, (token) => token.kind === "path")
	if (Option.isNone(foundPath))
		return h.span.class(cn("min-w-0 truncate whitespace-pre", className)).children(LineTokens(h, tokens))
	const pathIndex = foundPath.value
	const atIndex = tokens[Num.decrement(pathIndex)]?.kind === "at" ? Num.decrement(pathIndex) : pathIndex
	const tail = tokens.slice(Num.increment(pathIndex))
	return h.span
		.class(cn("flex min-w-0 items-baseline", className))
		.children(
			Typography(h, { truncate: true, className: "min-w-0 whitespace-pre" }).children(
				LineTokens(h, tokens.slice(0, atIndex)),
			),
			h.span
				.class("shrink-0 whitespace-pre")
				.children(LineTokens(h, tokens.slice(atIndex, Num.increment(pathIndex)))),
			tail.length > 0
				? [h.span.class("min-w-0 flex-[1_1_0] truncate whitespace-pre").children(LineTokens(h, tail))]
				: [],
		)
}

/** "Sep 4 – 11": the window as the trend column's head names it. */
export const windowRangeLabel = (startMs: number, endMs: number, timeZone: string): string => {
	const monthDay = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone })
	const month = new Intl.DateTimeFormat("en-US", { month: "short", timeZone })
	const day = new Intl.DateTimeFormat("en-US", { day: "numeric", timeZone })
	const start = monthDay.format(startMs)
	if (start === monthDay.format(endMs)) return start
	return month.format(startMs) === month.format(endMs)
		? `${start} – ${day.format(endMs)}`
		: `${start} – ${monthDay.format(endMs)}`
}

const STATUS_TONE = { stopped: "ok", ongoing: "crit", quiet: "neutral", unknown: "neutral" } as const

/** Whether failing has stopped, in one line. */
export const FailureStatusLine = <M>(
	h: Html.H<M>,
	options: Readonly<{
		status: FailureStatus
		scope: "tool" | "group"
		timeZone: string
		nowMs: number
		calls: number
		failures: number
		activeBuckets?: Readonly<{ active: number; total: number; unit: string }>
		className?: string
	}>,
) => {
	const { status, scope, timeZone } = options
	const at = (ms: number, label: string) =>
		Timestamp(h, { value: ms, timeZone, nowMs: options.nowMs, label })
	const shortDate = (ms: number) => at(ms, formatDateInTimezone(ms, { timeZone, withYear: false }))
	const dateTime = (ms: number) => at(ms, formatTimestampInTimezone(ms, { timeZone, style: "range" }))
	const lastFailure = (ms: number) => [
		"Last failure ",
		RelativeTime(h, { value: ms, nowMs: options.nowMs, timeZone, variant: "orDate" }),
	]
	const callsSince = (calls: number) => `· ${formatNumber(calls)} ${pluralize(calls, "call")} since`
	const [lead, detail]: readonly [ReadonlyArray<View.Content<M> | string>, string | undefined] =
		status.kind === "stopped"
			? [
					scope === "tool"
						? ["No failures since ", dateTime(status.since)]
						: ["None since ", shortDate(status.since)],
					callsSince(status.callsSince),
				]
			: status.kind === "unknown"
				? [lastFailure(status.lastSeen), callsSince(status.callsSince)]
				: status.kind === "quiet"
					? [
							[
								"No calls since ",
								scope === "tool" ? dateTime(status.since) : shortDate(status.since),
							],
							undefined,
						]
					: scope === "tool"
						? [
								lastFailure(status.lastSeen),
								options.calls > 0
									? `· ${formatErrorRate(Num.divideUnsafe(options.failures, options.calls))} of ${formatNumber(options.calls)} calls`
									: undefined,
							]
						: [
								["Still happening"],
								Option.getOrUndefined(
									Option.map(
										Option.fromUndefinedOr(options.activeBuckets),
										(activeBuckets) =>
											`· failed in ${activeBuckets.active} of ${activeBuckets.total} ${activeBuckets.unit === "day" ? "days" : `${activeBuckets.unit} buckets`}`,
									),
								),
							]
	return h.span
		.class(cn("flex items-center gap-2 font-mono text-2xs leading-3.5", options.className))
		.children(
			StatusDot(h, { tone: STATUS_TONE[status.kind] }),
			Typography(h, { tone: "foreground" }).children(lead),
			detail === undefined ? [] : [Typography(h, { tone: "subtle" }).children(detail)],
		)
}
