// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { ErrorIssueDocument, IssueSeverity } from "@maple/domain/http"
import { formatNumber } from "@maple/ui/lib/format"
import type { Tone } from "@maple/ui/lib/tone"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { CopyButton } from "@maple/views/kit/CopyButton"
import { formatExactCount } from "@maple/views/lib/locale"
import { StatRail, StatRailItem } from "../../kit/StatRail"
import { IssueMessage } from "./messages"
import type { IssueModel } from "./messages"
import { Number as Num, Array as Arr, Option, String as Str } from "effect"
import { stripClass } from "@maple/views/kit/rule.helpers"
import { DisclosureStrip, MonospaceBlock } from "../../kit/DisclosureStrip"
import type { SymbolicatedStack } from "@maple/domain/errors/js-stack"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { RelativeTime } from "../../kit/RelativeTime"
import { Badge } from "@maple/views/kit/Display"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { InlineCode } from "@maple/views/kit/InlineCode"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StackFrameList } from "@maple/views/kit/StackFrames"
import { Toggle } from "@maple/views/kit/Toggle"
import { Typography } from "@maple/views/kit/Typography"

// `IssueExceptionPanel` and `IssueStats`: what broke, then how often and since when.

type H = Html.H<IssueMessage>

const ANSI_ESCAPE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`, "g")
const stripAnsi = (text: string): string => Str.replace(ANSI_ESCAPE, "")(text)

/** A frame path breaks after each `/` rather than mid-word. */
const breakablePath = (h: H, path: string): ReadonlyArray<View.Content<IssueMessage> | string> =>
	Arr.flatMap(Str.split("/")(path), (part, index) => (index === 0 ? [part] : [h.wbr, `/${part}`]))

/** The labelled sub-box of a panel body (the finding page's "Root cause"). */
export const IssueField = (h: H, label: string, children: ReadonlyArray<View.Content<IssueMessage>>) =>
	VStack(h, { gap: "1.5", shrink: true, className: stripClass("box") }).children(
		Eyebrow(h, { as: "div" }, [label]),
		children,
	)

/** The stack the toggles were made on, as sent and as mapped: another one starts from its defaults. */
export const stackIdentityOf = (stacktrace: string | null, stack: SymbolicatedStack | null): string =>
	Arr.join(
		[
			stacktrace ?? "",
			stack?.status ?? "",
			...Arr.map(
				stack?.frames ?? [],
				(frame) =>
					`${frame.function ?? ""}@${frame.file ?? ""}:${frame.line ?? ""}:${frame.column ?? ""}`,
			),
		],
		"\n",
	)

type StackKey = Readonly<{ identity: string }>

const isCurrentStack = (model: IssueModel, stack: StackKey) => model.stackIdentity === stack.identity
const stackTogglesOf = (model: IssueModel, stack: StackKey) =>
	isCurrentStack(model, stack) ? model.stackToggles : []
const isShowingRaw = (model: IssueModel, stack: StackKey) =>
	isCurrentStack(model, stack) && model.isShowingRawStack

const COPY_CLASS =
	"-my-0.5 shrink-0 opacity-0 transition-opacity focus-visible:opacity-100 group-hover/mono:opacity-100 pointer-coarse:opacity-100"

/** The top in-app frame as `function (file:line:column)`, when a map resolved that frame itself. */
const mappedTopFrame = (stack: SymbolicatedStack | null): string | undefined => {
	if (stack === null) return undefined
	const frame = Option.getOrUndefined(Arr.findFirst(stack.frames, (f) => f.in_app))
	if (frame === undefined || !frame.resolved || frame.file === null) return undefined
	const position =
		frame.line === null ? "" : `:${frame.line}${frame.column === null ? "" : `:${frame.column}`}`
	return `${frame.function ?? "<anonymous>"} (${frame.file}${position})`
}

/** The exception message, the top frame it was raised from, and the newest full stack trace. */
export const ExceptionPanel = (
	h: H,
	model: IssueModel,
	issue: ErrorIssueDocument,
	stacktrace: string | null,
	stack: SymbolicatedStack | null,
) => {
	const message = stripAnsi(issue.exceptionMessage || issue.errorLabel)
	const topFrame = mappedTopFrame(stack) ?? issue.topFrame
	return Panel(h, { className: "shrink-0 overflow-hidden" }).children(
		PanelHeader(h, {
			title: "What broke",
		}),
		VStack(h, { gap: "4", className: "p-4" }).children(
			message
				? h.p
						.class(
							"max-h-48 min-w-0 overflow-y-auto break-words whitespace-pre-wrap font-mono text-sm leading-relaxed text-foreground",
						)
						.children(message)
				: Typography(h, { size: "sm", tone: "muted", as: "p" }).children(
						"This error carries no message, only its type and where it was raised.",
					),
			IssueField(h, "Raised at", [
				topFrame
					? HStack(h, {
							gap: "1.5",
							align: "start",
							shrink: true,
							className: "group/mono",
						}).children(
							h.code
								.class("min-w-0 break-words font-mono text-xs leading-5 text-foreground-soft")
								.children(breakablePath(h, topFrame)),
							CopyButton(h, {
								key: "issue-top-frame-copy",
								props: { value: topFrame, label: "top frame", className: COPY_CLASS },
							}),
						)
					: Typography(h, { size: "xs", tone: "muted" }).children(
							"No stack frame was attributed to this fingerprint",
						),
			]),
			missingMapHint(h, stack),
		),
		stackFoot(h, model, stacktrace, stack),
	)
}

const rawStrip = (h: H, stacktrace: string | null): ReadonlyArray<View.Content<IssueMessage>> =>
	stacktrace === null
		? []
		: [DisclosureStrip(h, { label: "Full stack trace", text: stripAnsi(stacktrace) })]

/** Where to start when nothing mapped: the first minified file that did not map to source. */
const missingMapHint = (h: H, stack: SymbolicatedStack | null): ReadonlyArray<View.Content<IssueMessage>> => {
	const file = stack?.status === "missing_map" ? stack.missing[0] : undefined
	return file === undefined
		? []
		: [
				Typography(h, { size: "xs", tone: "muted", as: "p", className: "break-all" }).children(
					`Could not map ${file} to source. Upload this build's maps with `,
					InlineCode(h).children("maple sourcemaps upload"),
					", or check the uploaded map matches the build.",
				),
			]
}

/** The symbolicated frames under a "Source mapped" bar, with "Raw" swapping in the text as sent. */
const symbolicatedStrip = (h: H, model: IssueModel, stacktrace: string | null, stack: SymbolicatedStack) => {
	const key = { identity: stackIdentityOf(stacktrace, stack) }
	return h.div.class("border-t").children(
		HStack(h, { gap: "2", justify: "between", className: "px-4 py-2" }).children(
			HStack(h, { gap: "2", shrink: true }).children(
				Typography(h, { size: "xs", tone: "muted" }).children("Stack trace"),
				Badge(h, {
					variant: stack.status === "resolved" ? "ok" : "meta",
					size: "sm",
				}).children(
					stack.status === "resolved"
						? [Icon(h, "CircleCheckIcon", {}), "Source mapped"]
						: ["Partly source mapped"],
				),
			),
			stacktrace === null
				? []
				: [
						Toggle(
							h,
							{
								isPressed: isShowingRaw(model, key),
								onClick: IssueMessage.ToggledRawStack(),
								size: "xs",
								variant: "outline",
							},
							["Raw"],
						),
					],
		),
		stack.status === "partial" && stack.missing.length > 0
			? [
					Typography(h, {
						size: "xs",
						tone: "muted",
						as: "p",
						className: "break-all border-t px-4 py-2",
					}).children(`Not mapped to source: ${Arr.join(stack.missing, ", ")}`),
				]
			: [],
		isShowingRaw(model, key) && stacktrace !== null
			? MonospaceBlock(h, stripAnsi(stacktrace))
			: StackFrameList(h, {
					frames: stack.frames,
					toggled: stackTogglesOf(model, key),
					onToggle: (key) => IssueMessage.ToggledStackRow({ key }),
					idPrefix: "issue-stack",
					className: "border-t",
				}),
	)
}

/** The panel's foot: mapped frames once a map matched, else today's raw strip. */
const stackFoot = (
	h: H,
	model: IssueModel,
	stacktrace: string | null,
	stack: SymbolicatedStack | null,
): ReadonlyArray<View.Content<IssueMessage>> => {
	if (stack === null) return rawStrip(h, stacktrace)
	switch (stack.status) {
		case "resolved":
		case "partial":
			return stack.frames.length === 0
				? rawStrip(h, stacktrace)
				: [symbolicatedStrip(h, model, stacktrace, stack)]
		case "missing_map":
		case "not_applicable":
			return rawStrip(h, stacktrace)
	}
}

/** The rail tone of a severity: high and critical read as critical, unset as neutral. */
const SEVERITY_STAT_TONE = {
	critical: "crit",
	high: "crit",
	medium: "warn",
	low: "info",
} satisfies Record<IssueSeverity, Tone>

export type StatInputs = Readonly<{
	windowCount: number
	windowLabel: string
	/**
	 * The window's bucket width as a label ("15m"), how many whole buckets it has and what they hold
	 * (the surge's own population), so a surge can say its rate in counts; `null` leaves a ratio.
	 */
	buckets: Readonly<{ label: string; count: number; total: number }> | null
	/** The window's tail against its own average; `null` when there is too little to say. */
	surge: number | null
	timeZone: string
	nowMs: number
}>

export const SURGE_THRESHOLD = 2.5

const exact = (value: number): string => formatNumber(value)

const stamp = <M>(h: Html.H<M>, iso: string, inputs: StatInputs) =>
	RelativeTime(h, { value: iso, nowMs: inputs.nowMs, timeZone: inputs.timeZone })

/** Below this the window's tail has dropped to under half its usual rate. */
const FADE_THRESHOLD = 0.5

const about = (value: number): string => `~${formatNumber(Num.ReducerMax.combine(1, Num.round(value, 0)))}`

/**
 * A surge in counts: the recent rate against the window's average. The header's badge already
 * says the ratio, so the tile says what it means.
 */
const surgeLine = (inputs: StatInputs, surge: number): string => {
	if (inputs.buckets === null || inputs.buckets.count === 0) return `${surge.toFixed(1)}x the usual rate`
	const usual = Num.divideUnsafe(inputs.buckets.total, inputs.buckets.count)
	return `${about(Num.multiply(usual, surge))}/${inputs.buckets.label} now, ${about(usual)} usual`
}

/** What the window's tail says about the trend; nothing when there is too little to say. */
const trendLine = (inputs: StatInputs): string | undefined =>
	inputs.windowCount === 0
		? "Quiet in this window"
		: inputs.surge === null
			? undefined
			: inputs.surge >= SURGE_THRESHOLD
				? surgeLine(inputs, inputs.surge)
				: inputs.surge < FADE_THRESHOLD
					? `Fading, ${inputs.surge.toFixed(1)}x the usual rate`
					: "Steady in this window"

/** Resolving keeps `lastRegressedAt`, so a fix after the last regression is what holds now. */
const isFixHeldSince = (issue: ErrorIssueDocument): boolean =>
	issue.lastResolvedAt !== null &&
	(issue.lastRegressedAt === null || toEpochMs(issue.lastResolvedAt) > toEpochMs(issue.lastRegressedAt))

/**
 * `IssueStats`: the window's events and trend, lifetime events, first seen, last seen and any
 * regression. `isFlush` draws it as the head strip of the occurrences panel, over its chart.
 */
export const IssueStats = <M>(
	h: Html.H<M>,
	issue: ErrorIssueDocument,
	inputs: StatInputs,
	options: Readonly<{ isFlush?: boolean }> = {},
) => {
	const isSurging = inputs.surge !== null && inputs.surge >= SURGE_THRESHOLD
	const tone: Tone = issue.severity === null ? "neutral" : SEVERITY_STAT_TONE[issue.severity]
	// Only error issues read a window timeseries; an alert's window was never queried.
	const hasWindow = issue.kind === "error"
	return StatRail(h, {
		columns: hasWindow ? 4 : 3,
		isFlush: options.isFlush === true,
		className: "shrink-0",
	}).children(
		...(hasWindow
			? [
					StatRailItem(h, {
						eyebrow: `Events · ${inputs.windowLabel}`,
						value: h.span
							.attr("title", formatExactCount(inputs.windowCount))
							.children(exact(inputs.windowCount)),
						tone: isSurging ? tone : "neutral",
						compact: true,
						subline: trendLine(inputs),
					}),
				]
			: []),
		StatRailItem(h, {
			eyebrow: "All time",
			value: h.span
				.attr("title", formatExactCount(issue.occurrenceCount))
				.children(exact(issue.occurrenceCount)),
			compact: true,
		}),
		StatRailItem(h, {
			eyebrow: "First seen",
			value: stamp(h, issue.firstSeenAt, inputs),
			compact: true,
			valueClassName: "text-xl",
		}),
		StatRailItem(h, {
			eyebrow: "Last seen",
			value: stamp(h, issue.lastSeenAt, inputs),
			compact: true,
			valueClassName: "text-xl",
			subline:
				issue.lastRegressedAt !== null && !isFixHeldSince(issue)
					? Typography(h, { tone: "warning" }).children(
							"regressed ",
							stamp(h, issue.lastRegressedAt, inputs),
						)
					: issue.snoozeUntil !== null
						? h.span("snoozed until ", stamp(h, issue.snoozeUntil, inputs))
						: issue.lastResolvedAt !== null
							? h.span("fix held since ", stamp(h, issue.lastResolvedAt, inputs))
							: undefined,
		}),
	)
}
